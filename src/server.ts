/**
 * Entry point for the cr-sqlite sync server.
 *
 * Runs on PORT (default 4000). Auth is bearer-token via a JWT the app
 * mints at /api/sync-token (better-auth session → JWT, signed with the
 * shared JWT_SECRET); routes mount under /sync. CORS is wide-open
 * because the spike runs against a Vite dev server on a different
 * origin; tighten for prod.
 */

import { serve } from "@hono/node-server";
import { Hono } from "hono";

import { authMiddleware } from "./auth.ts";
import { poolStats, startPoolSweep } from "./db.ts";
import { sync } from "./sync.ts";
import { attachWebSocket, wsStats } from "./ws.ts";
import { envInt } from "./env.ts";

startPoolSweep();

const app = new Hono();

app.use("*", async (ctx, next) => {
  ctx.header("access-control-allow-origin", "*");
  ctx.header("access-control-allow-headers", "authorization, content-type");
  ctx.header("access-control-allow-methods", "GET, POST, OPTIONS");
  if (ctx.req.method === "OPTIONS") return ctx.body(null, 204);
  return next();
});

app.get("/health", (ctx) =>
  ctx.json({ ok: true, pool: poolStats(), ws: wsStats() }),
);

app.use("/sync/*", authMiddleware);
app.route("/sync", sync);

const port = envInt("PORT", 4000);
// `serve` returns the underlying node:http.Server; we hand it to the
// WebSocket upgrade handler so /sync/ws shares the same port as the
// REST endpoints. One open port, one cert, one CORS surface.
const server = serve({ fetch: app.fetch, port });
attachWebSocket(server as unknown as import("node:http").Server);
// eslint-disable-next-line no-console
console.log(`[sync-server] listening on http://localhost:${port}`);
