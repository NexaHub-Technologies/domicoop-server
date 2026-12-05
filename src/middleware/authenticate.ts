import Elysia from "elysia";
import { resolveUserFromToken } from "@/lib/auth";

const PUBLIC_PATHS = [
  "/v1/banks",
  "/v1/auth/login",
  "/v1/auth/register",
  "/v1/auth/reset-password",
  "/v1/auth/confirm-reset",
  "/v1/auth/refresh",
  "/v1/webhooks/paystack",
  // Scheduled jobs authenticate with CRON_SECRET instead of a user token
  // (see routes/v1/cron.ts). The notification WebSocket never reaches this
  // middleware: src/server.ts upgrades it before Elysia sees the request.
  "/v1/cron/",
  "/banks",
  "/auth/login",
  "/auth/register",
  "/auth/reset-password",
  "/auth/confirm-reset",
  "/auth/refresh",
  "/webhooks/paystack",
];

// Paths that are only public for GET — the same path also serves
// admin-only writes (e.g. POST /announcements creates one), so these need
// an exact + method match rather than a startsWith prefix.
const PUBLIC_GET_PATHS = ["/v1/announcements", "/announcements"];

// Public, but matched EXACTLY rather than by prefix.
//
// PUBLIC_PATHS uses startsWith, which is fine for a whole namespace but wrong
// here: "/v1/registration/window" is a prefix of "/v1/registration/windows",
// the admin intake management endpoints. A prefix entry would hand those to
// anonymous callers. Anything sharing a stem with an admin route belongs in
// this list, not that one.
const PUBLIC_EXACT_PATHS = [
  "/v1/registration/window",
  "/v1/registration/apply",
  "/v1/registration/precheck",
  "/v1/registration/intent",
  "/registration/window",
  "/registration/apply",
  "/registration/precheck",
  "/registration/intent",
];

export const authenticate = new Elysia({ name: "authenticate" }).derive(
  { as: "global" },
  async ({ headers, set, path, request }) => {
    if (PUBLIC_PATHS.some((p) => path.startsWith(p))) {
      return;
    }
    if (PUBLIC_EXACT_PATHS.some((p) => path === p || path === `${p}/`)) {
      return;
    }
    // path can arrive with or without a trailing slash depending on how the
    // client requested it, so compare both forms.
    if (
      request.method === "GET" &&
      PUBLIC_GET_PATHS.some((p) => path === p || path === `${p}/`)
    ) {
      return;
    }

    const authHeader = headers["authorization"];
    if (!authHeader?.startsWith("Bearer ")) {
      set.status = 401;
      throw new Error("Missing or malformed Authorization header");
    }
    const token = authHeader.replace("Bearer ", "").trim();

    const resolved = await resolveUserFromToken(token);
    if (!resolved) {
      set.status = 401;
      throw new Error("Invalid or expired token");
    }

    return { ...resolved, token };
  },
);
