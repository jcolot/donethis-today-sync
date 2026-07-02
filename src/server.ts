/**
 * Entry point for the cr-sqlite sync server.
 *
 * Runs on PORT (default 4000). Two modes, chosen by whether
 * BETTER_AUTH_SECRET is set:
 *
 *   • verify-only (default, no BETTER_AUTH_SECRET) — the original
 *     behaviour: /sync/* authed by a bearer JWT minted elsewhere (the
 *     DoneThis Today app's /api/sync-token), verified here against the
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

  // Native social-login: INITIATE the OAuth dance in the system browser.
  //
  // The whole flow MUST run in the one browser context: better-auth sets a
  // `state`/PKCE cookie when the OAuth URL is generated and re-checks it at
  // the provider callback. If the app's WebView generated the URL (its own
  // cookie jar) and the system browser completed the callback (a *different*
  // jar), the cookie is missing and better-auth fails with `state_mismatch`.
  // So the app just opens THIS GET endpoint in the browser; we generate the
  // URL here, forward better-auth's Set-Cookie into the browser, and 302 to
  // the provider. callbackURL points at /native-bridge (same browser, same
  // jar), so the state cookie is present at callback time.
  app.get("/native-login", async (ctx) => {
    const provider = ctx.req.query("provider");
    if (provider !== "google" && provider !== "github") {
      return ctx.redirect(`${appOrigin}/auth/login?error=invalid_provider`);
    }
    const selfOrigin = new URL(ctx.req.url).origin;
    const res = await auth.api.signInSocial({
      body: { provider, callbackURL: `${selfOrigin}/native-bridge` },
      headers: ctx.req.raw.headers,
      asResponse: true,
    });
    const data = (await res
      .clone()
      .json()
      .catch(() => null)) as { url?: string } | null;
    if (!data?.url) {
      return ctx.redirect(`${appOrigin}/auth/login?error=oauth_init_failed`);
    }
    // Carry the state/PKCE Set-Cookie into the browser, then redirect to the
    // provider so the callback (in this same browser) can validate state.
    const headers = new Headers({ Location: data.url });
    for (const cookie of res.headers.getSetCookie?.() ?? []) {
      headers.append("set-cookie", cookie);
    }
    return new Response(null, { status: 302, headers });
  });

  // Native social-login bridge. better-auth redirects here after the
  // callback (cookie in this same browser); we mint a one-time token and
  // send it to the app's https return URL. That URL is an Android App Link
  // (so a verified install is opened directly) AND a real web page (so an
  // unverified install can tap "Return to DoneThis Today"). Either way the app
  // exchanges the OTT for the session — see the app's useNativeAuthDeepLink.
  app.get("/native-bridge", async (ctx) => {
    const headers = ctx.req.raw.headers;
    const returnUrl = `${appOrigin}/auth/native-return`;
    const session = await auth.api.getSession({ headers });
    if (!session?.user) {
      return ctx.redirect(`${returnUrl}?error=unauthenticated`);
    }
    const { token } = await auth.api.generateOneTimeToken({ headers });
    return ctx.redirect(`${returnUrl}?ott=${encodeURIComponent(token)}`);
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
