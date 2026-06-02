/**
 * WebSocket + tracked-peers smoke test.
 *
 * Boots an in-process WS client and an in-process change generator
 * (writes against a throwaway local cr-sqlite DB so we get real
 * crsql_changes rows). Pushes those changes through HTTP as user 1.
 * Asserts:
 *   • the WS receives a "hello" message first
 *   • the WS receives a "kick" within 2 s of the push completing
 *   • crsql_tracked_peers on the server DB now has an entry for
 *     the synthetic client site_id with the expected db_version
 */

import Database from "better-sqlite3";
import { extensionPath } from "@vlcn.io/crsqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import WebSocket from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, "..", "data");

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error("JWT_SECRET env required");
  process.exit(1);
}
const TOKEN = jwt.sign({ id: 1 }, JWT_SECRET, { expiresIn: "1h" });

function makeChange(count = 1) {
  const dir = mkdtempSync(join(tmpdir(), "wssmoke-"));
  const db = new Database(join(dir, "client.db"));
  db.loadExtension(extensionPath);
  db.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );`);
  db.exec(`SELECT crsql_as_crr('tasks')`);
  const ins = db.prepare(
    `INSERT INTO tasks (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    ins.run(`wssmoke-${Date.now()}-${i}`, `wssmoke-${i}`, now, now);
  }
  const rows = db
    .prepare(
      `SELECT "table", hex(pk) AS pk, cid, val,
              col_version, db_version, hex(site_id) AS site_id, cl, seq
         FROM crsql_changes ORDER BY db_version, seq`,
    )
    .all();
  const siteId = db
    .prepare(`SELECT hex(crsql_site_id()) AS s`)
    .get().s;
  const maxV = rows.reduce((m, r) => Math.max(m, r.db_version), 0);
  db.close();
  rmSync(dir, { recursive: true, force: true });
  return {
    siteId,
    maxVersion: maxV,
    changes: rows.map((r) => [
      r.table,
      r.pk,
      r.cid,
      r.val,
      r.col_version,
      r.db_version,
      r.site_id,
      r.cl,
      r.seq,
    ]),
  };
}

async function main() {
  // 1. Open a WS connection as user 1 and wait for hello.
  const ws = new WebSocket(
    `ws://localhost:4000/sync/ws?token=${encodeURIComponent(TOKEN)}`,
  );

  const messages = [];
  const waitFor = (type, timeoutMs = 2000) =>
    new Promise((res, rej) => {
      const t = setTimeout(
        () => rej(new Error(`timed out waiting for ${type}`)),
        timeoutMs,
      );
      ws.on("message", function handler(raw) {
        const msg = JSON.parse(String(raw));
        messages.push(msg);
        if (msg.type === type) {
          clearTimeout(t);
          ws.off("message", handler);
          res(msg);
        }
      });
    });

  // Use a buffer instead of registering a fresh listener per-wait,
  // so messages that arrive between "open" and a `waitFor` aren't
  // lost.
  const buffer = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    buffer.push(msg);
    for (const w of waiters.splice(0)) w(msg);
  });
  const waitForBuffered = (predicate, timeoutMs = 2000) =>
    new Promise((res, rej) => {
      const drained = buffer.find(predicate);
      if (drained) {
        buffer.splice(buffer.indexOf(drained), 1);
        return res(drained);
      }
      const t = setTimeout(() => rej(new Error("timeout")), timeoutMs);
      const fn = (msg) => {
        if (predicate(msg)) {
          clearTimeout(t);
          buffer.splice(buffer.indexOf(msg), 1);
          res(msg);
        } else {
          waiters.push(fn);
        }
      };
      waiters.push(fn);
    });

  await new Promise((res, rej) => {
    ws.on("open", res);
    ws.on("error", rej);
  });
  console.log("• WS open");

  const hello = await waitForBuffered((m) => m.type === "hello");
  console.log("• got hello:", hello);

  // Push a change via HTTP. The kick fires synchronously from the
  // push handler; we buffer it so the timing race doesn't matter.
  const { siteId, maxVersion, changes } = makeChange(2);
  console.log(`• pushing ${changes.length} changes from site ${siteId.slice(0, 8)}…`);
  const pushRes = await fetch("http://localhost:4000/sync/push", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ changes }),
  });
  console.log("• push status:", pushRes.status, await pushRes.json());

  const kick = await waitForBuffered((m) => m.type === "kick");
  console.log("• got kick:", kick);

  void waitFor; // silence unused
  void messages;

  // 4. Verify crsql_tracked_peers got bumped.
  const db = new Database(resolve(DATA_DIR, "1.db"), { readonly: true });
  db.loadExtension(extensionPath);
  const peers = db
    .prepare(
      `SELECT hex(site_id) AS s, version FROM crsql_tracked_peers`,
    )
    .all();
  db.close();
  console.log("• tracked peers on server:", peers);

  const tracked = peers.find((p) => p.s === siteId);
  if (!tracked) throw new Error(`peer ${siteId} not tracked`);
  if (tracked.version !== maxVersion) {
    throw new Error(
      `tracked version ${tracked.version} != expected ${maxVersion}`,
    );
  }
  console.log("\n✓ All checks passed");
  ws.close();
}

main().catch((err) => {
  console.error("✗", err);
  process.exit(1);
});
