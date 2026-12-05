import { rateLimit, DefaultContext, type Context, type Options } from "elysia-rate-limit";
import { sql } from "@/lib/db";

const errResponse = (msg: string) =>
  new Response(JSON.stringify({ error: msg, reason: "too_many_attempts" }), {
    status: 429,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Client IP used as the rate-limit key.
 *
 * On Vercel, `x-real-ip` and `x-forwarded-for` are set by Vercel's edge and
 * overwrite whatever the client sent, so they are trustworthy there. A header
 * like `cf-connecting-ip` is passed through untouched, so a client could set
 * it to a fresh value on every request to dodge the limit. It is therefore
 * only consulted off Vercel, where the previous behaviour is kept.
 */
const getClientId = (req: Request) => {
  const headers = req.headers;
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = headers.get("x-real-ip");

  if (process.env.VERCEL) {
    return realIp || forwarded || "unknown";
  }

  const cfConnectingIp = headers.get("cf-connecting-ip");
  return cfConnectingIp || realIp || forwarded || "unknown";
};

/** How long to stop calling the database after a failure before trying again. */
const SHARED_STORE_RETRY_MS = 60_000;

/**
 * Rate-limit counters kept in Postgres (public.rate_limits, migration
 * db/migrations/0002), so the limit holds across every instance of the server.
 * The library's default store is in memory, which on Vercel gives each
 * function instance its own count, so N instances allow N times the limit.
 *
 * If the database call fails, e.g. because that migration hasn't been
 * applied, this falls back to the in-memory store, the previous behaviour,
 * and retries the database a minute later. Limiting per instance is better
 * than failing auth requests or not limiting at all.
 */
class SharedRateLimitContext implements Context {
  private duration = 60_000;
  private readonly fallback = new DefaultContext();
  private unavailableUntil = 0;

  constructor(private readonly namespace: string) {}

  init(options: Omit<Options, "context">): void {
    this.duration = options.duration;
    this.fallback.init(options);
  }

  private key(key: string): string {
    return `${this.namespace}:${key}`;
  }

  private markUnavailable(message: string): void {
    if (Date.now() >= this.unavailableUntil) {
      console.error(
        `[RateLimit] Shared store unavailable, limiting per instance for ${SHARED_STORE_RETRY_MS / 1000}s: ${message}`,
      );
    }
    this.unavailableUntil = Date.now() + SHARED_STORE_RETRY_MS;
  }

  async increment(key: string): Promise<{ count: number; nextReset: Date }> {
    if (Date.now() < this.unavailableUntil) return this.fallback.increment(key);

    try {
      const [row] = await sql<{ hits: number; resets_at: string }[]>`
        SELECT hits, resets_at FROM rate_limit_hit(${this.key(key)}, ${this.duration})
      `;
      if (!row) throw new Error("no row returned");
      return { count: row.hits, nextReset: new Date(row.resets_at) };
    } catch (error) {
      this.markUnavailable((error as Error).message);
      return this.fallback.increment(key);
    }
  }

  async decrement(key: string): Promise<void> {
    if (Date.now() < this.unavailableUntil) return this.fallback.decrement(key);

    try {
      await sql`SELECT rate_limit_undo(${this.key(key)})`;
    } catch (error) {
      this.markUnavailable((error as Error).message);
      await this.fallback.decrement(key);
    }
  }

  // The plugin never calls reset() or kill(); they act on the fallback only.
  // Shared counters expire on their own, and the cron prunes old rows.
  async reset(key?: string): Promise<void> {
    await this.fallback.reset(key);
  }

  kill(): void {
    this.fallback.kill();
  }
}

/** Delete expired counters. Called by the daily cleanup cron. */
export async function pruneRateLimits(): Promise<{
  success: boolean;
  deletedCount: number;
  error?: string;
}> {
  try {
    const [{ deleted }] = await sql<
      { deleted: number }[]
    >`SELECT prune_rate_limits() AS deleted`;
    return { success: true, deletedCount: deleted };
  } catch (error) {
    const message = (error as Error).message;
    console.error("[RateLimit] Prune failed:", message);
    return { success: false, deletedCount: 0, error: message };
  }
}

// scoping: "scoped" limits only the route group that mounts the plugin —
// the default ("global") registers an app-wide onRequest hook, which made
// the 10/min auth limit apply to every endpoint.
export const authRateLimit = rateLimit({
  max: 10,
  duration: 60_000,
  generator: getClientId,
  scoping: "scoped",
  context: new SharedRateLimitContext("auth"),
  errorResponse: errResponse("Too many auth attempts. Wait 1 minute."),
});
