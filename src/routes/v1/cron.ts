/**
 * Scheduled maintenance, triggered over HTTP.
 *
 * On Vercel, the `crons` entry in vercel.json calls these routes with
 * `Authorization: Bearer $CRON_SECRET`. Anywhere else, any scheduler can call
 * them the same way, e.g. `curl -H "Authorization: Bearer $CRON_SECRET" ...`.
 * `bun run cleanup:notifications` still works for one-off runs.
 *
 * Without CRON_SECRET set, every call is refused. These routes delete rows, so
 * they must not be open.
 */

import Elysia from "elysia";
import crypto from "crypto";
import { cleanupOldNotifications } from "@/jobs/cleanupNotifications";
import { runDailyCheck } from "@/services/money/dailyCheck";
import { pruneRateLimits } from "@/middleware/rateLimiter";

function authorized(header: string | undefined): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[Cron] CRON_SECRET is not set; refusing scheduled job call");
    return false;
  }
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header ?? "");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export const cronRoutes = new Elysia({ prefix: "/cron" })
  // Compare our money records with Paystack's. See services/money/dailyCheck.ts.
  .get("/daily-money-check", async ({ headers, set }) => {
    if (!authorized(headers["authorization"])) {
      set.status = 401;
      return { error: "Unauthorized" };
    }
    const run = await runDailyCheck();
    return { ok: run.ok, checks: run.checks };
  })
  .get("/cleanup-notifications", async ({ headers, set }) => {
    if (!authorized(headers["authorization"])) {
      set.status = 401;
      return { error: "Unauthorized" };
    }

    const [notifications, rateLimits] = await Promise.all([
      cleanupOldNotifications(),
      pruneRateLimits(),
    ]);

    if (!notifications.success) set.status = 500;
    return { notifications, rate_limits: rateLimits };
  });
