/**
 * Per-user SQLite database management with an LRU + idle-TTL pool.
 *
 * Each authenticated user gets one database file at
 * `data/<userId>.db`. We open it lazily on first request, load the
 * cr-sqlite extension, apply the schema (idempotent), and cache the
 * handle in-process.
 *
 * Pool behaviour:
 *   • Max simultaneously-open handles capped via `MAX_OPEN_DBS`.
 *     Eviction is LRU on the *last access timestamp*, which we bump
 *     on every openUserDb call.
 *   • Handles idle for more than `IDLE_TTL_MS` get closed by a
 *     background sweep. Reopening costs ~10 ms (file open + extension
 *     load + schema replay), small compared to the per-DB ~2 MB
 *     page cache and 3 FDs we free.
 *   • Closes are fire-and-forget: SQLite finalises pending
 *     prepared statements automatically when `Database.close()` runs.
 *
 * Both knobs are env-tunable so production can raise/lower without
 * recompiling. Defaults are spike-comfortable (500 handles, 5 min).
 */

import Database, { type Database as DBType } from "better-sqlite3";
import { crsqliteExtensionPath } from "./crsqliteExt.ts";
import { readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { envInt } from "./env.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = resolve(__dirname, "..", "data");
const SCHEMA_PATH = resolve(__dirname, "schema.sql");

mkdirSync(DATA_DIR, { recursive: true });
const SCHEMA_SQL = readFileSync(SCHEMA_PATH, "utf8");

const MAX_OPEN_DBS = envInt("SYNC_MAX_OPEN_DBS", 500);
const IDLE_TTL_MS = envInt("SYNC_IDLE_TTL_MS", 5 * 60 * 1000);
const SWEEP_INTERVAL_MS = envInt("SYNC_SWEEP_INTERVAL_MS", 60 * 1000);

interface Entry {
  db: DBType;
  lastUsed: number;
}

const pool = new Map<string, Entry>();

function closeEntry(userId: string, entry: Entry) {
  try {
    entry.db.close();
  } catch {
    // Already closed or in a weird state — nothing we can do.
  }
  pool.delete(userId);
}

function evictLruIfNeeded() {
  if (pool.size < MAX_OPEN_DBS) return;
  // Linear scan is fine up to a few thousand entries; if the pool
  // ever grows past that, swap for a doubly-linked-list LRU.
  let oldestKey: string | undefined;
  let oldestStamp = Number.POSITIVE_INFINITY;
  for (const [key, entry] of pool) {
    if (entry.lastUsed < oldestStamp) {
      oldestStamp = entry.lastUsed;
      oldestKey = key;
    }
  }
  if (oldestKey) {
    const entry = pool.get(oldestKey)!;
    closeEntry(oldestKey, entry);
  }
}

export function openUserDb(userId: string): DBType {
  const cached = pool.get(userId);
  const now = Date.now();
  if (cached) {
    cached.lastUsed = now;
    return cached.db;
  }

  evictLruIfNeeded();

  const path = resolve(DATA_DIR, `${userId}.cr.db`);
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.loadExtension(crsqliteExtensionPath());
  db.exec(SCHEMA_SQL);
  applyAdditiveColumnMigrations(db);

  pool.set(userId, { db, lastUsed: now });
  return db;
}

/** Additive-column migrations applied on every open. Mirrors the
 *  client list in `app/src/local-db/schema.ts`. Each entry must be
 *  idempotent — we PRAGMA-check the column first, then run the
 *  ALTER inside `crsql_begin_alter` / `crsql_commit_alter` (required
 *  by cr-sqlite on already-converted CRR tables). */
const ADDITIVE_COLUMN_MIGRATIONS: Array<{
  table: string;
  column: string;
  sql: string;
}> = [
  {
    table: "vtodos",
    column: "recurrence_cron",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_cron TEXT",
  },
  {
    table: "vtodos",
    column: "recurrence_source_id",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_source_id TEXT",
  },
  {
    table: "vtodos",
    column: "recurrence_tz",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_tz TEXT",
  },
  {
    table: "vtodos",
    column: "recurrence_occurrence",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_occurrence TEXT",
  },
  {
    table: "vtodos",
    column: "recurrence_lead_minutes",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_lead_minutes INTEGER",
  },
  {
    table: "vtodos",
    column: "recurrence_ahead",
    sql: "ALTER TABLE vtodos ADD COLUMN recurrence_ahead INTEGER",
  },
  {
    table: "checklist_items",
    column: "goal",
    sql: "ALTER TABLE checklist_items ADD COLUMN goal REAL",
  },
  {
    table: "vtodos",
    column: "uid",
    sql: "ALTER TABLE vtodos ADD COLUMN uid TEXT",
  },
  {
    table: "vtodos",
    column: "status",
    sql: "ALTER TABLE vtodos ADD COLUMN status TEXT NOT NULL DEFAULT 'NEEDS-ACTION'",
  },
  {
    table: "checklist_checks",
    column: "na",
    sql: "ALTER TABLE checklist_checks ADD COLUMN na INTEGER NOT NULL DEFAULT 0",
  },
];

function applyAdditiveColumnMigrations(db: DBType): void {
  for (const m of ADDITIVE_COLUMN_MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${m.table})`).all() as Array<{
      name: string;
    }>;
    if (cols.some((c) => c.name === m.column)) continue;
    db.exec(`SELECT crsql_begin_alter('${m.table}')`);
    db.exec(m.sql);
    db.exec(`SELECT crsql_commit_alter('${m.table}')`);
  }
}

/** Background sweep — closes handles idle longer than IDLE_TTL_MS.
 *  Idempotent if already started; safe to call multiple times. */
let sweepTimer: NodeJS.Timeout | null = null;
export function startPoolSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const cutoff = Date.now() - IDLE_TTL_MS;
    for (const [userId, entry] of pool) {
      if (entry.lastUsed < cutoff) {
        closeEntry(userId, entry);
      }
    }
  }, SWEEP_INTERVAL_MS);
  // Don't keep the process alive just for the sweep — graceful
  // shutdown should still be possible.
  sweepTimer.unref?.();
}

/** Diagnostic helper for /health-style endpoints. */
export function poolStats(): { open: number; max: number; idleMs: number } {
  return { open: pool.size, max: MAX_OPEN_DBS, idleMs: IDLE_TTL_MS };
}

/** Close (if open) and forget the user's DB handle. Used by the
 *  delete-my-data endpoint before it unlinks the file on disk —
 *  without closing first, the file would still be held open and
 *  Windows / WAL semantics would make the delete hostile to
 *  in-flight queries. Returns whether a handle was actually closed. */
export function closeUserDb(userId: string): boolean {
  const entry = pool.get(userId);
  if (!entry) return false;
  closeEntry(userId, entry);
  return true;
}

/** Returns the database's current causal version. Clients pass this
 *  back as `since` on the next pull to receive only newer changes. */
export function currentVersion(db: DBType): number {
  const row = db.prepare("SELECT crsql_db_version() AS v").get() as {
    v: number | bigint;
  };
  return Number(row.v);
}

/** Site id (the random 16-byte identifier cr-sqlite assigns this
 *  database). Clients need it to filter their own pushed changes
 *  back out of subsequent pulls. */
export function siteId(db: DBType): string {
  const row = db
    .prepare("SELECT hex(crsql_site_id()) AS s")
    .get() as { s: string };
  return row.s;
}
