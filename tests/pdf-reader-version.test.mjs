// A PDF from outside (a customer's order, a supplier's bill, a bank statement)
// is opened by pdf.js in the staff member's browser. The version matters, and a
// second copy of its worker kept by hand is how one gets left behind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const installed = JSON.parse(readFileSync(join(ROOT, "node_modules/pdfjs-dist/package.json"), "utf8")).version;

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

test("the installed PDF reader is a version without the known hole", () => {
  const [major, minor, patch] = installed.split(".").map(Number);
  const n = major * 1e6 + minor * 1e4 + patch;
  assert.ok(n >= 6 * 1e6 + 2 * 1e4 + 108, `pdfjs-dist ${installed} is older than 6.2.108`);
});

test("one place opens a PDF, and no worker copy is kept in public", () => {
  assert.equal(existsSync(join(ROOT, "public/pdf.worker.min.mjs")), false);
  const users = sources(join(ROOT, "src")).filter((p) => /import\(\s*["']pdfjs-dist/.test(readFileSync(p, "utf8")));
  // Windows checkouts hand back backslashes - normalise, or every local
  // pre-commit run fails while CI stays green.
  assert.deepEqual(users.map((p) => p.slice(ROOT.length + 1).replaceAll("\\", "/")), ["src/lib/open-pdf.ts"]);
});
