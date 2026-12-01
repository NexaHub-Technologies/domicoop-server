import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { sql } from "@/lib/db";
import { writeAuditLog } from "@/utils/audit";
import { distributeDividends } from "@/services/dividendDistribution";

export const dividendRoutes = new Elysia({ prefix: "/dividends" })
  .use(authenticate)
  .use(requireAdmin)

  // GET /dividends — list all dividends
  .get(
    "/",
    async ({ query }) => {
      const year = query.year ?? new Date().getFullYear();
      const data = await sql`
        SELECT d.*,
               (SELECT json_build_object('full_name', p.full_name, 'member_no', p.member_no)
                  FROM profiles p WHERE p.id = d.member_id) AS profiles
          FROM dividends d
         WHERE d.year = ${year}
         ORDER BY d.created_at DESC
      `;
      return { data, total: null };
    },
    { query: t.Partial(t.Object({ year: t.Numeric() })) },
  )

  // POST /dividends/preview — preview dividend distribution
  .post(
    "/preview",
    async ({ body }) => {
      const activeMembers = await sql<
        { id: string; full_name: string; member_no: string | null }[]
      >`SELECT id, full_name, member_no FROM profiles WHERE status = 'active'`;

      if (!activeMembers.length) throw new Error("No active members found");

      // Calculate total verified contributions for the year
      const contributions = await sql<{ member_id: string; amount: number }[]>`
        SELECT member_id, amount FROM contributions
         WHERE year = ${body.year} AND payment_status = 'success'
      `;

      // Aggregate contributions per member
      const memberTotals: Record<string, number> = {};
      let grandTotal = 0;
      contributions.forEach((c) => {
        const amt = Number(c.amount);
        memberTotals[c.member_id] = (memberTotals[c.member_id] ?? 0) + amt;
        grandTotal += amt;
      });

      // Calculate dividends
      const preview = activeMembers
        .map((m) => {
          const memberContrib = memberTotals[m.id] ?? 0;
          const shareRatio = grandTotal > 0 ? memberContrib / grandTotal : 0;
          const dividendAmount = parseFloat((body.total_amount * shareRatio).toFixed(2));
          return {
            member_id: m.id,
            full_name: m.full_name,
            member_no: m.member_no,
            contribution_amount: memberContrib,
            dividend_amount: dividendAmount,
          };
        })
        .filter((d) => d.dividend_amount > 0);

      return {
        year: body.year,
        total_amount: body.total_amount,
        total_members: preview.length,
        grand_total_contributions: grandTotal,
        preview,
      };
    },
    {
      body: t.Object({
        year: t.Number(),
        total_amount: t.Number({ minimum: 1 }),
      }),
    },
  )

  // POST /dividends/distribute — execute dividend distribution
  .post(
    "/distribute",
    async ({ body, userId }) => {
      const results = await distributeDividends(body.dividends, body.year);

      await writeAuditLog({
        actor_id: userId!,
        action: "dividend_distribute",
        entity: "dividends",
        metadata: { year: body.year, count: body.dividends.length },
      });

      return { results };
    },
    {
      body: t.Object({
        year: t.Number(),
        dividends: t.Array(
          t.Object({
            member_id: t.String(),
            amount: t.Number({ minimum: 1 }),
          }),
        ),
      }),
    },
  );
