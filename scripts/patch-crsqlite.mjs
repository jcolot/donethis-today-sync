/**
 * Workaround for @vlcn.io/crsqlite (v0.16.x) using the deprecated
 * `import ... assert { type: "json" }` syntax that Node 22 removed.
 *
 * The package's `install` script (`nodejs-install-helper.js`) imports
 * its own package.json that way and throws SyntaxError before it can
 * copy the prebuilt binary into `dist/`. We rewrite the offending
 * line in-place — idempotent, safe to run repeatedly.
 *
 * Triggered automatically from our package.json's `postinstall`.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const target = resolve(
  here,
  "..",
  "node_modules",
  "@vlcn.io",
  "crsqlite",
  "nodejs-install-helper.js",
);

if (!existsSync(target)) {
  // First-time install: npm may run our postinstall before crsqlite's
  // own install finishes. Re-running `npm install` (or `npm rebuild`)
  // will retry; meanwhile bail without erroring so the parent install
  // doesn't fail.
  console.log(
    "[patch-crsqlite] target not yet present — skipping (will retry on rebuild)",
  );
  process.exit(0);
}

const src = readFileSync(target, "utf8");
const patched = src.replace(
  /assert\s*\{\s*type:\s*"json"\s*\}/g,
  'with { type: "json" }',
);

if (patched === src) {
  console.log("[patch-crsqlite] nothing to patch (already fixed)");
} else {
  writeFileSync(target, patched);
  console.log("[patch-crsqlite] patched assert → with in nodejs-install-helper.js");
}
