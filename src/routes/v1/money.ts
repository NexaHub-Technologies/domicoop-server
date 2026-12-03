import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { sql } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { paginate, uuidParam } from "@/utils/validators";
import { requireConfirm, requireSuperAdmin } from "@/services/money/confirm";
import {
  audit,
  getSettings,
  MoneyError,
  payoutsStopped,
  type MoneySettings,
} from "@/services/money/core";
import { runDailyCheck } from "@/services/money/dailyCheck";
import { retryEvents } from "@/services/money/events";
import { memberBalances } from "@/services/money/ledger";
import { checkPayout, confirmOtp, resendOtp } from "@/services/money/payouts";
import {
  approveRequest,
  createRequest,
  rejectRequest,
  REQUEST_KINDS,
} from "@/services/money/requests";

/** Admin screens for money: what needs attention, payouts, requests, the ledger. */

const page = t.Object({
  page: t.Optional(t.Numeric({ minimum: 1, default: 1 })),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, default: 20 })),
  status: t.Optional(t.String()),
});

/** Names for the ids on a row, so screens never show a UUID. */
const adminName = (column: string) =>
  sql`(SELECT full_name FROM admin_profiles a WHERE a.id = ${sql(column)})`;

export const moneyRoutes = new Elysia({ prefix: "/money" })
  .use(authenticate)
  .use(requireAdmin)

  // ---- Settings ----------------------------------------------------------------
  .get("/settings", async () => {
    const settings = await getSettings();
    return { ...settings, payouts_stopped_now: await payoutsStopped() };
  })

  .patch(
    "/settings",
    async ({ body, userId }) => {
      if (Object.keys(body).length === 0)
        throw new MoneyError(400, "nothing", "Nothing to change.");
      return await sql.begin(async (tx) => {
        const [before] = await tx`SELECT * FROM money_settings FOR UPDATE`;
        const next = { ...(before as MoneySettings), ...body } as MoneySettings;
        if (next.loan_max_amount < next.loan_min_amount) {
          throw new MoneyError(
            422,
            "bad_limits",
            "The biggest loan cannot be less than the smallest.",
          );
        }
        const [row] = await tx`
          UPDATE money_settings
             SET ${tx({
               ...body,
               // Turning payouts back on clears the reason they stopped.
               ...(body.payouts_enabled === true && { payouts_stopped_reason: null }),
             })}, updated_by = ${userId!}, updated_at = now()
          RETURNING *
        `;
        const changed = Object.fromEntries(
          Object.keys(body).map((k) => [k, { from: before[k], to: row[k] }]),
        );
        await writeAuditLog(
          {
            actor_id: userId!,
            action: "change_money_settings",
            entity: "money_settings",
            metadata: changed,
          },
          tx,
        );
        return row;
      });
    },
    {
      beforeHandle: [requireSuperAdmin, requireConfirm],
      body: t.Partial(
        t.Object({
          loan_interest_rate: t.Number({ minimum: 0, maximum: 100 }),
          loan_min_amount: t.Number({ exclusiveMinimum: 0 }),
          loan_max_amount: t.Number({ exclusiveMinimum: 0 }),
          loan_savings_multiple: t.Nullable(t.Number({ exclusiveMinimum: 0 })),
          loan_min_months: t.Integer({ minimum: 0, maximum: 60 }),
          split_basis: t.Union([t.Literal("month"), t.Literal("payment")]),
          allow_pending_contributions: t.Boolean(),
          payer_must_not_sign: t.Boolean(),
          bank_wait_hours: t.Integer({ minimum: 0, maximum: 720 }),
          office_wait_hours: t.Integer({ minimum: 0, maximum: 720 }),
          payouts_enabled: t.Boolean(),
          dividends_enabled: t.Boolean(),
          manual_settlement: t.Boolean(),
          ledger_reads: t.Boolean(),
        }),
      ),
    },
  )

  // Anyone on the team may stop payouts, at once and without a password.
  // Starting them again is a settings change (super admin).
  .post(
    "/stop-payouts",
    async ({ body, userId }) =>
      sql.begin(async (tx) => {
        const [row] = await tx`
          UPDATE money_settings
             SET payouts_enabled = false, payouts_stopped_reason = ${body.reason},
                 updated_by = ${userId!}, updated_at = now()
          RETURNING *
        `;
        await writeAuditLog(
          {
            actor_id: userId!,
            action: "stop_payouts",
            entity: "money_settings",
            metadata: { reason: body.reason },
          },
          tx,
        );
        return row;
      }),
    { body: t.Object({ reason: t.String({ minLength: 5, maxLength: 300 }) }) },
  )

  // ---- What needs attention -------------------------------------------------------
  .get("/summary", async () => {
    const [row] = await sql`
      SELECT (SELECT count(*)::int FROM payment_cases WHERE status = 'open') AS open_cases,
             (SELECT count(*)::int FROM payment_cases WHERE status = 'open' AND kind = 'unmatched_payment') AS unmatched,
             (SELECT count(*)::int FROM money_requests WHERE status = 'pending') AS pending_requests,
             (SELECT count(*)::int FROM payouts WHERE status IN ('otp', 'sending', 'sent', 'unknown')) AS moving_payouts,
             (SELECT count(*)::int FROM payment_events WHERE processed_at IS NULL) AS unfinished_events
    `;
    const [last] =
      await sql`SELECT * FROM reconciliation_runs ORDER BY started_at DESC LIMIT 1`;
    return { ...row, payouts_stopped: await payoutsStopped(), last_check: last ?? null };
  })

  .get(
    "/cases",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const status = query.status ?? "open";
      const where = () => sql`WHERE ${status} = 'all' OR c.status = ${status}`;
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT c.*, c.amount_kobo / 100.0 AS amount, p.full_name AS member_name, p.member_no
            FROM payment_cases c LEFT JOIN profiles p ON p.id = c.member_id
            ${where()}
           ORDER BY c.opened_at DESC LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM payment_cases c ${where()}`,
      ]);
      return { data, total: count };
    },
    { query: page },
  )

  // Close a case a person has dealt with. Unmatched money is different: it
  // closes by itself when it is placed or sent back.
  .post(
    "/cases/:id/close",
    async ({ params, body, userId }) =>
      sql.begin(async (tx) => {
        const [found] = await tx<
          { kind: string; status: string; details: { currency?: string } }[]
        >`
          SELECT kind, status, details FROM payment_cases WHERE id = ${params.id} FOR UPDATE
        `;
        if (!found) throw new MoneyError(404, "case_not_found", "Case not found.");
        if (found.status !== "open") {
          throw new MoneyError(409, "already_closed", "This case is already closed.");
        }
        if (found.kind === "unmatched_payment" && found.details.currency === "NGN") {
          throw new MoneyError(
            409,
            "money_still_held",
            "This money is still unmatched. Place it or send it back, and the case closes by itself.",
          );
        }
        const [row] = await tx`
          UPDATE payment_cases
             SET status = 'closed', closed_at = now(), closed_by = ${userId!}, resolution = ${body.resolution}
           WHERE id = ${params.id} RETURNING *
        `;
        await audit(
          tx,
          { kind: "user", id: userId! },
          "close_case",
          "payment_cases",
          params.id,
          {
            resolution: body.resolution,
          },
        );
        return row;
      }),
    {
      params: uuidParam,
      body: t.Object({ resolution: t.String({ minLength: 5, maxLength: 500 }) }),
    },
  )

  // ---- Payouts -----------------------------------------------------------------------
  .get(
    "/payouts",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const where = () => (query.status ? sql`WHERE p.status = ${query.status}` : sql``);
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT p.*, p.amount_kobo / 100.0 AS amount, m.full_name AS member_name, m.member_no,
                 ${adminName("p.requested_by")} AS requested_by_name,
                 ${adminName("p.approved_by")} AS approved_by_name
            FROM payouts p JOIN profiles m ON m.id = p.member_id
            ${where()}
           ORDER BY p.created_at DESC LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<{ count: number }[]>`SELECT count(*)::int AS count FROM payouts p ${where()}`,
      ]);
      return { data, total: count };
    },
    { query: page },
  )
  .post(
    "/payouts/:id/check",
    async ({ params, userId }) => checkPayout(params.id, { kind: "user", id: userId! }),
    { params: uuidParam },
  )
  .post(
    "/payouts/:id/otp",
    async ({ params, body, userId }) =>
      confirmOtp(params.id, body.otp, { kind: "user", id: userId! }),
    { params: uuidParam, body: t.Object({ otp: t.String({ minLength: 1, maxLength: 20 }) }) },
  )
  .post("/payouts/:id/otp/resend", async ({ params }) => resendOtp(params.id), {
    params: uuidParam,
  })

  // ---- Two-person requests --------------------------------------------------------------
  .get(
    "/requests",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const where = () => (query.status ? sql`WHERE r.status = ${query.status}` : sql``);
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT r.*, r.amount_kobo / 100.0 AS amount, m.full_name AS member_name, m.member_no,
                 ${adminName("r.requested_by")} AS requested_by_name,
                 ${adminName("r.decided_by")} AS decided_by_name
            FROM money_requests r LEFT JOIN profiles m ON m.id = r.member_id
            ${where()}
           ORDER BY r.requested_at DESC LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM money_requests r ${where()}`,
      ]);
      return { data, total: count };
    },
    { query: page },
  )
  .post(
    "/requests",
    async ({ body, userId, set }) => {
      const { kind, reason, ...input } = body;
      set.status = 201;
      return createRequest(kind, reason, input, userId!);
    },
    {
      body: t.Composite([
        t.Object({
          kind: t.Union(REQUEST_KINDS.map((k) => t.Literal(k))),
          reason: t.String({ minLength: 5, maxLength: 500 }),
        }),
        t.Partial(
          t.Object({
            member_id: t.String({ format: "uuid" }),
            loan_id: t.String({ format: "uuid" }),
            amount: t.Number({ exclusiveMinimum: 0 }),
            reference: t.String({ maxLength: 200 }),
            purpose: t.Union([
              t.Literal("contribution"),
              t.Literal("loan_repayment"),
              t.Literal("registration"),
            ]),
            month: t.String(),
            received_in: t.Union([t.Literal("bank"), t.Literal("cash")]),
            received_on: t.String(),
            proof: t.String({ maxLength: 500 }),
            bank_name: t.String({ maxLength: 100 }),
            bank_account: t.String({ maxLength: 20 }),
            bank_code: t.String({ maxLength: 12 }),
            savings: t.Number({ minimum: 0 }),
            deposit: t.Number({ minimum: 0 }),
            shares: t.Number({ minimum: 0 }),
            year: t.Integer(),
            lines: t.Array(
              t.Object({
                account: t.String({ maxLength: 60 }),
                debit: t.Optional(t.Number({ minimum: 0 })),
                credit: t.Optional(t.Number({ minimum: 0 })),
              }),
              { maxItems: 20 },
            ),
          }),
        ),
      ]),
    },
  )
  .post(
    "/requests/:id/approve",
    async ({ params, userId, officerRole, isSuperAdmin }) =>
      approveRequest(params.id, {
        id: userId!,
        officerRole: officerRole ?? null,
        isSuperAdmin: isSuperAdmin === true,
      }),
    { beforeHandle: requireConfirm, params: uuidParam },
  )
  .post(
    "/requests/:id/reject",
    async ({ params, body, userId, officerRole, isSuperAdmin }) =>
      rejectRequest(
        params.id,
        { id: userId!, officerRole: officerRole ?? null, isSuperAdmin: isSuperAdmin === true },
        body.note,
      ),
    {
      params: uuidParam,
      body: t.Object({ note: t.String({ minLength: 5, maxLength: 500 }) }),
    },
  )

  // ---- The ledger ----------------------------------------------------------------------
  /** Trial balance: every account, with members' and loans' accounts added up. */
  .get("/ledger/trial-balance", async () => {
    const rows = await sql<{ code: string; name: string; kind: string; balance: number }[]>`
      SELECT split_part(code, ':', 1) AS code, name, kind, sum(balance_kobo) / 100.0 AS balance,
             count(*)::int AS accounts
        FROM ledger_balances
       GROUP BY split_part(code, ':', 1), name, kind
       ORDER BY 1
    `;
    const [{ debits, credits }] = await sql<{ debits: number; credits: number }[]>`
      SELECT coalesce(sum(debit_kobo), 0) / 100.0 AS debits, coalesce(sum(credit_kobo), 0) / 100.0 AS credits
        FROM ledger_lines
    `;
    return { accounts: rows, total_debits: debits, total_credits: credits };
  })

  .get(
    "/ledger/accounts",
    async ({ query }) => {
      return await sql`
        SELECT b.*, b.balance_kobo / 100.0 AS balance, p.full_name AS member_name, p.member_no
          FROM ledger_balances b LEFT JOIN profiles p ON p.id = b.member_id
         WHERE ${query.member_id ? sql`b.member_id = ${query.member_id}` : sql`true`}
           AND ${query.prefix ? sql`b.code LIKE ${`${query.prefix}%`}` : sql`true`}
         ORDER BY b.code LIMIT 500
      `;
    },
    {
      query: t.Partial(
        t.Object({
          member_id: t.String({ format: "uuid" }),
          prefix: t.String({ pattern: "^[0-9]{1,4}$" }),
        }),
      ),
    },
  )

  .get(
    "/ledger/entries",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      const where = () => sql`
        WHERE ${
          query.member_id
            ? sql`EXISTS (
                SELECT 1 FROM ledger_lines l JOIN ledger_accounts a ON a.id = l.account_id
                 WHERE l.entry_id = e.id AND a.member_id = ${query.member_id})`
            : sql`true`
        }
          AND ${
            query.code
              ? sql`EXISTS (
                SELECT 1 FROM ledger_lines l JOIN ledger_accounts a ON a.id = l.account_id
                 WHERE l.entry_id = e.id AND a.code = ${query.code})`
              : sql`true`
          }
          AND ${query.from ? sql`e.happened_at >= ${query.from}` : sql`true`}
          AND ${query.to ? sql`e.happened_at < ${query.to}` : sql`true`}
      `;
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT e.id, e.event_key, e.kind, e.happened_at, e.note, e.details, e.actor, e.created_at,
                 (SELECT json_agg(json_build_object(
                           'account', a.code, 'name', a.name, 'member', p.full_name,
                           'debit', l.debit_kobo / 100.0, 'credit', l.credit_kobo / 100.0) ORDER BY l.id)
                    FROM ledger_lines l
                    JOIN ledger_accounts a ON a.id = l.account_id
                    LEFT JOIN profiles p ON p.id = a.member_id
                   WHERE l.entry_id = e.id) AS lines
            FROM ledger_entries e ${where()}
           ORDER BY e.happened_at DESC, e.created_at DESC
           LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM ledger_entries e ${where()}`,
      ]);
      return { data, total: count };
    },
    {
      query: t.Partial(
        t.Object({
          page: t.Numeric({ minimum: 1 }),
          limit: t.Numeric({ minimum: 1, maximum: 100 }),
          member_id: t.String({ format: "uuid" }),
          code: t.String({ maxLength: 60 }),
          from: t.String({ format: "date" }),
          to: t.String({ format: "date" }),
        }),
      ),
    },
  )

  .get(
    "/members/:id",
    async ({ params }) => {
      const kobo = await memberBalances(params.id);
      return Object.fromEntries(Object.entries(kobo).map(([k, v]) => [k, v / 100]));
    },
    { params: uuidParam },
  )

  // ---- The daily check ---------------------------------------------------------------------
  .get("/checks", async () => {
    return await sql`SELECT * FROM reconciliation_runs ORDER BY started_at DESC LIMIT 60`;
  })
  .post("/checks", async () => runDailyCheck())
  .post("/events/retry", async () => retryEvents());
