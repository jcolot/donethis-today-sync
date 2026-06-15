/**
 * cr-sqlite sync endpoints.
 *
 * Protocol (matches the standard @vlcn.io/sync wire format closely
 * enough to interop with the client we build in the app):
 *
 *   GET  /sync/state
 *     → { siteId: <hex>, version: <number> }
 *     Hello/handshake. Client persists `siteId` to filter its own
 *     changes back out, and `version` becomes the next `since`.
 *
 *   GET  /sync/pull?since=<number>&excludeSite=<hex>
 *     → { changes: Change[], version: <number> }
 *     Returns CRR changes whose `db_version > since`, excluding rows
 *     whose `site_id` matches `excludeSite` (the caller's own site).
 *
 *   POST /sync/push   { changes: Change[] }
 *     → { version: <number> }
 *     Applies the changes into `crsql_changes`. cr-sqlite resolves
 *     conflicts via last-write-wins on column versions.
 *
 * Change shape mirrors the columns of `crsql_changes`:
 *   [table, pk, cid, val, col_version, db_version, site_id, cl, seq]
 *
 * We use the array form for wire compactness; the client serialises
 * to JSON with site_id as a hex string and val as JSON-serialisable
 * (numbers, strings, null, Uint8Array → base64 — but for this schema
 * we don't store blobs, so JSON is enough).
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import {
  DATA_DIR,
  closeUserDb,
  openUserDb,
  currentVersion,
  siteId,
} from "./db.ts";
import { isLocked, lock, unlock } from "./locks.ts";
import { broadcastKick } from "./ws.ts";
import { envInt } from "./env.ts";

/* ──────────────────── Quotas ────────────────────
 *
 * Two server-side caps applied at the push endpoint (the only path
 * that grows user state):
 *
 *  • RATE_WINDOW_MS / MAX_TASKS_PER_WINDOW — sliding-window cap on
 *    fresh `tasks` rows. Enforced post-apply inside a transaction
 *    so the count includes whatever the current push would add; a
 *    breach throws and rolls the whole push back, leaving the user's
 *    DB exactly as it was before the request.
 *
 *  • MAX_USER_DB_BYTES — hard cap on the on-disk SQLite file size.
 *    Measured BEFORE the push (we don't try to predict growth);
 *    once the file is already over the cap, future pushes are
 *    rejected. The WAL files (.db-wal, .db-shm) are excluded from
 *    the measurement — they checkpoint into the main file
 *    eventually, and counting their transient bulk would
 *    overstate the user's actual footprint.
 *
 * Both limits are intentionally loose for a spike — they exist to
 * prove the choke-point pattern, not to be production-tuned. Bump
 * via env if you want different numbers without recompiling.
 */
const RATE_WINDOW_MS = envInt("SYNC_RATE_WINDOW_MS", 60 * 60 * 1000);
const MAX_TASKS_PER_WINDOW = envInt("SYNC_MAX_TASKS_PER_WINDOW", 200);
const MAX_USER_DB_BYTES = envInt(
  "SYNC_MAX_USER_DB_BYTES",
  100 * 1024 * 1024,
);

class QuotaError extends Error {
  constructor(
    public readonly code: "rate" | "size",
    public readonly status: 429 | 413,
    public readonly detail: Record<string, unknown>,
  ) {
    super(code);
  }
}

type Change = [
  string,        // table
  unknown,       // pk (single-PK schema → scalar; multi-PK → array)
  string,        // cid (column name)
  unknown,       // val
  number,        // col_version
  number,        // db_version
  string,        // site_id (hex)
  number,        // cl (causal length)
  number,        // seq
];

const userIdOf = (ctx: Context): string => ctx.get("userId") as string;

/** Refuse data-moving calls for users who've opted out via
 *  DELETE /sync/me. Returns null when the caller is unlocked
 *  (handler proceeds); a 410 response otherwise. */
function rejectIfLocked(ctx: Context): Response | null {
  if (!isLocked(userIdOf(ctx))) return null;
  return ctx.json(
    {
      error: "Sync is disabled for this user — server data was deleted.",
      code: "data_deleted",
    },
    410,
  );
}

export const sync = new Hono();

sync.get("/state", (ctx) => {
  const blocked = rejectIfLocked(ctx);
  if (blocked) return blocked;
  const db = openUserDb(userIdOf(ctx));
  return ctx.json({
    siteId: siteId(db),
    version: currentVersion(db),
  });
});

sync.get("/pull", (ctx) => {
  const blocked = rejectIfLocked(ctx);
  if (blocked) return blocked;
  const db = openUserDb(userIdOf(ctx));
  const excludeSite = (ctx.req.query("excludeSite") ?? "").toUpperCase();
  const sinceRaw = ctx.req.query("since") ?? "";

  // PER-SITE watermark cursor. cr-sqlite's `db_version` is a per-site
  // logical clock, and merging preserves the SOURCE site's db_version
  // (it does NOT rewrite it to a server-global value — and the server,
  // which only ever merges, never advances its own crsql_db_version()).
  // So two devices' db_versions overlap (both start at 1), and a single
  // global `since` would skip a lagging device's new low-numbered
  // changes. We therefore track a high-water db_version PER source site:
  // `since` is a JSON map { <siteHex>: <maxDbVersion> }. Unknown sites
  // default to 0 (→ full backfill for a device we've never seen). A
  // legacy numeric / empty `since` is treated as "0 for every site".
  const sinceMap: Record<string, number> = {};
  let legacyFloor = 0;
  if (sinceRaw) {
    try {
      const parsed = JSON.parse(sinceRaw) as unknown;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const n = Number(v);
          if (Number.isFinite(n)) sinceMap[k.toUpperCase()] = n;
        }
      } else {
        legacyFloor = Number(parsed) || 0;
      }
    } catch {
      legacyFloor = Number(sinceRaw) || 0;
    }
  }

  // Build a precise per-site floor with a CASE so SQLite filters at the
  // source instead of us post-filtering the whole change log. Sites not
  // in the map fall through to `legacyFloor` (0 in the map case → full
  // backfill for a newly-seen device).
  const siteHexes = Object.keys(sinceMap);
  const floorSql = siteHexes.length
    ? `CASE hex(site_id) ${siteHexes.map(() => "WHEN ? THEN ?").join(" ")} ELSE ? END`
    : `?`;
  const floorParams: Array<string | number> = siteHexes.length
    ? [...siteHexes.flatMap((h) => [h, sinceMap[h]]), legacyFloor]
    : [legacyFloor];

  const rows = db
    .prepare(
      `SELECT "table", hex(pk) AS pk, cid, val,
              col_version, db_version, hex(site_id) AS site_id, cl, seq
         FROM crsql_changes
        WHERE db_version > ${floorSql}
          AND (? = '' OR hex(site_id) != ?)
        ORDER BY db_version, seq`,
    )
    .all(...floorParams, excludeSite, excludeSite) as Array<{
    table: string;
    pk: string;
    cid: string;
    val: unknown;
    col_version: number;
    db_version: number;
    site_id: string;
    cl: number;
    seq: number;
  }>;

  const changes: Change[] = rows.map((r) => [
    r.table,
    r.pk,
    r.cid,
    r.val,
    r.col_version,
    r.db_version,
    r.site_id,
    r.cl,
    r.seq,
  ]);

  // New cursor = prior map advanced by the max db_version we ACTUALLY
  // returned per site. Deriving it from the returned rows (not a fresh
  // `max(db_version)` query) makes it race-free: a change pushed
  // concurrently with this pull can't bump the cursor past what we
  // sent, so the next pull will still pick it up.
  const version: Record<string, number> = { ...sinceMap };
  for (const r of rows) {
    if (r.db_version > (version[r.site_id] ?? 0)) {
      version[r.site_id] = r.db_version;
    }
  }

  return ctx.json({ changes, version });
});

sync.post("/push", async (ctx) => {
  const blocked = rejectIfLocked(ctx);
  if (blocked) return blocked;
  const userId = userIdOf(ctx);
  const db = openUserDb(userId);
  const body = (await ctx.req.json()) as { changes?: Change[] };
  const changes = body.changes ?? [];

  if (changes.length === 0) {
    return ctx.json({ version: currentVersion(db) });
  }

  // --- Quota 1: hard cap on the user's on-disk DB size. Checked
  // before we apply so we reject early when the file is already
  // over the limit. We deliberately don't try to predict the
  // post-push size — the cap exists to stop growth, and the
  // worst-case overshoot is one push's worth of bytes.
  const dbPath = resolve(DATA_DIR, `${userId}.cr.db`);
  let bytes = 0;
  try {
    bytes = statSync(dbPath).size;
  } catch {
    // File doesn't exist yet on first push for a new user — treated
    // as zero. openUserDb above will have created it lazily.
  }
  if (bytes > MAX_USER_DB_BYTES) {
    return ctx.json(
      {
        error: "Quota exceeded — DB size cap reached.",
        code: "size",
        bytes,
        limit: MAX_USER_DB_BYTES,
      },
      413,
    );
  }

  // Single transaction so a partial apply doesn't leave the user's
  // DB in a fractured state — if any row rejects, none land.
  const insert = db.prepare(
    `INSERT INTO crsql_changes
       ("table", pk, cid, val, col_version, db_version, site_id, cl, seq)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // --- Quota 2: post-apply rate check inside the transaction.
  // After cr-sqlite materialises the incoming changes, we count
  // tasks freshly created within the rate window. If we're over,
  // the throw rolls everything back via better-sqlite3's atomic
  // transaction semantics, so the breach itself is what we report.
  const rateWindowStart = new Date(
    Date.now() - RATE_WINDOW_MS,
  ).toISOString();
  const countRecent = db.prepare(
    `SELECT count(*) AS n FROM tasks WHERE created_at > ?`,
  );

  // Track the highest db_version we've seen per foreign site. This
  // lives in crsql_tracked_peers; pull-side filtering uses it to
  // skip changes we've already applied (cheaper than letting cr-sqlite
  // dedupe them at insert time). Without it the table stays empty
  // and we replicate the same change rows on every pull from a fresh
  // client — wasteful but not incorrect.
  const trackPeer = db.prepare(
    `INSERT INTO crsql_tracked_peers (site_id, version, tag, event)
     VALUES (?, ?, 0, 0)
     ON CONFLICT(site_id, tag, event) DO UPDATE
       SET version = max(version, excluded.version)`,
  );

  const tx = db.transaction((rows: Change[]) => {
    const peerMax = new Map<string, number>();
    for (const c of rows) {
      const pkBuf = Buffer.from(String(c[1]), "hex");
      const siteBuf = Buffer.from(String(c[6]), "hex");
      insert.run(
        c[0],
        pkBuf,
        c[2],
        c[3] as never,
        c[4],
        c[5],
        siteBuf,
        c[7],
        c[8],
      );
      // Record the max db_version we've seen per peer site so we can
      // bump crsql_tracked_peers once at the end of the tx.
      const prev = peerMax.get(c[6]) ?? 0;
      if (c[5] > prev) peerMax.set(c[6], c[5]);
    }
    for (const [siteHex, version] of peerMax) {
      trackPeer.run(Buffer.from(siteHex, "hex"), version);
    }
    const recent = countRecent.get(rateWindowStart) as { n: number };
    if (recent.n > MAX_TASKS_PER_WINDOW) {
      throw new QuotaError("rate", 429, {
        recent: recent.n,
        limit: MAX_TASKS_PER_WINDOW,
        windowMs: RATE_WINDOW_MS,
      });
    }
  });

  try {
    tx(changes);
  } catch (err) {
    if (err instanceof QuotaError) {
      return ctx.json(
        {
          error: "Quota exceeded — task creation rate limit hit.",
          code: err.code,
          ...err.detail,
        },
        err.status,
      );
    }
    throw err;
  }

  // Fan-out: any other open WS session of this user gets a kick
  // so it pulls the freshly-pushed changes immediately. The pushing
  // session itself doesn't need a kick — it already has the data
  // locally — so we don't bother filtering it out here (the client
  // doesn't open a WS until after the first sync, and even if it
  // did, a redundant `syncOnce` is idempotent).
  broadcastKick(userId);

  return ctx.json({ version: currentVersion(db) });
});

/**
 * DELETE /sync/me — remove every byte of data this server holds for
 * the caller. Used by the client's "delete from server" / "delete
 * everywhere" flows.
 *
 * Sequence:
 *   1. Close the user's DB handle if it's in the pool. Without this
 *      the file stays open and the WAL/journal siblings would be
 *      recreated by the still-live connection right after we unlink.
 *   2. Unlink the main .db file + any sibling -wal / -shm files.
 *      Each unlink is wrapped individually: ENOENT for a missing
 *      sibling is normal and shouldn't fail the whole call.
 *   3. Broadcast a "kick" so any other open WS sessions of this user
 *      attempt a sync immediately — the next thing they see is a
 *      fresh, empty DB, so their state diverges and a `pull` is the
 *      cheapest way to surface that.
 *
 * Idempotent: calling twice in a row is fine — the second call finds
 * no handle to close and no files to unlink, and returns the same
 * shape. The next `openUserDb(userId)` call recreates the file lazily
 * with an empty schema.
 */
sync.delete("/me", (ctx) => {
  const userId = userIdOf(ctx);
  // Lock first: any racing push from another device would now be
  // refused (410) instead of repopulating the data we're about to
  // remove. Lock is idempotent — re-locking a locked user is fine.
  lock(userId);
  closeUserDb(userId);
  const base = resolve(DATA_DIR, `${userId}.cr.db`);
  let removed = 0;
  for (const path of [base, `${base}-wal`, `${base}-shm`]) {
    try {
      unlinkSync(path);
      removed++;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  // Kick other open WS sessions so they re-attempt a sync and pick
  // up the 410 on their next /pull or /push — that's how device B
  // learns "sync is now off" without polling.
  broadcastKick(userId);
  return ctx.json({ ok: true, removed });
});

/**
 * POST /sync/me/unlock — opt back in to sync after a previous
 * DELETE /sync/me. This is the explicit re-enable step: the user
 * had deleted their server-side data, was protected from accidental
 * re-upload by the lock, and is now consciously choosing to upload
 * again from this device.
 *
 * Idempotent: unlocking an already-unlocked user is a 200 no-op.
 * The next /push from any of the user's devices will start
 * repopulating the server with their local data.
 */
sync.post("/me/unlock", (ctx) => {
  const userId = userIdOf(ctx);
  unlock(userId);
  return ctx.json({ ok: true });
});
