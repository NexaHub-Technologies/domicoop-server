import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { createUser, deleteUser, provisionAccount, AuthError } from "@/lib/auth";
import { FOREIGN_KEY_VIOLATION, isUniqueViolation, pgCode, sql } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { uuidParam } from "@/utils/validators";
import { NotificationService } from "@/services/notificationService";
import { requireConfirm, requireSuperAdmin } from "@/services/money/confirm";

/**
 * Admin management routes.
 *
 * Admins live in the `admin_profiles` table (separate from member `profiles`);
 * a row there is what grants admin authorization. Any admin may look at the
 * list. Changing it takes a super admin who has just entered their password,
 * and tells every admin. The very first admin is created out-of-band with
 * `scripts/create-admin.ts`, since there is no admin to authenticate the
 * bootstrap call.
 */

const ADMIN_COLUMNS = [
  "id",
  "full_name",
  "email",
  "phone",
  "avatar_url",
  "is_super_admin",
  "officer_role",
  "created_at",
];

/** Changing who has power: super admins only, and the password again. */
const guarded = [requireSuperAdmin, requireConfirm];

async function tellAdmins(title: string, body: string): Promise<void> {
  await NotificationService.getInstance()
    .notify({
      userIds: [],
      type: "security",
      title,
      body,
      data: { event: "admins_changed" },
      notifyAdmins: true,
      pushAdmins: true,
    })
    .catch((err) => console.error("[Admins] Could not notify admins:", err));
}

export const adminRoutes = new Elysia({ prefix: "/admins" })
  .use(authenticate)
  .use(requireAdmin)

  // List all admins
  .get("/", async () => {
    return await sql`SELECT ${sql(ADMIN_COLUMNS)} FROM admin_profiles ORDER BY created_at DESC`;
  })

  // Create a new admin: a Neon Auth login plus an admin_profiles row (not a
  // member profile). Only this route and scripts/create-admin.ts can make
  // the admin_profiles row, so a public signup can never mint an admin.
  .post(
    "/",
    async ({ body, userId, set }) => {
      let user;
      try {
        user = await createUser({
          email: body.email,
          password: body.password,
          name: body.full_name,
          emailVerified: true,
        });
      } catch (err) {
        set.status = 400;
        throw new Error(err instanceof AuthError ? err.message : "Could not create the admin");
      }

      try {
        await sql.begin(async (tx) => {
          await provisionAccount(tx, user, "admin", {
            full_name: body.full_name,
            phone: body.phone,
          });
          await tx`UPDATE admin_profiles SET created_by = ${userId!} WHERE id = ${user.id}`;
          await writeAuditLog(
            {
              actor_id: userId!,
              action: "create_admin",
              entity: "admin_profiles",
              entity_id: user.id,
              metadata: { email: body.email, full_name: body.full_name },
            },
            tx,
          );
        });
      } catch (err) {
        await deleteUser(user.id).catch(() => {});
        throw err;
      }
      await tellAdmins("New admin added", `${body.full_name} can now use the admin portal.`);

      set.status = 201;
      return { id: user.id, email: body.email, full_name: body.full_name };
    },
    {
      beforeHandle: guarded,
      body: t.Object({
        email: t.String({ format: "email" }),
        password: t.String({ minLength: 8 }),
        full_name: t.String({ minLength: 2 }),
        phone: t.Optional(t.String()),
      }),
    },
  )

  /**
   * Assign or clear a cooperative office
   *
   * The Secretary and the President are the two signatures on Part C of a loan
   * application and on the bond. Holding an office is separate from being an
   * admin: it is what lets someone commit the cooperative to lending money.
   *
   * At most one person may hold each office (a partial unique index enforces
   * it), so handing the office to someone new means clearing the incumbent
   * first — deliberate friction for a change of officers.
   *
   * A super admin cannot give themselves an office: that would let one person
   * choose their own second signature. A new officer also waits before signing
   * (money_settings.office_wait_hours).
   *
   * @route PATCH /admins/:id/office
   * @group Admins
   * @returns {Error} 409 - The office is already held by someone else
   */
  .patch(
    "/:id/office",
    async ({ params, body, userId, set }) => {
      if (params.id === userId && body.officer_role !== null) {
        set.status = 403;
        return {
          error: "You cannot give yourself an office. Another super admin must do it.",
          reason: "own_office",
        };
      }
      let data: { full_name: string } | undefined;
      try {
        data = await sql.begin(async (tx) => {
          const [before] = await tx<{ officer_role: string | null }[]>`
            SELECT officer_role FROM admin_profiles WHERE id = ${params.id} FOR UPDATE
          `;
          if (!before) return undefined;
          const [row] = await tx<{ full_name: string }[]>`
            UPDATE admin_profiles
               SET officer_role = ${body.officer_role},
                   office_assigned_at = CASE
                     WHEN ${body.officer_role}::text IS NULL THEN NULL
                     WHEN officer_role IS NOT DISTINCT FROM ${body.officer_role}::text THEN office_assigned_at
                     ELSE now() END
             WHERE id = ${params.id}
            RETURNING ${sql(ADMIN_COLUMNS)}
          `;
          await writeAuditLog(
            {
              actor_id: userId!,
              action: body.officer_role ? "assign_officer_role" : "clear_officer_role",
              entity: "admin_profiles",
              entity_id: params.id,
              metadata: { from: before.officer_role, to: body.officer_role },
            },
            tx,
          );
          return row;
        });
      } catch (error) {
        if (isUniqueViolation(error, "idx_admin_profiles_one_per_office")) {
          set.status = 409;
          return {
            error: `The ${body.officer_role} office is already held. Clear it from the current holder first.`,
            reason: "office_taken",
          };
        }
        throw error;
      }
      if (!data) {
        set.status = 404;
        throw new Error("Admin not found");
      }
      await tellAdmins(
        "Office changed",
        body.officer_role
          ? `${data.full_name} is now the ${body.officer_role}.`
          : `${data.full_name} no longer holds an office.`,
      );

      return data;
    },
    {
      beforeHandle: guarded,
      params: uuidParam,
      body: t.Object({
        officer_role: t.Union([t.Literal("secretary"), t.Literal("president"), t.Null()]),
      }),
    },
  )

  /**
   * Make someone a super admin, or stop them being one. The last super admin
   * cannot be removed.
   *
   * @route PATCH /admins/:id/super
   */
  .patch(
    "/:id/super",
    async ({ params, body, userId, set }) => {
      const result = await sql.begin(async (tx) => {
        // One change at a time, so two people cannot remove each other.
        await tx`SELECT 1 FROM admin_profiles WHERE is_super_admin FOR UPDATE`;
        if (!body.is_super_admin) {
          const [other] = await tx`
            SELECT 1 FROM admin_profiles WHERE is_super_admin AND id <> ${params.id} LIMIT 1
          `;
          if (!other) return "last" as const;
        }
        const [row] = await tx<{ full_name: string }[]>`
          UPDATE admin_profiles SET is_super_admin = ${body.is_super_admin}
           WHERE id = ${params.id}
          RETURNING ${sql(ADMIN_COLUMNS)}
        `;
        if (!row) return null;
        await writeAuditLog(
          {
            actor_id: userId!,
            action: body.is_super_admin ? "make_super_admin" : "remove_super_admin",
            entity: "admin_profiles",
            entity_id: params.id,
          },
          tx,
        );
        return row;
      });
      if (result === "last") {
        set.status = 409;
        return {
          error: "There must be at least one super admin.",
          reason: "last_super_admin",
        };
      }
      if (!result) {
        set.status = 404;
        throw new Error("Admin not found");
      }
      await tellAdmins(
        "Super admins changed",
        body.is_super_admin
          ? `${result.full_name} is now a super admin.`
          : `${result.full_name} is no longer a super admin.`,
      );
      return result;
    },
    {
      beforeHandle: guarded,
      params: uuidParam,
      body: t.Object({ is_super_admin: t.Boolean() }),
    },
  )

  // Revoke an admin: delete the admin_profiles row and the login. Guards
  // against removing yourself.
  .delete(
    "/:id",
    async ({ params, userId, set }) => {
      if (params.id === userId) {
        set.status = 400;
        throw new Error("You cannot revoke your own admin access");
      }

      // The profile row and the login go together. Under Supabase, deleting
      // the auth user cascaded to admin_profiles; there is no such foreign key
      // now, so both deletes run in one transaction. A RESTRICT foreign key
      // (an admin who signed loan approvals) still blocks the delete.
      let deleted: boolean;
      try {
        deleted = await sql.begin(async (tx) => {
          const rows =
            await tx`DELETE FROM admin_profiles WHERE id = ${params.id} RETURNING email, full_name`;
          if (!rows.length) return false;
          await tx`DELETE FROM neon_auth."user" WHERE id = ${params.id}`;
          await writeAuditLog(
            {
              actor_id: userId!,
              action: "revoke_admin",
              entity: "admin_profiles",
              entity_id: params.id,
              metadata: { email: rows[0].email, full_name: rows[0].full_name },
            },
            tx,
          );
          return true;
        });
      } catch (error) {
        if (pgCode(error) === FOREIGN_KEY_VIOLATION) {
          set.status = 409;
          return {
            error:
              "This admin signed loan approvals, which must keep their signatory. Clear their office instead of revoking the account.",
            reason: "has_signed_approvals",
          };
        }
        throw error;
      }
      if (!deleted) {
        set.status = 404;
        throw new Error("Admin not found");
      }

      await tellAdmins("Admin removed", "An admin account was removed.");

      return new Response(null, { status: 204 });
    },
    { beforeHandle: guarded, params: uuidParam },
  );
