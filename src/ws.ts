/**
 * WebSocket notification channel.
 *
 * The HTTP push/pull endpoints stay the source of truth for actual
 * data transfer. WS just delivers a tiny "kick" message to other
 * sessions of the same user when one of them pushes, so they can
 * trigger an immediate pull instead of waiting for the 5-second
 * poll. Multi-device feels real-time without rebuilding the sync
 * protocol on top of a stateful socket.
 *
 * Wire format:
 *   server → client   { type: "hello",  siteId, version }
 *                     { type: "kick" }                     // new push from another session
 *                     { type: "pong" }                     // keepalive reply
 *   client → server   { type: "ping" }                     // keepalive
 *
 * Auth: JWT passed as `?token=...` query string. Browsers can't set
 * an Authorization header on `new WebSocket(url)`, so query auth is
 * the standard workaround. The token is still validated against the
 * shared JWT_SECRET — same code path as the HTTP middleware.
 */

import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import jwt from "jsonwebtoken";

import { currentVersion, openUserDb, siteId } from "./db.ts";
import { isLocked } from "./locks.ts";

const JWT_SECRET = process.env.JWT_SECRET as string; // guaranteed by auth.ts boot check

// Map<userId, Set<WebSocket>> — fan-out target for kicks.
const connections = new Map<string, Set<WebSocket>>();

function userIdFromRequest(req: IncomingMessage): string | null {
  try {
    const url = new URL(req.url ?? "", "http://localhost");
    const token = url.searchParams.get("token");
    if (!token) return null;
    const decoded = jwt.verify(token, JWT_SECRET) as { id?: number | string };
    return decoded?.id != null ? String(decoded.id) : null;
  } catch {
    return null;
  }
}

export function broadcastKick(userId: string, exclude?: WebSocket) {
  const set = connections.get(userId);
  if (!set) return;
  const msg = JSON.stringify({ type: "kick" });
  for (const ws of set) {
    if (ws === exclude) continue;
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}

export function attachWebSocket(server: import("node:http").Server) {
  // `noServer: true` lets us own the upgrade handshake so we can
  // run auth before accepting the connection (rejecting with 401
  // pre-handshake is much cheaper than letting the WS open and then
  // immediately closing it).
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "", "http://localhost");
    if (url.pathname !== "/sync/ws") {
      socket.destroy();
      return;
    }
    const userId = userIdFromRequest(req);
    if (!userId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (isLocked(userId)) {
      // Mirror the HTTP 410 surface for locked users — pre-handshake
      // rejection so the client never sees an open socket. The
      // `data_deleted` code matches what /sync/* HTTP returns, so
      // the client's lockout handler is one code path.
      socket.write(
        "HTTP/1.1 410 Gone\r\n" +
          "Content-Type: application/json\r\n\r\n" +
          JSON.stringify({ code: "data_deleted" }),
      );
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, userId);
    });
  });
}

function onConnection(ws: WebSocket, userId: string) {
  let set = connections.get(userId);
  if (!set) {
    set = new Set();
    connections.set(userId, set);
  }
  set.add(ws);

  // Greeting: server's site id + version so the client can confirm
  // it's talking to the same DB it's been syncing with.
  try {
    const db = openUserDb(userId);
    ws.send(
      JSON.stringify({
        type: "hello",
        siteId: siteId(db),
        version: currentVersion(db),
      }),
    );
  } catch (err) {
    // If we can't open the DB, fail closed — don't leave the socket
    // half-initialised.
    // eslint-disable-next-line no-console
    console.error(`[ws] failed to send hello to user ${userId}:`, err);
    ws.close(1011, "internal error");
    return;
  }

  ws.on("message", (raw) => {
    // The only message we accept is a ping keepalive. Anything else
    // is silently ignored — clients shouldn't be sending data on this
    // channel; data goes over HTTP.
    try {
      const msg = JSON.parse(String(raw));
      if (msg?.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
    } catch {
      // Malformed — drop on the floor.
    }
  });

  ws.on("close", () => {
    set!.delete(ws);
    if (set!.size === 0) connections.delete(userId);
  });

  ws.on("error", () => {
    // Same teardown as close — the close event fires regardless,
    // but be explicit so a stuck socket gets evicted from the map.
    set!.delete(ws);
    if (set!.size === 0) connections.delete(userId);
  });
}

/** Diagnostic helper for /health-style endpoints. */
export function wsStats(): { users: number; sockets: number } {
  let sockets = 0;
  for (const set of connections.values()) sockets += set.size;
  return { users: connections.size, sockets };
}
