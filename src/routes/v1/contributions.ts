import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { blockSuspended } from "@/middleware/blockSuspended";
import { sql, type Row } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { paginate, uuidParam } from "@/utils/validators";
import { NotificationService } from "@/services/notificationService";
import { getSettings, MoneyError } from "@/services/money/core";
import { memberBalances } from "@/services/money/ledger";
import { verifyForMember } from "@/services/money/settle";

const notificationService = NotificationService.getInstance();

const CONTRIBUTION_COLUMNS = [
  "id",
  "amount",
  "shares",
  "social",
  "savings",
  "deposit",
  "year",
  "month",
  "transaction_ref",
  "member_no",
  "member_email",
  "payment_method",
  "payment_status",
  "notes",
  "created_at",
  "updated_at",
];

export const contributionRoutes = new Elysia({ prefix: "/contributions" })
  .use(authenticate)

  // (tabs)/savings.tsx + transactions/contribution-details.tsx → GET /contributions/me
  // Returns all contributions with balance summary (calculated from successful contributions only)
  .get(
    "/me",
    async ({ userId: _userId, query }) => {
      const userId = _userId!;
      const year = query.year ?? new Date().getFullYear();
      const { from, to } = paginate(Number(query.page) || 1, Number(query.limit) || 20);

      const limit = to - from + 1;
      const [
        allContributions,
        [{ count: contributionCount }],
        successData,
        transactions,
        [{ count: transactionCount }],
      ] = await Promise.all([
        sql`
          SELECT ${sql(CONTRIBUTION_COLUMNS)}
            FROM contributions
           WHERE member_id = ${userId}
           ORDER BY created_at DESC
           LIMIT ${limit} OFFSET ${from}
        `,
        sql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM contributions WHERE member_id = ${userId}
        `,
        sql<
          {
            amount: number;
            shares: number | null;
            social: number | null;
            savings: number | null;
            deposit: number | null;
            month: string;
            year: number;
          }[]
        >`
          SELECT amount, shares, social, savings, deposit, month, year
            FROM contributions
           WHERE member_id = ${userId} AND payment_status = 'success'
        `,
        sql`
          SELECT id, amount, type, status, channel, description, created_at, paystack_ref
            FROM transactions
           WHERE member_id = ${userId}
           ORDER BY created_at DESC
           LIMIT ${limit} OFFSET ${from}
        `,
        sql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM transactions WHERE member_id = ${userId}
        `,
      ]);

      // Calculate total savings balance from successful contributions only
      const totalBalance = successData.reduce((s, c) => s + Number(c.amount), 0);

      // Calculate allocation totals
      const totalShares = successData.reduce((s, c) => s + Number(c.shares ?? 0), 0);
      const totalSocial = successData.reduce((s, c) => s + Number(c.social ?? 0), 0);
      const totalSavings = successData.reduce((s, c) => s + Number(c.savings ?? 0), 0);
      const totalDeposit = successData.reduce((s, c) => s + Number(c.deposit ?? 0), 0);

      // Calculate yearly balance
      const yearBalance = successData
        .filter((c) => c.year === year)
        .reduce((s, c) => s + Number(c.amount), 0);

      // Calculate monthly breakdown
      const monthlyBreakdown = successData.reduce<Record<string, number>>((acc, c) => {
        acc[c.month] = (acc[c.month] ?? 0) + Number(c.amount);
        return acc;
      }, {});

      // Once the ledger is official it also knows about withdrawals.
      const ledger = (await getSettings()).ledger_reads ? await memberBalances(userId) : null;

      return {
        contributions: allContributions,
        total_count: contributionCount,
        total_balance: ledger
          ? (ledger.shares + ledger.savings + ledger.deposit) / 100 + totalSocial
          : totalBalance,
        total_shares: ledger ? ledger.shares / 100 : totalShares,
        total_social: totalSocial,
        total_savings: ledger ? ledger.savings / 100 : totalSavings,
        total_deposit: ledger ? ledger.deposit / 100 : totalDeposit,
        owed_back: ledger ? ledger.owed_back / 100 : 0,
        year_balance: yearBalance,
        monthly_breakdown: monthlyBreakdown,
        transactions,
        total_transactions: transactionCount,
        page: Number(query.page) || 1,
        limit: Number(query.limit) || 20,
      };
    },
    {
      query: t.Partial(
        t.Object({
          year: t.Numeric(),
          month: t.String(),
          page: t.Numeric(),
          limit: t.Numeric(),
        }),
      ),
    },
  )

  .use(blockSuspended)

  // Retired: members could record a contribution with no payment behind it.
  // Money comes in through POST /payments/intents, or is recorded by two
  // admins (POST /money/requests, kind manual_payment).
  .post("/", ({ set }) => {
    set.status = 410;
    return {
      error: "Contributions are recorded when the payment is made.",
      reason: "use_payment_intent",
    };
  })

  // transactions/add-contribution.tsx → POST /contributions/verify
  // The reference must come from POST /payments/intents and belong to the
  // caller. Who, how much and which month were fixed then.
  .post(
    "/verify",
    async ({ userId, body }) => {
      try {
        const paid = await verifyForMember(userId!, body.reference, {
          purpose: "contribution",
        });
        return {
          verified: paid.credited,
          ...(paid.already && { already_processed: true }),
          ...(!paid.credited && { reason: "being_checked" }),
          contribution: paid.contribution,
        };
      } catch (err) {
        // The app reads a payment that is not finished as { verified: false, status }.
        if (err instanceof MoneyError && err.reason === "payment_not_successful") {
          return { verified: false, status: err.details.status };
        }
        throw err;
      }
    },
    { body: t.Object({ reference: t.String({ minLength: 1, maxLength: 200 }) }) },
  )

  // transactions/contribution-details-info.tsx → GET /contributions/:id
  .get(
    "/:id",
    async ({ params, userId: _userId, role, set }) => {
      const userId = _userId!;
      const [data] = await sql`
        SELECT ${sql(CONTRIBUTION_COLUMNS.map((c) => `c.${c}`))},
               COALESCE((
                 SELECT json_agg(json_build_object(
                          'paystack_ref', t.paystack_ref,
                          'channel', t.channel,
                          'created_at', t.created_at
                        ) ORDER BY t.created_at)
                   FROM transactions t
                  WHERE t.contribution_id = c.id
               ), '[]'::json) AS transactions
          FROM contributions c
         WHERE c.id = ${params.id}
           ${role !== "admin" ? sql`AND c.member_id = ${userId}` : sql``}
      `;
      if (!data) {
        set.status = 404;
        throw new Error("Contribution not found");
      }
      return data;
    },
    { params: uuidParam },
  )

  // Admin routes
  .use(requireAdmin)

  .get(
    "/",
    async ({ query }) => {
      const { from, to } = paginate(query.page, query.limit);
      // A function, not a shared fragment: each query gets its own copy
      const where = () => sql`
        WHERE true
          ${query.status ? sql`AND c.payment_status = ${query.status}` : sql``}
          ${query.member_id ? sql`AND c.member_id = ${query.member_id}` : sql``}
          ${query.year ? sql`AND c.year = ${query.year}` : sql``}
      `;
      const [data, [{ count }]] = await Promise.all([
        sql`
          SELECT c.*,
                 (SELECT json_build_object('full_name', p.full_name, 'member_no', p.member_no)
                    FROM profiles p WHERE p.id = c.member_id) AS profiles
            FROM contributions c
            ${where()}
           ORDER BY c.created_at DESC
           LIMIT ${to - from + 1} OFFSET ${from}
        `,
        sql<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM contributions c ${where()}`,
      ]);
      return { data, total: count };
    },
    {
      query: t.Partial(
        t.Object({
          page: t.Numeric(),
          limit: t.Numeric(),
          status: t.String(),
          member_id: t.String(),
          year: t.Numeric(),
        }),
      ),
    },
  )

  // Close a payment that never happened. A paid contribution is never edited
  // here: it is reversed by two people (POST /money/requests).
  .patch(
    "/:id/status",
    async ({ params, body, userId, set }) => {
      const data = await sql.begin(async (tx) => {
        const [row] = await tx<Row<"contributions">[]>`
          UPDATE contributions SET payment_status = ${body.status}, updated_at = now()
           WHERE id = ${params.id} AND payment_status = 'pending'
          RETURNING *
        `;
        if (row) {
          await writeAuditLog(
            {
              actor_id: userId!,
              action: `contribution_${body.status}`,
              entity: "contributions",
              entity_id: params.id,
            },
            tx,
          );
        }
        return row;
      });
      if (!data) {
        const [existing] = await sql<{ payment_status: string }[]>`
          SELECT payment_status FROM contributions WHERE id = ${params.id}
        `;
        set.status = existing ? 409 : 404;
        return {
          error: existing
            ? `A contribution that is '${existing.payment_status}' cannot be changed by hand.`
            : "Contribution not found",
          ...(existing && { reason: "not_pending" }),
        };
      }

      await notificationService.notify({
        userIds: [data.member_id],
        type: "contribution",
        title: "Contribution Issue",
        body: `Your contribution for ${data.month} was marked as ${body.status}. Please contact support if this is unexpected.`,
        data: {
          event: `contribution_${body.status}`,
          contribution_id: params.id,
          month: data.month,
        },
        action: { label: "View Contributions", url: "/contributions" },
      });
      return data;
    },
    {
      params: uuidParam,
      body: t.Object({ status: t.Union([t.Literal("failed"), t.Literal("abandoned")]) }),
    },
  );
