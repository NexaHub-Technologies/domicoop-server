import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { blockSuspended } from "@/middleware/blockSuspended";
import { sql, type Row } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { paginate, uuidParam } from "@/utils/validators";
import { allocateContribution, MIN_CONTRIBUTION } from "@/services/contributionAllocation";
import { NotificationService } from "@/services/notificationService";
import {
  verifyContributionPayment,
  VerificationResult,
} from "@/services/contributionVerification";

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

      return {
        contributions: allContributions,
        total_count: contributionCount,
        total_balance: totalBalance,
        total_shares: totalShares,
        total_social: totalSocial,
        total_savings: totalSavings,
        total_deposit: totalDeposit,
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

  // transactions/add-contribution.tsx → POST /contributions
  // Allow pending users to create contributions; only suspended members are blocked.
  // Members cannot self-declare a paid contribution: non-admin submissions are
  // forced to "pending" — the paid path is POST /contributions/verify, where the
  // server confirms the payment with Paystack itself.
  .use(blockSuspended)
  .post(
    "/",
    async ({ userId: _userId, role, body }) => {
      const userId = _userId!;
      if (role !== "admin" && body.payment_status && body.payment_status !== "pending") {
        body.payment_status = "pending";
      }
      const isSuccess = body.payment_status === "success";
      // amount is stored in Naira across all payment_status values; the manual
      // path already receives Naira in body.amount.
      const storedAmount = body.amount;
      const allocation = isSuccess ? allocateContribution(body.amount) : null;

      const [data] = await sql<Row<"contributions">[]>`
        INSERT INTO contributions ${sql({
          member_id: userId,
          amount: storedAmount,
          shares: allocation?.shares ?? null,
          social: allocation?.social ?? null,
          savings: allocation?.savings ?? null,
          deposit: allocation?.deposit ?? null,
          year: body.year,
          month: body.month,
          transaction_ref: body.transaction_ref ?? null,
          member_no: body.member_no ?? null,
          member_email: body.member_email ?? null,
          payment_method: body.payment_method ?? null,
          payment_status: body.payment_status ?? "pending",
          notes: body.notes ?? null,
        })}
        RETURNING *
      `;

      if (isSuccess) {
        await notificationService.notify({
          userIds: [userId],
          type: "contribution",
          title: "Contribution Received",
          body: `Your contribution of ₦${body.amount.toLocaleString()} for ${body.month} has been recorded.`,
          data: {
            event: "contribution_recorded",
            contribution_id: data.id,
            amount: body.amount,
            month: body.month,
          },
          action: { label: "View Contributions", url: "/contributions" },
          notifyAdmins: true,
        });
      }

      return data;
    },
    {
      body: t.Object({
        amount: t.Number({ minimum: MIN_CONTRIBUTION }),
        year: t.Number(),
        month: t.String({ pattern: "^[0-9]{4}-[0-9]{2}$" }),
        transaction_ref: t.Optional(t.String()),
        member_no: t.Optional(t.String()),
        member_email: t.Optional(t.String()),
        payment_method: t.Optional(t.String()),
        payment_status: t.Optional(
          t.Union([
            t.Literal("success"),
            t.Literal("failed"),
            t.Literal("abandoned"),
            t.Literal("pending"),
          ]),
        ),
        notes: t.Optional(t.String()),
      }),
    },
  )

  // transactions/add-contribution.tsx → POST /contributions/verify
  // Server-side Paystack verification: the client sends only the transaction
  // reference; amount and status come from Paystack, never from the client.
  .post(
    "/verify",
    async ({ userId: _userId, body, set }) => {
      const userId = _userId!;
      const result = await verifyContributionPayment(userId, body);

      switch (result.result) {
        case VerificationResult.ReferenceNotFound:
          set.status = 404;
          return {
            verified: false,
            reason: "reference_not_found",
            message: result.message,
          };
        case VerificationResult.PaymentNotSuccessful:
          return { verified: false, status: result.paystack_status };
        case VerificationResult.UnsupportedCurrency:
          set.status = 422;
          return {
            verified: false,
            reason: "unsupported_currency",
            currency: result.currency,
          };
        case VerificationResult.BelowMinimum:
          set.status = 422;
          return {
            verified: false,
            reason: "below_minimum",
            minimum: MIN_CONTRIBUTION,
            amount: result.amount,
          };
        case VerificationResult.AlreadyProcessed:
          return {
            verified: true,
            already_processed: true,
            contribution: result.contribution,
          };
        case VerificationResult.Verified:
          return { verified: true, contribution: result.contribution };
      }
    },
    {
      body: t.Object({
        reference: t.String({ minLength: 1 }),
        year: t.Number(),
        month: t.String({ pattern: "^[0-9]{4}-[0-9]{2}$" }),
        member_no: t.Optional(t.String()),
        member_email: t.Optional(t.String()),
        notes: t.Optional(t.String()),
      }),
    },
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
        sql<{ count: number }[]>`SELECT count(*)::int AS count FROM contributions c ${where()}`,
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

  .patch(
    "/:id/status",
    async ({ params, body, userId: _userId }) => {
      const userId = _userId!;
      const isSuccess = body.status === "success";

      const [current] = await sql<{ amount: number }[]>`
        SELECT amount FROM contributions WHERE id = ${params.id}
      `;

      if (!current) throw new Error("Contribution not found");

      const allocation = isSuccess ? allocateContribution(Number(current.amount)) : null;

      const [data] = await sql<Row<"contributions">[]>`
        UPDATE contributions SET ${sql({
          payment_status: body.status,
          shares: allocation?.shares ?? null,
          social: allocation?.social ?? null,
          savings: allocation?.savings ?? null,
          deposit: allocation?.deposit ?? null,
        })}, updated_at = now()
         WHERE id = ${params.id}
        RETURNING *
      `;
      if (!data) throw new Error("Contribution not found");
      await writeAuditLog({
        actor_id: userId,
        action: `contribution_${body.status}`,
        entity: "contributions",
        entity_id: params.id,
      });

      // Tell the member the outcome of the status review (skip pending)
      if (body.status !== "pending") {
        const amountNaira = Number(data.amount);
        await notificationService.notify({
          userIds: [data.member_id],
          type: "contribution",
          title: isSuccess ? "Contribution Confirmed" : "Contribution Issue",
          body: isSuccess
            ? `Your contribution of ₦${amountNaira.toLocaleString()} for ${data.month} has been confirmed.`
            : `Your contribution for ${data.month} was marked as ${body.status}. Please contact support if this is unexpected.`,
          data: {
            event: `contribution_${body.status}`,
            contribution_id: params.id,
            month: data.month,
          },
          action: { label: "View Contributions", url: "/contributions" },
        });
      }

      return data;
    },
    {
      params: uuidParam,
      body: t.Object({
        status: t.Union([
          t.Literal("success"),
          t.Literal("failed"),
          t.Literal("abandoned"),
          t.Literal("pending"),
        ]),
      }),
    },
  );
