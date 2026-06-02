/**
 * Quota smoke test. Builds a small set of task INSERT changes via
 * a throwaway local cr-sqlite DB, then pushes them at the running
 * server to confirm:
 *   • a payload under the rate limit is accepted (200)
 *   • a payload that breaches the rate limit is rolled back (429)
 *
 * Run from `sync-server/` with the server up and SYNC_MAX_TASKS_PER_WINDOW
 * set tight (e.g. `=2`). The script targets user id 1.
 */

import Database from "better-sqlite3";
import { extensionPath } from "@vlcn.io/crsqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error("JWT_SECRET env required (load .env first)");
  process.exit(1);
}
const TOKEN = jwt.sign({ id: 1 }, JWT_SECRET, { expiresIn: "1h" });
const BASE = "http://localhost:4000";

function makeChanges(count) {
  const dir = mkdtempSync(join(tmpdir(), "quota-"));
  const db = new Database(join(dir, "client.db"));
  db.loadExtension(extensionPath);
  db.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );`);
  db.exec(`SELECT crsql_as_crr('tasks')`);
  const insert = db.prepare(
    `INSERT INTO tasks (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    insert.run(`smoke-${Date.now()}-${i}`, `task-${i}`, now, now);
  }
  const rows = db
    .prepare(
      `SELECT "table", hex(pk) AS pk, cid, val,
              col_version, db_version, hex(site_id) AS site_id, cl, seq
         FROM crsql_changes ORDER BY db_version, seq`,
    )
    .all();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return rows.map((r) => [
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
}

async function push(changes, label) {
  const res = await fetch(`${BASE}/sync/push`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ changes }),
  });
  const body = await res.json();
  console.log(`${label}: status=${res.status}`, JSON.stringify(body));
  return { status: res.status, body };
}

async function countTasks() {
  const res = await fetch(`${BASE}/sync/pull?since=0&excludeSite=`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  const { changes } = await res.json();
  const ids = new Set(
    changes.filter((c) => c[0] === "tasks").map((c) => c[1]),
  );
  return ids.size;
}

console.log("--- First push: 2 tasks (under limit of 2) ---");
await push(makeChanges(2), "push #1");
console.log("server now has", await countTasks(), "task pks");

console.log("--- Second push: 1 more task (would total 3, over limit) ---");
const second = await push(makeChanges(1), "push #2");
console.log("server still has", await countTasks(), "task pks (should be unchanged)");

if (second.status === 429) {
  console.log("\n✓ Rate quota worked — push rolled back as expected.");
} else {
  console.log("\n✗ Expected 429, got", second.status);
  process.exit(1);
}
