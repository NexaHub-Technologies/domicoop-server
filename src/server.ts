/**
 * Process entry point, the same file locally, on Railway, and on Vercel.
 *
 * Vercel's Bun runtime takes a module that calls Bun.serve() once at startup
 * (vercel.json selects the "bun" framework preset, which looks for
 * src/server.ts). It ignores `port`/`hostname` and routes requests and
 * WebSocket upgrades to the handlers given here. Locally and on Railway this
 * is an ordinary Bun server on $PORT.
 *
 * Elysia handles every HTTP request. The notification WebSocket is
 * intercepted first, because Elysia's .ws() needs app.listen(), which Vercel
 * doesn't support. See src/realtime/notificationSocket.ts.
 */

import { app } from "@/app";
import {
  isNotificationSocketPath,
  notificationSocketHandlers,
  upgradeNotificationSocket,
} from "@/realtime/notificationSocket";
import { relayMode, type SocketData } from "@/realtime/socketHub";

const handle = app.fetch;

const server = Bun.serve<SocketData>({
  port: Number(process.env.PORT ?? 3000),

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
