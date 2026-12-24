// BUG-2026-12-25-921: Vite cannot bundle import(someVariable). It fails in the
// browser, and main.tsx answers a failed import with a reload.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const UNBUNDLED_IMPORT = /\bimport\(\s*(?:\/\*[\s\S]*?\*\/\s*)*[A-Za-z_$]|@vite-ignore/;

test("the pattern tells an import Vite skips from one it bundles", () => {
  assert.match("await import(/* @vite-ignore */ pkg)", UNBUNDLED_IMPORT);
  assert.match("await import(pkg)", UNBUNDLED_IMPORT);
  assert.match('import(/* @vite-ignore */ "@sentry/react")', UNBUNDLED_IMPORT);
  assert.doesNotMatch('import("@sentry/react")', UNBUNDLED_IMPORT);
  assert.doesNotMatch('import(/* webpackChunkName */ "./page")', UNBUNDLED_IMPORT);
});

test("browser code only imports modules Vite can bundle", () => {
  const files = readdirSync("src", { recursive: true })
    .map((f) => f.replaceAll("\\", "/"))
    .filter((f) => /\.tsx?$/.test(f) && !f.startsWith("api/"));
  assert.ok(files.includes("lib/monitoring.ts"));
  const bad = files.filter((f) => UNBUNDLED_IMPORT.test(readFileSync(join("src", f), "utf8")));
  assert.deepEqual(bad, []);
});
