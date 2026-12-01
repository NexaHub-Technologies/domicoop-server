import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { createUser, deleteUser, provisionAccount, AuthError } from "@/lib/auth";
import { FOREIGN_KEY_VIOLATION, isUniqueViolation, pgCode, sql } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { uuidParam } from "@/utils/validators";

/**
 * Admin management routes.
 *
 * Admins live in the `admin_profiles` table (separate from member `profiles`);
 * a row there is what grants admin authorization. All routes here require an
 * existing admin. The very first admin is created out-of-band with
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
        await provisionAccount(sql, user, "admin", {
          full_name: body.full_name,
          phone: body.phone,
        });
      } catch (err) {
        await deleteUser(user.id).catch(() => {});
        throw err;
      }

      await writeAuditLog({
        actor_id: userId!,
        action: "create_admin",
        entity: "admin_profiles",
        entity_id: user.id,
      });

      set.status = 201;
      return { id: user.id, email: body.email, full_name: body.full_name };
    },
    {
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
   * NOTE: this is gated on `requireAdmin`, not on `is_super_admin`. That column
   * exists but nothing in the codebase ever sets it, so gating on it would ship
   * an office nobody could ever assign. Tighten this the moment super-admin
   * provisioning is real.
   *
   * @route PATCH /admins/:id/office
   * @group Admins
   * @returns {Error} 409 - The office is already held by someone else
   */
  .patch(
    "/:id/office",
    async ({ params, body, userId, set }) => {
      let data;
      try {
        [data] = await sql`
          UPDATE admin_profiles SET officer_role = ${body.officer_role}
           WHERE id = ${params.id}
          RETURNING ${sql(ADMIN_COLUMNS)}
        `;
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

      await writeAuditLog({
        actor_id: userId!,
        action: body.officer_role ? "assign_officer_role" : "clear_officer_role",
        entity: "admin_profiles",
        entity_id: params.id,
        metadata: { officer_role: body.officer_role },
      });

      return data;
    },
    {
      params: uuidParam,
      body: t.Object({
        officer_role: t.Union([t.Literal("secretary"), t.Literal("president"), t.Null()]),
      }),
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
          const rows = await tx`DELETE FROM admin_profiles WHERE id = ${params.id} RETURNING id`;
          if (!rows.length) return false;
          await tx`DELETE FROM neon_auth."user" WHERE id = ${params.id}`;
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

      await writeAuditLog({
        actor_id: userId!,
        action: "revoke_admin",
        entity: "admin_profiles",
        entity_id: params.id,
      });

      return new Response(null, { status: 204 });
    },
    { params: uuidParam },
  );
