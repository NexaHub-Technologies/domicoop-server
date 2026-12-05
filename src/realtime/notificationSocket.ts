/**
 * Notification WebSocket: GET /v1/ws/notifications
 *
 * Served directly by Bun.serve() in src/server.ts, not by Elysia. Elysia's
 * .ws() upgrades through the server object that app.listen() creates, and
 * Vercel's Bun runtime supports only Bun.serve() as an entry point, not
 * app.listen(). The wire contract is unchanged from the Elysia route:
 *
 * - Auth: the access token (Neon Auth JWT) as `?token=` (browsers cannot set
 *   headers on WebSocket connections) or an `Authorization: Bearer` header.
 *   401 with a plain-text reason when it is missing or invalid, 403 when the
 *   account is closed.
 * - On open: `{ type: "connected", timestamp, channels }`.
 * - Channels: `user-<id>` for everyone, plus `admin-notifications` for admins.
 * - Client messages: `{ type: "ping" }` → `{ type: "pong", timestamp }`,
 *   `{ type: "ack", id }` is logged, malformed JSON → `{ type: "error" }`.
 * - When the member's account is closed: `{ type: "account_closed" }`, then the
 *   server closes the socket with code 4403.
 *
 * Delivery across instances is handled by socketHub (Postgres LISTEN/NOTIFY).
 *
 * On Vercel a connection closes when the function reaches its max duration
 * (300s by default). Clients must reconnect with backoff and resync from
 * GET /v1/notifications. They should already, since deploys and restarts
 * drop the socket the same way.
 */

import type { Server, WebSocketHandler } from "bun";
import { AccountClosedError, resolveUserFromToken, type ResolvedUser } from "@/lib/auth";
import {
  abandonUpgrade,
  addSocket,
  ensureRelay,
  removeSocket,
  type SocketData,
} from "@/realtime/socketHub";

export const NOTIFICATION_SOCKET_PATH = "/v1/ws/notifications";

type ClientMessage = { type: "ping" } | { type: "pong" } | { type: "ack"; id: string };

export function isNotificationSocketPath(pathname: string): boolean {
  return pathname === NOTIFICATION_SOCKET_PATH || pathname === `${NOTIFICATION_SOCKET_PATH}/`;
}

function plain(status: number, body: string): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain" } });
}

/**
 * Authenticate and upgrade. Returns undefined when the request was upgraded
 * (Bun's contract for a fetch handler that hands off to a WebSocket),
 * otherwise the error response.
 */
export async function upgradeNotificationSocket(
  request: Request,
  server: Server<SocketData>,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const authorization = request.headers.get("authorization");
  const headerToken = authorization?.startsWith("Bearer ")
    ? authorization.replace("Bearer ", "").trim()
    : undefined;
  const token = url.searchParams.get("token") || headerToken;

  if (!token) return plain(401, "Missing token (use ?token= or Authorization header)");

  let resolved: ResolvedUser | null;
  try {
    resolved = await resolveUserFromToken(token);
  } catch (err) {
    if (err instanceof AccountClosedError) return plain(403, err.message);
    throw err;
  }
  if (!resolved) return plain(401, "Invalid or expired token");

  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return plain(400, "Expected a websocket connection");
  }

  const { user, isAdmin } = resolved;
  const topics = isAdmin ? ["admin-notifications", `user-${user.id}`] : [`user-${user.id}`];

  await ensureRelay();

  if (server.upgrade(request, { data: { user, isAdmin, topics } })) return undefined;

  abandonUpgrade();
  return plain(400, "Expected a websocket connection");
}

export const notificationSocketHandlers: WebSocketHandler<SocketData> = {
  open(ws) {
    const { user, isAdmin, topics } = ws.data;
    addSocket(ws);
    console.log(
      `[WebSocket] Connected: ${user.email} (${isAdmin ? "admin" : "member"}) → ${topics.join(", ")}`,
    );

    ws.send(
      JSON.stringify({
        type: "connected",
        timestamp: new Date().toISOString(),
        channels: topics,
      }),
    );
  },

  message(ws, raw) {
    try {
      const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
      const message = JSON.parse(text) as ClientMessage;

      switch (message.type) {
        case "ping":
          ws.send(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
          break;

        case "ack":
          console.log(`[WebSocket] Acknowledged: ${message.id}`);
          break;

        default:
          console.log(
            `[WebSocket] Received message type: ${(message as { type: string }).type}`,
          );
      }
    } catch (error) {
      console.error("[WebSocket] Error handling message:", error);
      ws.send(JSON.stringify({ type: "error", message: "Invalid message format" }));
    }
  },

  close(ws) {
    removeSocket(ws);
    console.log(`[WebSocket] Disconnected: ${ws.data?.user?.email ?? "unknown"}`);
  },
};
