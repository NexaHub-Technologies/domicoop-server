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
 *     → one REST call to Supabase Realtime (private broadcast channel)
 *     → every instance that currently holds sockets is subscribed to it
 *     → each delivers the frames to its own sockets for that topic
 *
 * An instance subscribes to the relay when it accepts its first socket and
 * leaves when its last socket closes, so idle instances hold no connection.
 *
 * The relay channel is private: only the service-role key can join or send
 * on it. Migration 20261201000002 adds the policies that keep the anon and
 * authenticated roles off it.
 *
 * Mode: WS_RELAY=supabase | local. Defaults to `supabase` on Vercel (VERCEL is
 * set there) and `local` everywhere else, which is the previous behaviour.
 */

import type { ServerWebSocket } from "bun";
import type { RealtimeChannel, User } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";

/** Per-socket state attached at upgrade time. */
export interface SocketData {
  user: User;
  isAdmin: boolean;
  /** Topics this socket receives: `user-<id>`, plus `admin-notifications` for admins. */
  topics: string[];
}

export type NotificationSocket = ServerWebSocket<SocketData>;

/** One message for one topic. `message` is serialized to JSON on delivery. */
export interface Frame {
  topic: string;
  message: object;
}

type RelayMode = "supabase" | "local";

const RELAY_CHANNEL = "domicoop:ws-relay";
const RELAY_EVENT = "frames";
/** Frames per broadcast message. Keeps announcement fan-outs well under Realtime's payload limit. */
const FRAMES_PER_MESSAGE = 100;
/** How long a new socket waits for the relay subscription before connecting anyway. */
const SUBSCRIBE_TIMEOUT_MS = 5_000;
const BROADCAST_TIMEOUT_MS = 5_000;

function resolveRelayMode(): RelayMode {
  const configured = process.env.WS_RELAY?.toLowerCase();
  if (configured === "supabase" || configured === "local") return configured;
  if (configured) console.warn(`[SocketHub] Unknown WS_RELAY="${configured}"; using default`);
  return process.env.VERCEL ? "supabase" : "local";
}

export const relayMode: RelayMode = resolveRelayMode();

const socketsByTopic = new Map<string, Set<NotificationSocket>>();
let openSockets = 0;
/** Upgrades between ensureRelay() and open()/abandonUpgrade(); they keep the relay alive too. */
let pendingUpgrades = 0;

let relayChannel: RealtimeChannel | null = null;
let relayReady: Promise<boolean> | null = null;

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
  for (const { topic, message } of frames) {
    const sockets = socketsByTopic.get(topic);
    if (!sockets?.size) continue;
    const payload = JSON.stringify(message);
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch (error) {
        console.error(`[SocketHub] Send to ${topic} failed:`, error);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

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

  try {
    await broadcast(frames);
  } catch (error) {
    console.error("[SocketHub] Relay broadcast failed:", error);
  }
}

/**
 * Send frames through Supabase Realtime's REST broadcast endpoint, batched so
 * one notify() costs one HTTP call however many recipients it has. This is
 * the same request `RealtimeChannel.httpSend()` makes, with several messages
 * per call instead of one.
 */
async function broadcast(frames: Frame[]): Promise<void> {
  const url = process.env.EXPO_PUBLIC_SUPABASE_URL!;
  const key = process.env.EXPO_SUPABASE_SERVICE_ROLE_KEY!;

  const messages = [];
  for (let i = 0; i < frames.length; i += FRAMES_PER_MESSAGE) {
    messages.push({
      topic: RELAY_CHANNEL,
      event: RELAY_EVENT,
      payload: { frames: frames.slice(i, i + FRAMES_PER_MESSAGE) },
      private: true,
    });
  }

  const response = await fetch(`${url}/realtime/v1/api/broadcast`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messages }),
    signal: AbortSignal.timeout(BROADCAST_TIMEOUT_MS),
  });

  if (response.status !== 202) {
    const detail = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} ${detail}`.trim());
  }
}

// ---------------------------------------------------------------------------
// Relay subscription (supabase mode only)
// ---------------------------------------------------------------------------

/**
 * Make sure this instance is subscribed to the relay before it accepts a
 * socket, so frames published right after the client connects aren't missed.
 * Resolves after SUBSCRIBE_TIMEOUT_MS at the latest. A socket that connects
 * while the relay is down still works, and its client still has the REST
 * inbox to catch up from.
 */
export async function ensureRelay(): Promise<void> {
  // Counted in both modes so addSocket()/abandonUpgrade() stay symmetric.
  pendingUpgrades++;
  if (relayMode === "local") return;

  if (!relayReady) relayReady = subscribeRelay();

  const ready = await Promise.race([
    relayReady,
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SUBSCRIBE_TIMEOUT_MS)),
  ]);
  if (!ready) console.error("[SocketHub] Relay not subscribed; accepting socket anyway");
}

function subscribeRelay(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const channel = supabase.channel(RELAY_CHANNEL, { config: { private: true } });
    relayChannel = channel;

    channel
      .on("broadcast", { event: RELAY_EVENT }, ({ payload }) => {
        const frames = (payload as { frames?: Frame[] } | undefined)?.frames;
        if (Array.isArray(frames)) deliverLocal(frames);
      })
      .subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          resolve(true);
          return;
        }
        resolve(false);
        // We left on purpose (instance went idle); nothing to report.
        if (relayChannel !== channel) return;

        console.error(`[SocketHub] Relay channel ${status}`, err?.message ?? "");

        // CHANNEL_ERROR / TIMED_OUT: realtime-js retries the join with
        // backoff on its own. Keep the channel so sockets already open here
        // receive frames again as soon as it rejoins.
        if (status !== "CLOSED") return;

        // CLOSED without us leaving means the server ended the channel and
        // nothing will rejoin it. Start over, right away if sockets need it.
        relayChannel = null;
        relayReady = null;
        void supabase.removeChannel(channel).catch(() => {});
        if (openSockets + pendingUpgrades > 0) relayReady = subscribeRelay();
      });
  });
}

/** Call when an upgrade that went through ensureRelay() did not produce a socket. */
export function abandonUpgrade(): void {
  pendingUpgrades = Math.max(0, pendingUpgrades - 1);
  releaseRelayIfIdle();
}

/** Leave the relay once no sockets remain, so an idle instance holds no connection. */
function releaseRelayIfIdle(): void {
  if (relayMode === "local" || openSockets > 0 || pendingUpgrades > 0 || !relayChannel) return;
  const channel = relayChannel;
  relayChannel = null;
  relayReady = null;
  void supabase.removeChannel(channel).catch((error) => {
    console.error("[SocketHub] Failed to leave relay channel:", error);
  });
}
