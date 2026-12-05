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
import { getSettings, MoneyError } from "@/services/money/core";
import {
  CONFIRM_HEADER,
  CONFIRM_REQUIRED,
  isConfirmed,
  requireConfirm,
} from "@/services/money/confirm";
import {
  cancelClosure,
  closeAccount,
  latestClosureRequest,
  listClosureRequests,
  rejectClosure,
  requestClosure,
} from "@/services/accountClosure";

/** What a member gets back about themselves. */
const OWN_COLUMNS = [
  "id",
  "full_name",
  "email",
  "phone",
  "address",
  "bank_name",
  "bank_account",
  "bank_code",
  "next_of_kin",
  "role",
  "status",
  "member_no",
  "avatar_url",
  "created_at",
];

const stillClosed = () =>
  new MoneyError(409, "account_closed", "This account is closed. It cannot be opened again.");

/** beforeHandle hook: the office closes admin accounts another way. */
function membersOnly({ set, ...ctx }: any): unknown {
  if (!ctx.isAdmin) return undefined;
  set.status = 403;
  return { error: "Only members can ask to close their account.", reason: "members_only" };
}

/** When a new account may be paid to. The first account a member ever adds has no wait. */
async function bankUsableFrom(before: Row<"profiles">): Promise<string | null> {
  if (!before.bank_account) return null;
  const { bank_wait_hours } = await getSettings();
  return new Date(Date.now() + bank_wait_hours * 3_600_000).toISOString();
}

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
  // Changing the bank account needs the password again (x-money-confirm), and
  // payouts to the new account wait (money_settings.bank_wait_hours).
  .patch(
    "/me",
    async ({ userId, body, headers, set }) => {
      const [before] = await sql<
        Row<"profiles">[]
      >`SELECT * FROM profiles WHERE id = ${userId!}`;
      if (!before) {
        set.status = 404;
        throw new Error("Profile not found");
      }
      const bankChanged =
        (body.bank_account !== undefined && body.bank_account !== before.bank_account) ||
        (body.bank_code !== undefined && body.bank_code !== before.bank_code);
      if (bankChanged && !(await isConfirmed(userId!, headers[CONFIRM_HEADER]))) {
        set.status = 403;
        return CONFIRM_REQUIRED;
      }

      const usableFrom = bankChanged ? await bankUsableFrom(before) : null;
      const data = await sql.begin(async (tx) => {
        const [row] = await tx<Row<"profiles">[]>`
          UPDATE profiles ${setWithTimestamp(tx, body)} WHERE id = ${userId!}
          RETURNING ${sql(OWN_COLUMNS)}
        `;
        if (bankChanged) {
          await tx`UPDATE profiles SET bank_usable_from = ${usableFrom} WHERE id = ${userId!}`;
          await tx`
            INSERT INTO bank_account_changes ${tx({
              member_id: userId!,
              old_bank_name: before.bank_name,
              old_bank_account: before.bank_account,
              old_bank_code: before.bank_code,
              new_bank_name: row.bank_name,
              new_bank_account: row.bank_account,
              new_bank_code: row.bank_code,
              changed_by: userId!,
              usable_from: usableFrom ?? new Date().toISOString(),
            })}
          `;
          await writeAuditLog(
            {
              actor_id: userId!,
              action: "change_bank_account",
              entity: "profiles",
              entity_id: userId!,
              metadata: {
                from: before.bank_account?.slice(-4) ?? null,
                to: row.bank_account?.slice(-4) ?? null,
                usable_from: usableFrom,
              },
            },
            tx,
          );
        }
        return row;
      });

      if (bankChanged) {
        await NotificationService.getInstance()
          .notify({
            userIds: [userId!],
            type: "security",
            title: "Bank account changed",
            body: `Your bank account is now ${data.bank_name ?? ""} ending ${data.bank_account?.slice(-4) ?? ""}. If you did not do this, call the office now.`,
            data: { event: "bank_account_changed", member_id: userId! },
            notifyAdmins: true,
          })
          .catch((err) =>
            console.error("[Members] Could not send the bank-change notice:", err),
          );
      }
      return { ...data, bank_usable_from: usableFrom };
    },
    {
      body: t.Partial(
        t.Object({
          full_name: t.String({ minLength: 2 }),
          phone: t.String(),
          address: t.String(),
          bank_name: t.String(),
          bank_account: t.String({ pattern: "^[0-9]{10}$" }),
          bank_code: t.String({ pattern: "^[A-Za-z0-9]{2,12}$" }),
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

  /**
   * Ask to close the account. Never refused because of money: `blockers` says
   * what must be settled first, and the account works until an admin closes it.
   *
   * @route POST /members/me/closure-request
   * @group Members
   * @returns {Object} 201 - `request` and `blockers`
   * @returns {Error} 403 - `confirm_password` or `members_only`
   * @returns {Error} 409 - `already_requested`
   */
  .post(
    "/me/closure-request",
    async ({ userId, body, set }) => {
      const result = await requestClosure(userId!, body?.reason);
      set.status = 201;
      return result;
    },
    {
      beforeHandle: [membersOnly, requireConfirm],
      body: t.Optional(t.Object({ reason: t.Optional(t.String({ maxLength: 500 })) })),
    },
  )

  // The latest request, or null, and what still blocks closing
  .get("/me/closure-request", async ({ userId }) => latestClosureRequest(userId!), {
    beforeHandle: membersOnly,
  })

  .delete("/me/closure-request", async ({ userId }) => cancelClosure(userId!), {
    beforeHandle: membersOnly,
  })

  // Admin routes
  .use(requireAdmin)

  // Pending first, then newest. Only pending requests carry blockers.
  .get(
    "/closure-requests",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const { data, total } = await listClosureRequests({
        status: query.status,
        from,
        size: to - from + 1,
      });
      return { data, total, page: query.page ?? 1, limit: query.limit ?? 20 };
    },
    {
      query: t.Composite([
        paginationQS,
        t.Object({
          status: t.Optional(
            t.Union([
              t.Literal("pending"),
              t.Literal("cancelled"),
              t.Literal("rejected"),
              t.Literal("closed"),
              t.Literal("all"),
            ]),
          ),
        }),
      ]),
    },
  )

  /**
   * Close the member's account. It cannot be opened again.
   *
   * @route POST /members/closure-requests/:id/close
   * @group Members
   * @returns {Object} 200 - `request`
   * @returns {Error} 403 - `confirm_password` or `own_account`
   * @returns {Error} 404 - `request_not_found`
   * @returns {Error} 409 - `blocked` (with `blockers`) or `already_decided`
   */
  .post(
    "/closure-requests/:id/close",
    async ({ params, userId }) => closeAccount(params.id, userId!),
    { beforeHandle: requireConfirm, params: uuidParam },
  )

  // Say no, and tell the member why
  .post(
    "/closure-requests/:id/reject",
    async ({ params, body, userId }) => rejectClosure(params.id, userId!, body.note.trim()),
    {
      params: uuidParam,
      body: t.Object({ note: t.String({ pattern: "\\S", minLength: 5, maxLength: 500 }) }),
    },
  )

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
        throw new Error(
          err instanceof AuthError ? err.message : "Could not create the member",
        );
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
      const [data] = await sql<
        Row<"profiles">[]
      >`SELECT * FROM profiles WHERE id = ${params.id}`;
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

  // Suspend or bring back a member. New members are approved with
  // POST /members/:id/approve, and the database alone gives out numbers.
  .patch(
    "/:id",
    async ({ params, body, userId, set }) => {
      const data = await sql.begin(async (tx) => {
        const [before] = await tx<Row<"profiles">[]>`
          SELECT * FROM profiles WHERE id = ${params.id} FOR UPDATE
        `;
        if (!before) return null;
        if (body.status && before.status === "closed") throw stillClosed();
        if (body.status === "active" && before.status !== "active" && !before.member_no) {
          throw new MoneyError(
            409,
            "not_approved",
            "This person is not a member yet. Approve the application instead.",
          );
        }
        const [row] = await tx<Row<"profiles">[]>`
          UPDATE profiles ${setWithTimestamp(tx, body)} WHERE id = ${params.id} RETURNING *
        `;
        await writeAuditLog(
          {
            actor_id: userId!,
            action: "update_member",
            entity: "profiles",
            entity_id: params.id,
            metadata: { from: before.status, to: row.status },
          },
          tx,
        );
        return row;
      });
      if (!data) {
        set.status = 404;
        throw new Error("Member not found");
      }
      return data;
    },
    {
      params: uuidParam,
      // Note: admin status is managed via /admins (admin_profiles), not here —
      // profiles.role no longer grants admin authorization.
      body: t.Partial(
        t.Object({
          status: t.Union([t.Literal("pending"), t.Literal("active"), t.Literal("suspended")]),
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
   * BEFORE UPDATE trigger) takes the next one from a sequence, and only when
   * `member_no IS NULL`.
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
   * @returns {Error} 409 - The registration fee is neither paid nor waived, or the account is closed
   */
  .post(
    "/:id/approve",
    async ({ params, userId, set }) => {
      // `status <> 'active'` is the concurrency gate, not a precondition
      // check: of two simultaneous approvals only one matches a row, so only
      // one audit entry and one notification are written. The loser gets none.
      const data = await sql.begin(async (tx) => {
        const [before] = await tx<
          (Row<"profiles"> & { registration_fee_waived_at: string | null })[]
        >`SELECT * FROM profiles WHERE id = ${params.id} AND status <> 'active' FOR UPDATE`;
        if (!before) return undefined;
        if (before.status === "closed") throw stillClosed();
        if (
          !before.member_no &&
          !before.registration_fee_paid &&
          !before.registration_fee_waived_at
        ) {
          throw new MoneyError(
            409,
            "fee_not_paid",
            "The registration fee has not been paid. Record the payment, or ask for a waiver.",
          );
        }
        const [row] = await tx<Row<"profiles">[]>`
          UPDATE profiles SET status = 'active', updated_at = now() WHERE id = ${params.id} RETURNING *
        `;
        await writeAuditLog(
          {
            actor_id: userId!,
            action: "approve_member",
            entity: "profiles",
            entity_id: params.id,
            metadata: { member_no: row.member_no },
          },
          tx,
        );
        return row;
      });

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
