import Elysia, { t } from "elysia";
import { authenticate } from "@/middleware/authenticate";
import { requireAdmin } from "@/middleware/requireAdmin";
import { requireOfficer } from "@/middleware/requireOfficer";
import { sql } from "@/lib/db";
import { uuidParam } from "@/utils/validators";
import { requireConfirm } from "@/services/money/confirm";
import {
  cancelRun,
  createRun,
  payRun,
  previewDividends,
  signRun,
} from "@/services/money/dividends";
import { acct, balanceOf } from "@/services/money/ledger";
import { getSettings } from "@/services/money/core";

/**
 * Dividends: preview → freeze a list → secretary and president sign → a third
 * person pays. See services/money/dividends.ts.
 */
const runBody = t.Object({
  year: t.Integer({ minimum: 2020, maximum: 2100 }),
  total_amount: t.Number({ minimum: 1 }),
});

export const dividendRoutes = new Elysia({ prefix: "/dividends" })
  .use(authenticate)
  .use(requireAdmin)

  // GET /dividends — dividends of one year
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

  // GET /dividends/status — can dividends be run, and how much is there?
  .get("/status", async () => ({
    enabled: (await getSettings()).dividends_enabled,
    available_surplus: (await balanceOf(acct.surplus)) / 100,
  }))

  .post("/preview", async ({ body }) => previewDividends(body.year, body.total_amount), {
    body: runBody,
  })

  .get("/runs", async () => {
    return await sql`
      SELECT r.*, r.pool_kobo / 100.0 AS total_amount,
             count(i.id)::int AS members,
             count(i.id) FILTER (WHERE d.status = 'success')::int AS paid,
             s.full_name AS secretary_name, p.full_name AS president_name
        FROM dividend_runs r
        LEFT JOIN dividend_items i ON i.run_id = r.id
        LEFT JOIN dividends d ON d.id = i.dividend_id
        LEFT JOIN admin_profiles s ON s.id = r.secretary_id
        LEFT JOIN admin_profiles p ON p.id = r.president_id
       GROUP BY r.id, s.full_name, p.full_name
       ORDER BY r.created_at DESC
    `;
  })

  .get(
    "/runs/:id",
    async ({ params, set }) => {
      const [run] = await sql`
        SELECT r.*, r.pool_kobo / 100.0 AS total_amount FROM dividend_runs r WHERE r.id = ${params.id}
      `;
      if (!run) {
        set.status = 404;
        return { error: "Dividend list not found" };
      }
      const items = await sql`
        SELECT i.id, i.member_id, m.full_name, m.member_no,
               i.base_kobo / 100.0 AS held, i.amount_kobo / 100.0 AS amount,
               coalesce(d.status, 'not approved') AS status
          FROM dividend_items i
          JOIN profiles m ON m.id = i.member_id
          LEFT JOIN dividends d ON d.id = i.dividend_id
         WHERE i.run_id = ${params.id}
         ORDER BY m.member_no
      `;
      return { ...run, items };
    },
    { params: uuidParam },
  )

  .post(
    "/runs",
    async ({ body, userId }) => createRun(body.year, body.total_amount, userId!),
    {
      beforeHandle: requireConfirm,
      body: runBody,
    },
  )

  .post(
    "/runs/:id/sign",
    async ({ params, userId, officerRole }) =>
      signRun(params.id, { id: userId!, role: officerRole! }),
    { beforeHandle: [requireOfficer, requireConfirm], params: uuidParam },
  )

  .post("/runs/:id/pay", async ({ params, userId }) => payRun(params.id, userId!), {
    beforeHandle: requireConfirm,
    params: uuidParam,
  })

  .post("/runs/:id/cancel", async ({ params, userId }) => cancelRun(params.id, userId!), {
    beforeHandle: requireConfirm,
    params: uuidParam,
  })

  // Retired: it paid whatever list the browser sent.
  .post("/distribute", ({ set }) => {
    set.status = 410;
    return {
      error: "Dividends are now made as a list that two officers sign.",
      reason: "use_dividend_runs",
    };
  });
