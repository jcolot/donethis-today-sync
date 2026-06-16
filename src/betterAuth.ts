/**
 * Self-contained better-auth instance for the sync server.
 *
 * This is what makes the sync server a complete backend on its own:
 * it owns the user accounts (its own better-sqlite3 DB at
 * `AUTH_DATABASE_PATH`), serves the better-auth handlers at
 * `/api/auth/*`, and — paired with the `/api/sync-token` route in
 * server.ts — mints the same bearer JWT the sync routes already
 * verify. No dependency on the DoneThis app server.
 *
 * It mirrors the app's `src/lib/auth.ts` but is fully env-driven so a
 * self-hoster can stand it up without code changes:
 *   • email + password always on (the zero-config path),
 *   • Google / GitHub only when their client id/secret are present,
 *   • email verification + transactional mail only when SMTP is set
 *     (otherwise verification is skipped so sign-up works out of the box).
 *
 * The auth tables are created/updated at boot by `runAuthMigrations()`
 * (called from server.ts) via better-auth's programmatic migrator, so
 * there's no separate CLI/seed step like the app's Docker image uses.
 */

import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { bearer, oneTimeToken } from "better-auth/plugins";
import Database from "better-sqlite3";
import nodemailer from "nodemailer";

import { envBool, envList } from "./env.ts";

const baseURL = process.env.BETTER_AUTH_URL ?? "http://localhost:4000";

// Trusted browser origins (the front-end(s) allowed to sign in here).
// Defaults to the base URL; add the static app origin(s) when they
// differ from the sync server's own origin.
const trustedOrigins = (() => {
  const list = envList("BETTER_AUTH_TRUSTED_ORIGINS");
  return list.length > 0 ? list : [baseURL];
})();

// When the front-end is served from a *different* origin than this
// server (the usual self-host case), the session cookie must be
// SameSite=None; Secure to ride along on cross-origin XHR.
const crossSite = envBool("AUTH_CROSS_SITE", false);

// SMTP is optional. With it we can verify emails and send resets;
// without it we skip verification so a fresh deployment is usable
// immediately (a self-hoster's call to tighten later).
const smtpHost = process.env.SMTP_HOST;
const mailer = smtpHost
  ? nodemailer.createTransport({
      host: smtpHost,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  : null;

async function sendEmail(to: string, subject: string, html: string) {
  if (!mailer) return;
  await mailer.sendMail({
    from: process.env.SMTP_FROM ?? "DoneThis <no-reply@donethis.today>",
    to,
    subject,
    html,
  });
}

const requireEmailVerification =
  envBool("AUTH_REQUIRE_EMAIL_VERIFICATION", false) && mailer != null;

const githubEnabled =
  !!process.env.GITHUB_CLIENT_ID && !!process.env.GITHUB_CLIENT_SECRET;
const googleEnabled =
  !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_CLIENT_SECRET;

export const auth = betterAuth({
  database: new Database(process.env.AUTH_DATABASE_PATH ?? "./auth.db"),
  baseURL,
  secret: process.env.BETTER_AUTH_SECRET,
  trustedOrigins,
  ...(crossSite
    ? {
        advanced: {
          defaultCookieAttributes: { sameSite: "none", secure: true },
        },
      }
    : {}),

  // The bearer plugin lets clients that can't use cookies (the
  // Capacitor native WebView, where cross-origin cookie storage is
  // unreliable) authenticate with `Authorization: Bearer <session
  // token>`. On sign-in better-auth returns the token in a
  // `set-auth-token` response header; the native client stores it and
  // sends it back. Web clients keep using cookies and ignore this.
  //
  // oneTimeToken backs native social login: after the OAuth dance
  // completes in the system browser (cookie set there), the
  // /native-bridge route mints a short-lived one-time token and
  // deep-links it back into the app, which exchanges it for the real
  // session via /one-time-token/verify. Keeps the long-lived token out
  // of URLs/logs. See server.ts and the app's src/lib/nativeAuth.ts.
  plugins: [bearer(), oneTimeToken()],

  // Same rationale as the app: let a verified social login attach to an
  // existing email/password account on the matching address.
  account: {
    accountLinking: {
      enabled: true,
      trustedProviders: ["google", "github"],
    },
  },

  emailAndPassword: {
    enabled: true,
    requireEmailVerification,
    sendResetPassword: async ({ url, user }) => {
      await sendEmail(
        user.email,
        "Reset your password",
        `<p>Click the link below to set a new password. It expires in 1 hour.</p>
         <p><a href="${url}">${url}</a></p>`,
      );
    },
  },

  ...(requireEmailVerification
    ? {
        emailVerification: {
          sendOnSignUp: true,
          sendVerificationEmail: async ({ url, user }) => {
            await sendEmail(
              user.email,
              "Confirm your email",
              `<p>Hi ${user.name ?? user.email},</p>
               <p>Click the link below to verify your address.</p>
               <p><a href="${url}">${url}</a></p>`,
            );
          },
        },
      }
    : {}),

  socialProviders: {
    ...(githubEnabled
      ? {
          github: {
            clientId: process.env.GITHUB_CLIENT_ID as string,
            clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
          },
        }
      : {}),
    ...(googleEnabled
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID as string,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
          },
        }
      : {}),
  },
});

/** Create/upgrade the better-auth tables in our DB at boot. Idempotent —
 *  on an already-migrated DB it's a no-op. Without this the first
 *  sign-in would fail on missing tables (the app gets its schema from a
 *  baked Docker seed instead; we stand alone). */
export async function runAuthMigrations(): Promise<void> {
  const { runMigrations } = await getMigrations(auth.options);
  await runMigrations();
}

export { trustedOrigins };
