/**
 * Entry point for the cr-sqlite sync server.
 *
 * Runs on PORT (default 4000). Two modes, chosen by whether
 * BETTER_AUTH_SECRET is set:
 *
 *   • verify-only (default, no BETTER_AUTH_SECRET) — the original
 *     behaviour: /sync/* authed by a bearer JWT minted elsewhere (the
 *     DoneThis app's /api/sync-token), verified here against the
 *     shared JWT_SECRET. Nothing auth-related is mounted.
 *
 *   • self-contained (BETTER_AUTH_SECRET set) — this server ALSO does
 *     auth: /api/auth/* (better-auth: sign up/in/out, sessions, OAuth)
 *     and /api/sync-token (session cookie → the same bearer JWT). A
 *     self-hoster can point the app's "Sync server" override here and
 *     get both auth and sync from one box, no app-server dependency.
 *
 * The token indirection (rather than reading the session cookie on
 * every /sync call) is deliberate: it keeps the bearer model the
 * WebSocket `?token=` channel and native (cookie-averse) clients rely
 * on. The two modes share the exact same /sync verification path
 * (auth.ts) — only the token's *issuer* differs.
 *
 * CORS is credential-aware so a front-end on another origin can carry
 * the session cookie to /api/auth and /api/sync-token. Set
 * CORS_ALLOWED_ORIGINS in production; unset reflects any origin (dev).
 */

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import jwt from "jsonwebtoken";

import { authMiddleware } from "./auth.ts";
import { poolStats, startPoolSweep } from "./db.ts";
import { envInt, envList } from "./env.ts";
import { sync } from "./sync.ts";
import { attachWebSocket, wsStats } from "./ws.ts";

const JWT_SECRET = process.env.JWT_SECRET as string; // guaranteed by auth.ts boot check

// Self-contained auth is opt-in: only when an operator configures a
// better-auth secret. Lazy-import so the better-auth instance + its
// SQLite DB are never created in verify-only mode.
const authEnabled = !!process.env.BETTER_AUTH_SECRET;
const betterAuth = authEnabled ? await import("./betterAuth.ts") : null;
if (betterAuth) {
  // Ensure the better-auth tables exist before we accept any sign-in.
  await betterAuth.runAuthMigrations();
}

startPoolSweep();

const app = new Hono();

// Credentialed CORS. An empty allowlist reflects any origin (dev
// convenience); in production set CORS_ALLOWED_ORIGINS to the
// front-end origin(s). better-auth's trusted origins are folded in so
// the two never drift.
const corsAllowlist = [
  ...new Set([
    ...envList("CORS_ALLOWED_ORIGINS"),
    ...(betterAuth?.trustedOrigins ?? []),
  ]),
];
app.use(
  "*",
  cors({
    origin: (origin) => {
      if (corsAllowlist.length === 0) return origin; // dev: reflect anything
      return corsAllowlist.includes(origin) ? origin : null;
    },
    credentials: true,
    allowHeaders: ["authorization", "content-type"],
    allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
  }),
);

app.get("/health", (ctx) =>
  ctx.json({ ok: true, auth: authEnabled, pool: poolStats(), ws: wsStats() }),
);

if (betterAuth) {
  const { auth } = betterAuth;
  const appOrigin = process.env.BETTER_AUTH_TRUSTED_ORIGINS?.split(",")[0] ?? "https://app.donethis.today";

  // Redirect better-auth error callbacks to the app instead of 404ing here.
  app.get("/api/auth/error", (ctx) => {
    const error = ctx.req.query("error") ?? "unknown";
    return ctx.redirect(`${appOrigin}/auth/login?error=${encodeURIComponent(error)}`);
  });

  // better-auth handles its own sub-routing under /api/auth/*.
  app.on(["GET", "POST"], "/api/auth/*", (ctx) => auth.handler(ctx.req.raw));

  // Session cookie → short-lived sync JWT. Mirrors the app's
  // /api/sync-token, but reads *this* server's session and signs with
  // *this* server's JWT_SECRET — the same one auth.ts verifies.
  app.get("/api/sync-token", async (ctx) => {
    const session = await auth.api.getSession({ headers: ctx.req.raw.headers });
    if (!session?.user) return ctx.json({ error: "Unauthorized" }, 401);
    const token = jwt.sign({ id: session.user.id }, JWT_SECRET, {
      expiresIn: "1h",
    });
    return ctx.json({ token });
  });

  // Native social-login bridge (Capacitor). The app opens OAuth in the
  // system browser with callbackURL = this route; better-auth completes
  // the callback, the cookie lands here (same origin), we mint a OTT
  // and deep-link it back to the native app via the custom URL scheme.
  const nativeRedirect =
    process.env.NATIVE_AUTH_REDIRECT ?? "today.donethis.app://auth-callback";
  app.get("/native-bridge", async (ctx) => {
    const headers = ctx.req.raw.headers;
    const session = await auth.api.getSession({ headers });
    if (!session?.user) {
      return ctx.redirect(`${nativeRedirect}?error=unauthenticated`);
    }
    const { token } = await auth.api.generateOneTimeToken({ headers });
    return ctx.redirect(`${nativeRedirect}?ott=${encodeURIComponent(token)}`);
  });

  // Web social-login bridge. Same idea as native-bridge but for the web
  // browser: the OAuth session cookie lands here (same origin as the
  // callback), we mint a OTT and hand it to the app via a normal HTTPS
  // redirect. The app exchanges the OTT for the session token and stores
  // it in localStorage (bypassing the cross-origin cookie problem).
  app.get("/web-bridge", async (ctx) => {
    const rawHeaders = ctx.req.raw.headers;

    // Multiple cookies with the same name can coexist when they were set
    // with different domain/path attributes across deployments. better-auth's
    // getSession reads only the first, which may be a stale deleted session.
    // Try each session_token cookie in order until one validates.
    const SESSION_COOKIE = "__Secure-better-auth.session_token";
    const allCookies = (rawHeaders.get("cookie") ?? "").split(";").map(c => c.trim());
    const sessionCookies = allCookies.filter(c => c.startsWith(`${SESSION_COOKIE}=`));
    const otherCookies = allCookies.filter(c => !c.startsWith(`${SESSION_COOKIE}=`));

    let session: Awaited<ReturnType<typeof auth.api.getSession>> | null = null;
    let validHeaders: Headers = new Headers(rawHeaders);
    for (const sc of sessionCookies) {
      const h = new Headers(rawHeaders);
      h.set("cookie", [...otherCookies, sc].join("; "));
      session = await auth.api.getSession({ headers: h });
      if (session?.user) { validHeaders = h; break; }
    }

    if (!session?.user) {
      return ctx.redirect(`${appOrigin}/auth/login?error=unauthenticated`);
    }
    const { token } = await auth.api.generateOneTimeToken({ headers: validHeaders });
    return ctx.redirect(
      `${appOrigin}/auth/ott-callback?ott=${encodeURIComponent(token)}`,
    );
  });
}

app.use("/sync/*", authMiddleware);
app.route("/sync", sync);

const port = envInt("PORT", 4000);
// `serve` returns the underlying node:http.Server; we hand it to the
// WebSocket upgrade handler so /sync/ws shares the same port as the
// REST endpoints. One open port, one cert, one CORS surface.
const server = serve({ fetch: app.fetch, port });
attachWebSocket(server as unknown as import("node:http").Server);
// eslint-disable-next-line no-console
console.log(
  `[sync-server] listening on http://localhost:${port} (auth: ${authEnabled ? "self-contained" : "verify-only"})`,
);
