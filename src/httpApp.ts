import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";
import { logger } from "@bogeychan/elysia-logger";
import { v1Routes } from "@/routes/v1";

/**
 * A browser app on a developer's machine may call a local server, and a hosted
 * one only where ALLOW_LOCALHOST_ORIGINS=true (the dev deployment). Production
 * leaves it unset, so a local admin portal pointed at it by mistake is blocked.
 */
const localOrigins =
  !process.env.VERCEL || process.env.ALLOW_LOCALHOST_ORIGINS === "true"
    ? ["http://localhost:3000", "http://localhost:3001"]
    : [];

/**
 * The HTTP application, without a listener. src/server.ts serves it (and the
 * notification WebSocket) through Bun.serve(), locally, on Railway, and on Vercel.
 */
export const app = new Elysia()
  .use(
    cors({
      origin: [process.env.CLIENT_ADMIN_ORIGIN!, ...localOrigins, /^exp:\/\//],
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization"],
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

  .onError(({ code, error, set }) => {
    const err = error as Error;
    console.error(`[${code}]`, err.message);
    if (code === "VALIDATION") {
      set.status = 422;
      return { error: "Validation failed", details: err.message };
    }
    if (code === "NOT_FOUND") {
      set.status = 404;
      return { error: "Route not found" };
    }
    const status = typeof set.status === "number" && set.status >= 400 ? set.status : 500;
    set.status = status;
    return { error: err.message ?? "Internal server error" };
  })

  // Compile once up front so the first request on a cold instance doesn't pay
  // for it. The app never calls .listen(): src/server.ts owns Bun.serve(),
  // which is the only entry point Vercel's Bun runtime accepts.
  .compile();

export type App = typeof app;
