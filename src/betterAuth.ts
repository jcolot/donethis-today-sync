/**
 * Self-contained better-auth instance for the sync server.
 *
 * This is what makes the sync server a complete backend on its own:
 * it owns the user accounts (its own better-sqlite3 DB at
 * `AUTH_DATABASE_PATH`), serves the better-auth handlers at
 * `/api/auth/*`, and — paired with the `/api/sync-token` route in
 * server.ts — mints the same bearer JWT the sync routes already
 * verify. No dependency on the DoneThis Today app server.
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
import { LOGO_DATA_URI } from "./emailAssets.ts";

const baseURL = process.env.BETTER_AUTH_URL ?? "http://localhost:4000";

const BRAND = "DoneThis Today";
const TAGLINE = "A kind, schedule-aware todo for time-blind humans.";
const SITE_URL = "https://donethis.today";
const ACCENT = "#F0524B";
// Content-ID the logo is attached under (see sendEmail). Gmail strips
// `data:` URIs from <img src>, so the wordmark rides along as an inline
// CID attachment instead, which every major client renders without a
// remote fetch.
const LOGO_CID = "logo@donethis.today";

function renderEmail(opts: {
  heading: string;
  paragraphs: string[];
  ctaLabel: string;
  ctaUrl: string;
  footnote: string;
}): { html: string; text: string } {
  const { heading, paragraphs, ctaLabel, ctaUrl, footnote } = opts;
  const bodyParas = paragraphs
    .map(
      (p) =>
        `<p style="font-size:15px;line-height:1.55;color:#444;margin:0 0 14px;">${p}</p>`,
    )
    .join("");
  const html = `<!doctype html>
<html><body style="margin:0;background:#FFF6EE;">
  <div style="background:#FFF6EE;padding:32px 16px;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;border:1px solid #f0e6dc;">
      <tr><td style="padding:28px 32px 8px;text-align:center;">
        <img src="cid:${LOGO_CID}" width="250" height="41" alt="${BRAND}" style="display:inline-block;border:0;margin-bottom:16px;" />
      </td></tr>
      <tr><td style="padding:8px 32px 0;">
        <h1 style="font-size:20px;color:#2b2b2b;margin:0 0 14px;">${heading}</h1>
        ${bodyParas}
        <p style="text-align:center;margin:24px 0;">
          <a href="${ctaUrl}" style="background:${ACCENT};color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 26px;border-radius:8px;display:inline-block;">${ctaLabel}</a>
        </p>
        <p style="font-size:13px;color:#888;margin:0 0 6px;">Or paste this link into your browser:</p>
        <p style="font-size:13px;word-break:break-all;margin:0 0 18px;"><a href="${ctaUrl}" style="color:${ACCENT};">${ctaUrl}</a></p>
        <p style="font-size:13px;color:#999;margin:0;">${footnote}</p>
      </td></tr>
      <tr><td style="padding:18px 32px 26px;">
        <hr style="border:0;border-top:1px solid #f3ece4;margin:0 0 14px;" />
        <p style="font-size:12px;color:#aaa;margin:0;">${BRAND} — ${TAGLINE}<br/><a href="${SITE_URL}" style="color:#aaa;">donethis.today</a></p>
      </td></tr>
    </table>
  </div>
</body></html>`;
  const text = `${BRAND}

${heading}

${paragraphs.join("\n\n")}

${ctaLabel}: ${ctaUrl}

${footnote}

—
${BRAND} · ${SITE_URL}`;
  return { html, text };
}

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

async function sendEmail(
  to: string,
  subject: string,
  body: { html: string; text: string },
) {
  if (!mailer) return;
  await mailer.sendMail({
    from: process.env.SMTP_FROM ?? `${BRAND} <no-reply@donethis.today>`,
    to,
    subject,
    html: body.html,
    text: body.text,
    attachments: [
      {
        filename: "donethis-today.png",
        path: LOGO_DATA_URI,
        cid: LOGO_CID,
        contentDisposition: "inline",
      },
    ],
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
      const greeting = user.name ? `Hi ${user.name},` : "Hi,";
      await sendEmail(
        user.email,
        "Reset your DoneThis Today password",
        renderEmail({
          heading: "Reset your password",
          paragraphs: [
            greeting,
            "Click the button below to choose a new password. This link expires in 1 hour.",
          ],
          ctaLabel: "Set a new password",
          ctaUrl: url,
          footnote:
            "If you didn't request a password reset, you can safely ignore this email — your password won't change.",
        }),
      );
    },
  },

  ...(requireEmailVerification
    ? {
        emailVerification: {
          sendOnSignUp: true,
          sendVerificationEmail: async ({ url, user }) => {
            const greeting = user.name ? `Hi ${user.name},` : "Hi,";
            await sendEmail(
              user.email,
              "Confirm your DoneThis Today email",
              renderEmail({
                heading: "Confirm your email",
                paragraphs: [
                  greeting,
                  "Thanks for signing up. Confirm your email address to finish setting up your account.",
                ],
                ctaLabel: "Confirm email",
                ctaUrl: url,
                footnote:
                  "If you didn't create a DoneThis Today account, you can safely ignore this email.",
              }),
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
