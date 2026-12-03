import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { sql } from "@/lib/db";

export const reportRoutes = new Elysia({ prefix: "/reports" })
  .use(authenticate)
  .use(requireAdmin)

  // GET /reports/summary?year=2026 — financial summary
  .get(
    "/summary",
    async ({ query }) => {
      const year = query.year ?? new Date().getFullYear();

      const [contributions, loans, members, transactions, dividends] = await Promise.all([
        // Total contributions
        sql<{ amount: number; payment_status: string | null }[]>`
          SELECT amount, payment_status FROM contributions WHERE year = ${year}
        `,

        // Loans summary
        sql<
          {
            amount_requested: number;
            amount_approved: number | null;
            balance: number;
            status: string;
          }[]
        >`SELECT amount_requested, amount_approved, balance, status FROM loans`,

        // Member stats
        sql<{ status: string }[]>`SELECT status FROM profiles`,

        // Money received in the year. transactions.amount is kobo.
        sql<{ amount: number; type: string; status: string }[]>`
          SELECT amount, type, status FROM transactions
           WHERE created_at >= make_timestamptz(${year}, 1, 1, 0, 0, 0, 'Africa/Lagos')
             AND created_at < make_timestamptz(${year + 1}, 1, 1, 0, 0, 0, 'Africa/Lagos')
        `,

        // Dividends
        sql<{ amount: number; status: string; year: number }[]>`
          SELECT amount, status, year FROM dividends WHERE year = ${year}
        `,
      ]);

      const verifiedContributions = contributions.filter(
        (c) => c.payment_status === "success",
      );
      const totalContributions = verifiedContributions.reduce(
        (s, c) => s + Number(c.amount),
        0,
      );

      const totalLoanRequests = loans.reduce((s, l) => s + Number(l.amount_requested), 0);
      const totalLoanApproved = loans.reduce((s, l) => s + Number(l.amount_approved ?? 0), 0);
      // Only loans that were really paid out are owed.
      const activeLoans = loans.filter((l) => ["disbursed", "repaying"].includes(l.status));
      const totalLoanOutstanding = activeLoans.reduce((s, l) => s + Number(l.balance), 0);

      const naira = (type: string) =>
        transactions
          .filter((t) => t.status === "success" && t.type === type)
          .reduce((s, t) => s + Number(t.amount), 0) / 100;
      const received = {
        contributions: naira("contribution"),
        loan_repayments: naira("loan_repayment"),
        registration_fees: naira("registration"),
      };
      const totalRevenue =
        received.contributions + received.loan_repayments + received.registration_fees;

      const totalDividendsPaid = dividends
        .filter((d) => d.status === "success")
        .reduce((s, d) => s + Number(d.amount), 0);

      return {
        year,
        summary: {
          total_members: members.length,
          active_members: members.filter((m) => m.status === "active").length,
          pending_members: members.filter((m) => m.status === "pending").length,
        },
        contributions: {
          total: totalContributions,
          count: verifiedContributions.length,
          pending: contributions.filter((c) => c.payment_status === "pending").length,
        },
        loans: {
          total_requested: totalLoanRequests,
          total_approved: totalLoanApproved,
          total_outstanding: totalLoanOutstanding,
          count: loans.length,
          active: activeLoans.length,
        },
        transactions: {
          // Naira, for the chosen year.
          total_revenue: totalRevenue,
          ...received,
          count: transactions.filter((t) => t.status === "success").length,
        },
        dividends: {
          total_paid: totalDividendsPaid,
          count: dividends.filter((d) => d.status === "success").length,
        },
      };
    },
    { query: t.Partial(t.Object({ year: t.Numeric() })) },
  );
