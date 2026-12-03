import Elysia from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { sql } from "@/lib/db";
import { getSettings } from "@/services/money/core";
import { currentMonth as monthNow } from "@/services/money/intents";
import { memberBalances } from "@/services/money/ledger";

export const dashboardRoutes = new Elysia({ prefix: "/dashboard" })
  .use(authenticate)

  // (tabs)/index.tsx → GET /dashboard/summary
  // Returns all card data needed to render the home dashboard in a single request
  .get("/summary", async ({ userId }) => {
    const currentMonth = monthNow();
    const currentYear = Number(currentMonth.slice(0, 4));

    const [[profile], contributions, [activeLoan], recentTxns, announcements] =
      await Promise.all([
        sql`
          SELECT full_name, member_no, status, avatar_url FROM profiles WHERE id = ${userId!}
        `,
        sql<
          {
            amount: number;
            shares: number | null;
            social: number | null;
            savings: number | null;
            deposit: number | null;
            month: string;
          }[]
        >`
          SELECT amount, shares, social, savings, deposit, month
            FROM contributions
           WHERE member_id = ${userId!} AND year = ${currentYear} AND payment_status = 'success'
        `,
        sql`
          SELECT id, amount_approved, balance, monthly_repayment, status, due_date
            FROM loans
           WHERE member_id = ${userId!} AND status IN ('disbursed', 'repaying')
           ORDER BY created_at DESC
           LIMIT 1
        `,
        sql`
          SELECT id, amount, type, status, created_at, description
            FROM transactions
           WHERE member_id = ${userId!} AND status = 'success'
           ORDER BY created_at DESC
           LIMIT 5
        `,
        sql`
          SELECT id, title, body, created_at
            FROM announcements
           WHERE published
           ORDER BY created_at DESC
           LIMIT 3
        `,
      ]);

    const totalContributions = contributions.reduce((s, c) => s + Number(c.amount), 0);
    const totalSavings = contributions.reduce((s, c) => s + Number(c.savings ?? 0), 0);
    const totalShares = contributions.reduce((s, c) => s + Number(c.shares ?? 0), 0);
    const totalSocial = contributions.reduce((s, c) => s + Number(c.social ?? 0), 0);
    const totalDeposit = contributions.reduce((s, c) => s + Number(c.deposit ?? 0), 0);
    // Once the ledger is official it also knows about withdrawals.
    const ledger = (await getSettings()).ledger_reads ? await memberBalances(userId!) : null;
    const paidThisMonth = contributions.some((c) => c.month === currentMonth);

    return {
      member: profile ?? null,
      total_contributions: totalContributions,
      total_savings: ledger ? ledger.savings / 100 : totalSavings,
      total_shares: ledger ? ledger.shares / 100 : totalShares,
      total_social: totalSocial,
      total_deposit: ledger ? ledger.deposit / 100 : totalDeposit,
      owed_back: ledger ? ledger.owed_back / 100 : 0,
      paid_this_month: paidThisMonth,
      current_month: currentMonth,
      active_loan: activeLoan ?? null,
      recent_transactions: recentTxns,
      announcements,
    };
  });
