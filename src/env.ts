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

/** Boolean env var. Truthy = "true"/"1"/"yes" (case-insensitive);
 *  everything else (including unset / empty) falls back. */
export function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return fallback;
  return ["true", "1", "yes"].includes(raw.trim().toLowerCase());
}

/** Comma-separated env var → trimmed, non-empty entries (empty when
 *  unset). Used for CORS / trusted-origin allowlists. */
export function envList(name: string): string[] {
  const raw = process.env[name];
  if (raw == null || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}
