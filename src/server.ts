/**
 * Process entry point, the same file locally, on Railway, and on Vercel.
 *
 * Vercel's Bun runtime takes a module that calls Bun.serve() once at startup.
 * Its entrypoint search takes the first of src/app.ts, src/server.ts, ... that
 * imports "elysia". So this file must keep its elysia import, and no src/app.ts
 * may exist (the app is in src/httpApp.ts), or Vercel starts the wrong module
 * and every request fails. Vercel ignores `port`/`hostname` and routes requests and
 * WebSocket upgrades to the handlers given here. Locally and on Railway this
 * is an ordinary Bun server on $PORT.
 *
 * Elysia handles every HTTP request. The notification WebSocket is
 * intercepted first, because Elysia's .ws() needs app.listen(), which Vercel
 * doesn't support. See src/realtime/notificationSocket.ts.
 */

import type { AnyElysia } from "elysia";
import { app } from "@/httpApp";
import {
  isNotificationSocketPath,
  notificationSocketHandlers,
  upgradeNotificationSocket,
} from "@/realtime/notificationSocket";
import { relayMode, type SocketData } from "@/realtime/socketHub";

const handle: AnyElysia["fetch"] = app.fetch;

const server = Bun.serve<SocketData>({
  port: Number(process.env.PORT ?? 3000),

  // Bun drops a connection that is quiet for 10 seconds, even while a slow
  // request is still running. Browsers then send that request a second time.
  idleTimeout: 120,

  fetch(request, server) {
    if (isNotificationSocketPath(new URL(request.url).pathname)) {
      return upgradeNotificationSocket(request, server);
    }
    return handle(request);
  },

  websocket: notificationSocketHandlers,
});

console.log(
  `✓ DOMICOOP API running on http://localhost:${server.port} (WebSocket fan-out: ${relayMode})`,
);
