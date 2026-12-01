import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import {
  AuthError,
  createUser,
  deleteUser,
  getUserSecurity,
  provisionAccount,
} from "@/lib/auth";
import { setWithTimestamp, sql, type Row } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { paginationQS, paginate, uuidParam } from "@/utils/validators";
import { NotificationService } from "@/services/notificationService";
import { signedSignatureUrl } from "@/services/memberRegistration";

export const memberRoutes = new Elysia({ prefix: "/members" })

  .use(authenticate)

  // profile.tsx → GET /members/me
  .get("/me", async ({ userId, set }) => {
    const [data] = await sql`
      SELECT id, full_name, email, phone, address, bank_name, bank_account, bank_code,
             next_of_kin, role, status, member_no, avatar_url, created_at
        FROM profiles
       WHERE id = ${userId!}
    `;
    if (!data) {
      set.status = 404;
      throw new Error("Profile not found");
    }
    return data;
  })

  // edit-profile.tsx → PATCH /members/me
  .patch(
    "/me",
    async ({ userId, body, set }) => {
      const [data] = await sql`
        UPDATE profiles ${setWithTimestamp(sql, body)}
         WHERE id = ${userId!}
        RETURNING *
      `;
      if (!data) {
        set.status = 404;
        throw new Error("Profile not found");
      }
      return data;
    },
    {
      body: t.Partial(
        t.Object({
          full_name: t.String(),
          phone: t.String(),
          address: t.String(),
          bank_name: t.String(),
          bank_account: t.String(),
          bank_code: t.String(),
          next_of_kin: t.String(),
          avatar_url: t.String(),
        }),
      ),
    },
  )

  // security.tsx → GET /members/me/security
  // Returns non-sensitive security metadata — 2FA status, last login, active sessions count
  .get("/me/security", async ({ userId }) => {
    const info = await getUserSecurity(userId!);
    return {
      email: info?.email,
      email_confirmed: info?.email_verified ?? false,
      // Start of the newest live session: Neon Auth has no last-sign-in field
      last_sign_in: info?.last_sign_in ?? undefined,
      // Neon Auth's two-factor plugin is not enabled for this project
      mfa_enabled: false,
      created_at: info?.created_at,
    };
  })

  // Admin routes
  .use(requireAdmin)

  // Admin creates a new member account (admin-only)
  .post(
    "/",
    async ({ body, set }) => {
      let user;
      try {
        user = await createUser({
          email: body.email,
          password: body.password,
          name: body.full_name,
        });
      } catch (err) {
        set.status = 400;
        throw new Error(err instanceof AuthError ? err.message : "Could not create the member");
      }
      try {
        // New member profiles start as pending
        await provisionAccount(sql, user, "member", {
          full_name: body.full_name,
          phone: body.phone,
          address: body.address,
          next_of_kin: body.next_of_kin,
        });
      } catch (err) {
        await deleteUser(user.id).catch(() => {});
        throw err;
      }
      return {
        message: "Registration submitted. Proceed to onboarding.",
        id: user.id,
      };
    },
    {
      body: t.Object({
        email: t.String({ format: "email" }),
        password: t.String({ minLength: 8 }),
        full_name: t.String({ minLength: 2 }),
        phone: t.String(),
        address: t.String(),
        next_of_kin: t.Optional(t.String()),
      }),
    },
  )

  .get(
    "/",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT * FROM profiles
           ORDER BY created_at DESC
           LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<{ count: number }[]>`SELECT count(*)::int AS count FROM profiles`,
      ]);
      return { data, total: count, page: query.page ?? 1, limit: query.limit ?? 20 };
    },
    { query: paginationQS },
  )

  .get(
    "/:id",
    async ({ params, set }) => {
      const [data] = await sql<Row<"profiles">[]>`SELECT * FROM profiles WHERE id = ${params.id}`;
      if (!data) {
        set.status = 404;
        throw new Error("Member not found");
      }

      // signature_url is stored as an object path in the private
      // member-documents bucket. A bare path is useless to the admin client,
      // and a permanent URL would defeat the point of a private bucket, so
      // hand back a short-lived signed URL instead.
      return {
        ...data,
        signature_url: data.signature_url
          ? await signedSignatureUrl(data.signature_url)
          : null,
      };
    },
    { params: uuidParam },
  )

  .patch(
    "/:id",
    async ({ params, body, userId, set }) => {
      const [data] = await sql`
        UPDATE profiles ${setWithTimestamp(sql, body)}
         WHERE id = ${params.id}
        RETURNING *
      `;
      if (!data) {
        set.status = 404;
        throw new Error("Member not found");
      }
      await writeAuditLog({
        actor_id: userId!,
        action: "update_member",
        entity: "profiles",
        entity_id: params.id,
      });
      return data;
    },
    {
      params: uuidParam,
      // Note: admin status is managed via /admins (admin_profiles), not here —
      // profiles.role no longer grants admin authorization.
      body: t.Partial(
        t.Object({
          status: t.Union([t.Literal("pending"), t.Literal("active"), t.Literal("suspended")]),
          member_no: t.String(),
        }),
      ),
    },
  )

  .get("/applications/pending", async () => {
    return await sql`SELECT * FROM profiles WHERE status = 'pending' ORDER BY created_at`;
  })

  /**
   * Approve a pending member
   *
   * Flips the member to `active` and tells them, with the member number they
   * were issued.
   *
   * The number itself is NOT computed here. `generate_member_number()` (a
   * BEFORE UPDATE trigger installed in the initial schema) derives it from
   * MAX(existing) + 1 with a collision loop, and only when `member_no IS NULL`.
   * This route previously pre-empted that with `COUNT(active) + 1`, which was
   * wrong three ways: suspended members keep their number but leave the count,
   * so numbers got reused; two concurrent approvals computed the same one; and
   * writing the column explicitly bypassed the trigger's IS NULL guard, so
   * re-approving an active member silently reassigned their identity. Letting
   * the trigger own it fixes all three — read the number back from the
   * returned row.
   *
   * @route POST /members/:id/approve
   * @group Members
   * @returns {Object} 200 - The updated member row, including `member_no`
   * @returns {Error} 404 - Member not found
   */
  .post(
    "/:id/approve",
    async ({ params, userId, set }) => {
      // `status <> 'active'` is the concurrency gate, not a precondition
      // check: of two simultaneous approvals only one matches a row, so only
      // one audit entry and one notification are written. The loser gets none.
      const [data] = await sql<Row<"profiles">[]>`
        UPDATE profiles SET status = 'active', updated_at = now()
         WHERE id = ${params.id} AND status <> 'active'
        RETURNING *
      `;

      if (!data) {
        // Either the member is already active — admin clients retry this after
        // a network blip — or there is no such member. Approving twice must be
        // a no-op: a member number is an identity, and a second notification
        // would tell someone they had just been approved all over again.
        const [existing] = await sql`SELECT * FROM profiles WHERE id = ${params.id}`;

        if (!existing) {
          set.status = 404;
          throw new Error("Member not found");
        }
        return existing;
      }

      const memberNo = data.member_no;

      await writeAuditLog({
        actor_id: userId!,
        action: "approve_member",
        entity: "profiles",
        entity_id: params.id,
        metadata: { member_no: memberNo },
      });

      // Best-effort: the approval is already committed. Throwing here would
      // hand the admin a 500 for work that succeeded, and their retry would be
      // a no-op that never re-sends this — so log loudly instead, and let it
      // be re-sent by hand if it matters.
      //
      // type "security" is deliberate: it is the one category members cannot
      // mute (server-enforced always-true, see NotificationPreferences), and
      // being told you are now a member is not optional.
      try {
        await NotificationService.getInstance().notify({
          userIds: [params.id],
          type: "security",
          title: "Membership Approved",
          body: memberNo
            ? `Welcome to DOMICOOP, ${data.full_name.split(" ")[0]}! Your membership has been approved. Your member number is ${memberNo}.`
            : `Welcome to DOMICOOP, ${data.full_name.split(" ")[0]}! Your membership has been approved.`,
          data: { event: "member_approved", member_id: params.id, member_no: memberNo },
          action: { label: "View Profile", url: "/profile" },
        });
      } catch (err) {
        console.error(
          `[Members] Member ${params.id} approved as ${memberNo}, but the approval notification failed:`,
          err,
        );
      }

      return data;
    },
    { params: uuidParam },
  )

  // Admin financial statement for a member
  .get(
    "/:id/statement",
    async ({ params, query, set }) => {
      const year = query.year ?? new Date().getFullYear();

      const [[profile], contributions, loans, transactions] = await Promise.all([
        sql`
          SELECT id, full_name, member_no, phone, address, status, created_at
            FROM profiles WHERE id = ${params.id}
        `,
        sql<Row<"contributions">[]>`
          SELECT * FROM contributions
           WHERE member_id = ${params.id} AND year = ${year}
           ORDER BY month
        `,
        sql<Row<"loans">[]>`
          SELECT * FROM loans WHERE member_id = ${params.id} ORDER BY created_at DESC
        `,
        sql`
          SELECT * FROM transactions WHERE member_id = ${params.id} ORDER BY created_at DESC
        `,
      ]);

      if (!profile) {
        set.status = 404;
        throw new Error("Member not found");
      }

      const totalContributions = contributions
        .filter((c) => c.payment_status === "success")
        .reduce((s, c) => s + Number(c.amount), 0);

      const activeLoans = loans.filter((l) => ["disbursed", "repaying"].includes(l.status));

      return {
        year,
        member: profile,
        contributions: {
          total: totalContributions,
          items: contributions,
        },
        loans: {
          total: loans.length,
          active: activeLoans.length,
          outstanding_balance: activeLoans.reduce((s, l) => s + Number(l.balance), 0),
          items: loans,
        },
        transactions: {
          total: transactions.length,
          items: transactions,
        },
      };
    },
    {
      params: uuidParam,
      query: t.Partial(t.Object({ year: t.Numeric() })),
    },
  );
