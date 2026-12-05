/**
 * Fan-out for the notification WebSocket.
 *
 * Sockets are held by whichever process accepted them. On a single long-lived
 * process (local dev, Railway) that is the only process, so a frame can be
 * delivered straight to the local sockets. On Vercel every request, including
 * the one that calls notify(), can land on a different function instance than
 * the one holding the recipient's socket, so frames go through a relay:
 *
 *   notify() on any instance
 *     → one `SELECT pg_notify(...)` on the Neon database
 *     → every instance that currently holds sockets LISTENs on the channel
 *     → each delivers the frames to its own sockets for that topic
 *
 * An instance LISTENs once it accepts its first socket and closes that
 * connection when its last socket closes, so idle instances hold no
 * connection and the Neon compute can still scale to zero. LISTEN needs a
 * session that stays put, so it uses the direct (unpooled) endpoint,
 * DATABASE_URL_UNPOOLED. NOTIFY works through the pooler.
 *
 * Only the server's database role can reach the database, so only the server
 * can send on or listen to the channel.
 *
 * Mode: WS_RELAY=postgres | local. Defaults to `postgres` on Vercel (VERCEL is
 * set there) and `local` everywhere else.
 */

import type { ServerWebSocket } from "bun";
import { connect, sql, type Sql } from "@/lib/db";
import type { AuthUser } from "@/lib/auth";

/** Per-socket state attached at upgrade time. */
export interface SocketData {
  user: AuthUser;
  isAdmin: boolean;
  /** Topics this socket receives: `user-<id>`, plus `admin-notifications` for admins. */
  topics: string[];
}

export type NotificationSocket = ServerWebSocket<SocketData>;

/** One message for one topic. `message` is serialized to JSON on delivery. */
export interface Frame {
  topic: string;
  message: object;
  /** Close the sockets after sending this, because the account was closed. */
  close?: boolean;
}

type RelayMode = "postgres" | "local";

const RELAY_CHANNEL = "domicoop_ws_relay";
/** NOTIFY payloads must be under 8000 bytes; leave headroom. */
const MAX_PAYLOAD_BYTES = 7_500;
/** How long a new socket waits for LISTEN before connecting anyway. */
const SUBSCRIBE_TIMEOUT_MS = 5_000;

function resolveRelayMode(): RelayMode {
  const configured = process.env.WS_RELAY?.toLowerCase();
  if (configured === "postgres" || configured === "local") return configured;
  if (configured) console.warn(`[SocketHub] Unknown WS_RELAY="${configured}"; using default`);
  return process.env.VERCEL ? "postgres" : "local";
}

export const relayMode: RelayMode = resolveRelayMode();

const socketsByTopic = new Map<string, Set<NotificationSocket>>();
let openSockets = 0;
/** Upgrades between ensureRelay() and open()/abandonUpgrade(); they keep the relay alive too. */
let pendingUpgrades = 0;

interface Relay {
  connection: Sql;
  ready: Promise<{ unlisten(): Promise<void> } | null>;
}
let relay: Relay | null = null;

// ---------------------------------------------------------------------------
// Local registry
// ---------------------------------------------------------------------------

export function addSocket(ws: NotificationSocket): void {
  for (const topic of ws.data.topics) {
    let set = socketsByTopic.get(topic);
    if (!set) socketsByTopic.set(topic, (set = new Set()));
    set.add(ws);
  }
  openSockets++;
  pendingUpgrades = Math.max(0, pendingUpgrades - 1);
}

export function removeSocket(ws: NotificationSocket): void {
  for (const topic of ws.data?.topics ?? []) {
    const set = socketsByTopic.get(topic);
    if (!set) continue;
    set.delete(ws);
    if (!set.size) socketsByTopic.delete(topic);
  }
  openSockets = Math.max(0, openSockets - 1);
  releaseRelayIfIdle();
}

function deliverLocal(frames: Frame[]): void {
  for (const { topic, message, close } of frames) {
    const sockets = socketsByTopic.get(topic);
    if (!sockets?.size) continue;
    const payload = JSON.stringify(message);
    for (const ws of sockets) {
      try {
        ws.send(payload);
        if (close) ws.close(4403, "account_closed");
      } catch (error) {
        console.error(`[SocketHub] Send to ${topic} failed:`, error);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

/** Pack frames into JSON arrays that each fit in one NOTIFY payload. */
function packFrames(frames: Frame[]): string[] {
  const payloads: string[] = [];
  let batch: string[] = [];
  let size = 2; // "[]"
  for (const frame of frames) {
    const json = JSON.stringify(frame);
    const bytes = Buffer.byteLength(json);
    if (bytes + 2 > MAX_PAYLOAD_BYTES) {
      console.error(
        `[SocketHub] Frame for ${frame.topic} is ${bytes} bytes; too big to relay`,
      );
      continue;
    }
    if (batch.length && size + bytes + 1 > MAX_PAYLOAD_BYTES) {
      payloads.push(`[${batch.join(",")}]`);
      batch = [];
      size = 2;
    }
    batch.push(json);
    size += bytes + 1;
  }
  if (batch.length) payloads.push(`[${batch.join(",")}]`);
  return payloads;
}

/**
 * Deliver frames to every socket subscribed to their topics, on whichever
 * instance holds them. Never throws: real-time delivery is best effort, and
 * the inbox row written by notify() is the durable copy.
 */
export async function publish(frames: Frame[]): Promise<void> {
  if (!frames.length) return;

  if (relayMode === "local") {
    deliverLocal(frames);
    return;
  }

  const payloads = packFrames(frames);
  if (!payloads.length) return;
  try {
    // One round trip however many recipients: one NOTIFY per payload
    await sql`
      SELECT pg_notify(${RELAY_CHANNEL}, payload)
        FROM unnest(${payloads}::text[]) AS payload
    `;
  } catch (error) {
    console.error("[SocketHub] Relay NOTIFY failed:", (error as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Relay subscription (postgres mode only)
// ---------------------------------------------------------------------------

function onRelayPayload(payload: string): void {
  try {
    const frames = JSON.parse(payload) as Frame[];
    if (Array.isArray(frames)) deliverLocal(frames);
  } catch (error) {
    console.error("[SocketHub] Bad relay payload:", (error as Error).message);
  }
}

function startRelay(): Relay {
  const url = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL!;
  // One dedicated session. postgres.js re-LISTENs by itself if it reconnects.
  const connection = connect(url, { max: 1, idle_timeout: 0 });
  const ready = connection
    .listen(RELAY_CHANNEL, onRelayPayload)
    .then((sub) => sub)
    .catch((error) => {
      console.error("[SocketHub] LISTEN failed:", (error as Error).message);
      return null;
    });
  return { connection, ready };
}

/**
 * Make sure this instance is listening before it accepts a socket, so frames
 * published right after the client connects aren't missed. Resolves after
 * SUBSCRIBE_TIMEOUT_MS at the latest. A socket that connects while the relay
 * is down still works, and its client still has the REST inbox to catch up from.
 */
export async function ensureRelay(): Promise<void> {
  // Counted in both modes so addSocket()/abandonUpgrade() stay symmetric.
  pendingUpgrades++;
  if (relayMode === "local") return;

  if (!relay) relay = startRelay();
  const current = relay;

  const listening = await Promise.race([
    current.ready,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), SUBSCRIBE_TIMEOUT_MS)),
  ]);
  if (!listening) {
    console.error("[SocketHub] Relay not listening; accepting socket anyway");
    // Start over on the next socket rather than reusing a failed connection
    if (relay === current && !(await Promise.race([current.ready, Promise.resolve(null)]))) {
      relay = null;
      void current.connection.end({ timeout: 1 }).catch(() => {});
    }
  }
}

/** Call when an upgrade that went through ensureRelay() did not produce a socket. */
export function abandonUpgrade(): void {
  pendingUpgrades = Math.max(0, pendingUpgrades - 1);
  releaseRelayIfIdle();
}

/** Stop listening once no sockets remain, so an idle instance holds no connection. */
function releaseRelayIfIdle(): void {
  if (relayMode === "local" || openSockets > 0 || pendingUpgrades > 0 || !relay) return;
  const { connection, ready } = relay;
  relay = null;
  void ready
    .then((sub) => sub?.unlisten())
    .catch(() => {})
    .finally(() => connection.end({ timeout: 1 }).catch(() => {}));
}
