/**
 * Per-user "deletion lock" — a persistent flag indicating the user
 * has opted out of sync (via DELETE /sync/me) and any subsequent
 * push from a still-online device should be refused.
 *
 * Without this, the multi-device scenario silently undoes a delete:
 *   1. Device A calls DELETE /sync/me → server file is removed.
 *   2. Device B is still connected and has the full DB locally.
 *   3. Device B's next push immediately repopulates the server.
 *
 * The lock makes (3) fail with 410 Gone instead, so the user has to
 * explicitly opt back in (POST /sync/me/unlock) before any data
 * leaves any of their devices again.
 *
 * Mechanism: a zero-byte `<userId>.locked` marker file next to the
 * user's `.db` file. Crash-safe (filesystem persistence), survives
 * restarts, no in-memory state to lose. One `existsSync` per sync
 * request — fine at any realistic scale, would cache in-memory if it
 * ever weren't.
 */

import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { DATA_DIR } from "./db.ts";

const lockPath = (userId: string) => resolve(DATA_DIR, `${userId}.locked`);

export function isLocked(userId: string): boolean {
  return existsSync(lockPath(userId));
}

export function lock(userId: string): void {
  // Empty marker file — `existsSync` is the only signal we need.
  writeFileSync(lockPath(userId), "");
}

export function unlock(userId: string): void {
  try {
    unlinkSync(lockPath(userId));
  } catch (err) {
    // Already unlocked is fine — unlock is idempotent.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}
