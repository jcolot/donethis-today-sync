/**
 * Resolve the path to the vendored cr-sqlite native loadable extension.
 *
 * We vendor prebuilt extensions (built from github.com/jcolot/cr-sqlite,
 * the maintained superfly core — same source as the app's WASM) under
 * `vendor/crsqlite/<platform>-<arch>/` instead of relying on the dead
 * `@vlcn.io/crsqlite` package's download-on-install helper. This keeps
 * the server's CRR format in lockstep with the client and removes a
 * fragile network dependency at install time.
 *
 * Override with CRSQLITE_EXT_PATH if you need a custom build.
 */
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = resolve(__dirname, "..", "vendor", "crsqlite");

export function crsqliteExtensionPath(): string {
  const override = process.env.CRSQLITE_EXT_PATH;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`CRSQLITE_EXT_PATH set but not found: ${override}`);
    }
    return override;
  }

  const { platform, arch } = process;
  const key = `${platform}-${arch}`;
  const ext = platform === "darwin" ? "crsqlite.dylib" : "crsqlite.so";
  const candidate = resolve(VENDOR_DIR, key, ext);

  if (!existsSync(candidate)) {
    throw new Error(
      `No vendored cr-sqlite extension for ${key} at ${candidate}. ` +
        `Build it from github.com/jcolot/cr-sqlite and drop it there, ` +
        `or set CRSQLITE_EXT_PATH.`,
    );
  }
  return candidate;
}
