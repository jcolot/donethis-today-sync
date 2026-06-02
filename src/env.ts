/**
 * Env parsing helpers.
 *
 * docker-compose's `${VAR:-}` interpolation passes an *empty string*
 * for an unset variable, not "absent". That defeats the obvious
 * `Number(process.env.X ?? fallback)` pattern: `"" ?? fallback` is
 * `""` (?? only catches null/undefined), and `Number("")` is `0`.
 * That silently zeroed every SYNC_* quota — most visibly
 * MAX_USER_DB_BYTES, which made the push endpoint 413 on every
 * non-empty DB. Parse through here instead.
 */

/** Integer env var with a fallback for unset / empty / non-numeric. */
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
