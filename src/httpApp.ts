import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";
import { logger } from "@bogeychan/elysia-logger";
import { v1Routes } from "@/routes/v1";
import { ACCOUNT_CLOSED, AccountClosedError } from "@/lib/auth";
import { pgCode } from "@/lib/db";
import { MoneyError } from "@/services/money/core";

/** Postgres' code for an error raised by one of our own triggers. */
const RAISED = "P0001";

/**
 * A browser app on a developer's machine may call a local server, and a hosted
 * one only where ALLOW_LOCALHOST_ORIGINS=true (the dev deployment). Production
 * leaves it unset, so a local admin portal pointed at it by mistake is blocked.
 */
const localOrigins =
  !process.env.VERCEL || process.env.ALLOW_LOCALHOST_ORIGINS === "true"
    ? ["http://localhost:3000", "http://localhost:3001"]
    : [];

// Allow a primary hosted admin origin plus explicit aliases such as the dev
// portal's custom domain. Keep origins comma-separated, not wildcarded.
const adminOrigins = (process.env.CLIENT_ADMIN_ORIGIN ?? "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

/** The one line of a validation error that says what is wrong. */
function validationSummary(message: string): string {
  try {
    const parsed = JSON.parse(message) as { summary?: string; message?: string };
    return parsed.summary ?? parsed.message ?? "Some of the details are not valid.";
  } catch {
    return "Some of the details are not valid.";
  }
}

/**
 * The HTTP application, without a listener. src/server.ts serves it (and the
 * notification WebSocket) through Bun.serve(), locally, on Railway, and on Vercel.
 */
export const app = new Elysia()
  .use(
    cors({
      origin: [...adminOrigins, ...localOrigins, /^exp:\/\//],
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", "x-money-confirm"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    }),
  )
  // postgres.js results are an Array subclass. Elysia serialises those but
  // skips the headers set by earlier hooks, so routes returning a raw
  // `sql\`...\`` result (GET /v1/admins, /members/applications/pending, ...)
  // went out with no CORS headers and every browser call to them failed.
  // Hand Elysia a plain array instead. Must stay before the routes.
  .onAfterHandle({ as: "global" }, ({ response }) =>
    Array.isArray(response) && response.constructor !== Array ? [...response] : undefined,
  )
  .use(logger({ level: "info" }))
  .use(swagger({ documentation: { info: { title: "DOMICOOP API", version: "2.0.0" } } }))

  // Must come before the routes: Elysia only applies it to what follows.
  .onError(({ code, error, set, path }) => {
    const err = error as Error;
    // The apps act on the reason of every change-password error.
    const why = (reason: string) =>
      path.startsWith("/v1/auth/change-password") ? { reason } : {};
    if (error instanceof MoneyError) {
      set.status = error.status;
      return { error: error.message, reason: error.reason, ...error.details };
    }
    if (error instanceof AccountClosedError) {
      set.status = 403;
      return ACCOUNT_CLOSED;
    }
    if (code === "VALIDATION") {
      // Its message repeats everything that was sent, passwords included, so
      // only the part that says what is wrong leaves here, and nothing is logged.
      set.status = 422;
      return {
        error: "Validation failed",
        message: validationSummary(err.message),
        ...why("invalid_input"),
      };
    }
    console.error(`[${code}]`, err.message);
    // A database rule refused it (the guards in migrations 0006 to 0008).
    if (pgCode(error) === RAISED) {
      set.status = 409;
      return { error: `This is not allowed: ${err.message}.`, reason: "refused_by_database" };
    }
    if (code === "NOT_FOUND") {
      set.status = 404;
      return { error: "Route not found" };
    }
    const status = typeof set.status === "number" && set.status >= 400 ? set.status : 500;
    set.status = status;
    // Unexpected failures can carry database details, which stay in the log.
    return {
      error: status === 500 ? "Internal server error" : err.message,
      ...why(
        status === 401 ? "not_signed_in" : status === 500 ? "server_error" : "invalid_input",
      ),
    };
  })

  // Root route - API info
  .get("/", () => ({
    name: "DOMICOOP API",
    version: "2.0.0",
    status: "running",
    documentation: "/swagger",
    health: "/health",
    base_path: "/v1",
  }))

  .get("/health", () => ({
    status: "ok",
    timestamp: new Date().toISOString(),
    env: process.env.NODE_ENV,
  }))

  // Application routes
  .use(v1Routes)

  // Compile once up front so the first request on a cold instance doesn't pay
  // for it. The app never calls .listen(): src/server.ts owns Bun.serve(),
  // which is the only entry point Vercel's Bun runtime accepts.
  .compile();

export type App = typeof app;
