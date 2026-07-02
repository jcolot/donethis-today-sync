# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This repo is **vendored as a git submodule** inside the DoneThis Today app (`donethis.today`) at `sync-server/`. It is the CRDT sync relay for that app's local-first cr-sqlite database.

## Commands

```bash
npm install --ignore-scripts && npm rebuild better-sqlite3   # native binding
npm run dev          # tsx watch --env-file=.env src/server.ts (port 4000)
npm run start        # tsx --env-file=.env src/server.ts
npm run typecheck    # tsc --noEmit
```

There are no tests. Runs on Node 22, ESM, via `tsx` (no build step — TypeScript is executed directly).

## What it is

A small **Hono** (`@hono/node-server`) HTTP + WebSocket service. Each authenticated user gets their own SQLite file (`data/<userId>.cr.db`) with the cr-sqlite extension loaded; clients push/pull CRR change rows and the server merges them last-write-wins. It moves CRDT changes — it does not understand tasks/checklists as domain objects.

It is **self-contained**: it does both auth and sync. It runs its own **better-auth** instance (`/api/auth/*`, accounts in its own SQLite DB) and mints the bearer JWT the `/sync` routes verify (`/api/sync-token`). The DoneThis Today app can therefore point at it for *both* (the client's Settings → Data → "Sync server" override switches auth + sync to this host together) with no shared secret or app-server dependency. The app's own `/api/sync-token` still exists for the default hosted deployment; this server's copy is the self-hosted path.

## Architecture

- **`server.ts`** — entry. Runs the better-auth migrator at boot (`runAuthMigrations()`), mounts better-auth on `/api/auth/*`, exposes `/api/sync-token` (session cookie → bearer JWT) and `/native-bridge` (native social-login OTT bridge, below), mounts `authMiddleware` on `/sync/*`, routes `/sync` → `sync.ts`, exposes `/health`, and attaches the WebSocket handler so `/sync/ws` shares the HTTP port (`PORT`, default 4000). CORS is credential-aware (`hono/cors`): set `CORS_ALLOWED_ORIGINS` in production; unset reflects any origin (dev).
- **`betterAuth.ts`** — the self-contained better-auth instance + `runAuthMigrations()`. Env-driven (mirrors the app's old `src/lib/auth.ts`): email+password always on; Google/GitHub only when their id+secret are set; SMTP-backed email verification only when SMTP is set. Plugins: `bearer()` (cookie-less native auth) and `oneTimeToken()` (native social login). Accounts live in `AUTH_DATABASE_PATH`. `runAuthMigrations()` creates/updates the auth tables at boot via better-auth's programmatic migrator — no separate migrate/seed step.
- **`/native-bridge`** — the native social-login hop. The app opens OAuth in the system browser with `callbackURL=<host>/native-bridge`; better-auth completes the callback (setting the session cookie *in that browser*) and redirects here; this route reads the session, mints a one-time token, and 302s to the app's custom scheme `NATIVE_AUTH_REDIRECT?ott=…`. The app exchanges the OTT via `/api/auth/one-time-token/verify` for the session token (its WebView never had the cookie). See the app's `src/lib/nativeAuth.ts`.
- **`db.ts`** — per-user `better-sqlite3` handle pool (LRU + idle-TTL, capped by `SYNC_MAX_OPEN_DBS`). On open: WAL, load the vendored cr-sqlite extension, run `schema.sql`, then `applyAdditiveColumnMigrations`. Also exposes `crsql_db_version()` (the pull watermark) and `crsql_site_id()`.
- **`sync.ts`** — the protocol (interops with the app's `hosted` adapter):
  - `GET /sync/state` → `{ siteId, version }` (handshake; client persists `siteId` to filter its own changes back out)
  - `GET /sync/pull?since=<v>&excludeSite=<hex>` → `{ changes, version }` (CRR rows with `db_version > since`, excluding the caller's own site)
  - `POST /sync/push { changes }` → `{ version }` (apply into `crsql_changes`; LWW on column versions)
  - `DELETE /sync/me` / `POST /sync/me/unlock` — see `locks.ts`
- **`ws.ts`** — notification-only channel. HTTP push/pull stays the source of truth; WS just sends a `kick` to a user's other sessions when one pushes, so they pull immediately instead of waiting for the ~5s poll. JWT is passed as `?token=` (browsers can't set headers on `new WebSocket`), validated the same way as HTTP. `ping`/`pong` keepalive.
- **`auth.ts`** — bearer JWT verification middleware: verifies tokens against `JWT_SECRET`; the user id is the `id` claim. Tokens are now minted by **this** server's `/api/sync-token` (from its own better-auth session) — the app's endpoint of the same name remains for the default hosted deployment. The verification path is unchanged either way.
- **`locks.ts`** — opt-out lock. `DELETE /sync/me` removes the user's DB and drops a `<userId>.locked` marker; subsequent pushes get `410 Gone` until `POST /sync/me/unlock`. Prevents a still-online second device from silently repopulating a just-deleted account.
- **`crsqliteExt.ts`** — resolves the vendored native cr-sqlite extension under `vendor/crsqlite/<platform>-<arch>/` (built from `github.com/jcolot/cr-sqlite`, the same source as the app's WASM). Override with `CRSQLITE_EXT_PATH`. Keeping this in lockstep with the client's build is what makes the CRR wire format compatible.
- **`env.ts`** — `envInt` parses through the empty-string case (docker-compose passes `""` for unset vars, which `??` doesn't catch and `Number("")` turns into `0` — silently zeroing quotas).

## Critical invariant: schema must mirror the app

`schema.sql` here **must agree column-for-column with the app's `src/local-db/schema.ts`** — sync only works if both sides have the same CRR tables. When the app adds a column:

1. Add it to the `CREATE TABLE` in `schema.sql` here (and in the app's `schema.ts`).
2. Add an idempotent `ALTER TABLE ... ADD COLUMN` entry to `ADDITIVE_COLUMN_MIGRATIONS` in **`src/db.ts` here** (and in the app's `src/local-db/schema.ts`). These run on every DB open behind `crsql_begin_alter`/`crsql_commit_alter` and land the column on existing per-user DBs. cr-sqlite replicates by column *name*, so the order across the two repos need not match.

## Env vars

See `.env.example` for the full annotated list. Core: `JWT_SECRET` (signs+verifies the sync token; only needs to equal the app's when sharing the hosted deployment), `PORT`, `CRSQLITE_EXT_PATH`. Auth: `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`, `AUTH_DATABASE_PATH`, `BETTER_AUTH_TRUSTED_ORIGINS`, `AUTH_CROSS_SITE`, `AUTH_REQUIRE_EMAIL_VERIFICATION`, `CORS_ALLOWED_ORIGINS`, optional `GITHUB_/GOOGLE_CLIENT_ID/SECRET` and `SMTP_*`. Quotas: `SYNC_MAX_OPEN_DBS`, `SYNC_IDLE_TTL_MS`, `SYNC_SWEEP_INTERVAL_MS`, `SYNC_MAX_USER_DB_BYTES`, `SYNC_MAX_TASKS_PER_WINDOW`, `SYNC_RATE_WINDOW_MS`.

## Deploy

Dockerized (`Dockerfile`, `node:22-bookworm-slim`): `npm install --ignore-scripts` + `npm rebuild better-sqlite3`, then `npx tsx src/server.ts` on port 4000. Env comes from docker-compose; `data/` is a persistent volume. In the app's `docker-compose.yml` this is the `sync-server` service (`donethis-sync`), reachable at `sync.donethis.today`.
