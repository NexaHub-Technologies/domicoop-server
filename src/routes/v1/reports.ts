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

        // Transactions summary
        sql<{ amount: number; type: string; status: string }[]>`
          SELECT amount, type, status FROM transactions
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
      const totalLoanOutstanding = loans.reduce((s, l) => s + Number(l.balance), 0);

      const totalRevenue = transactions
        .filter(
          (t) => t.status === "success" && ["contribution", "loan_repayment"].includes(t.type),
        )
        .reduce((s, t) => s + Number(t.amount), 0);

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
          active: loans.filter((l) => ["disbursed", "repaying"].includes(l.status)).length,
        },
        transactions: {
          total_revenue: totalRevenue,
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
