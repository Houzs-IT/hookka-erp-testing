// ---------------------------------------------------------------------------
// generated-files-merge-clean.test.mjs — two generated files made nearly every
// pair of branches conflict (2026-12-25): the AI connector's catalog carried a
// line number per route and a block of totals, and the dark-theme css was
// committed although build, dev and the test all write it again.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const catalog = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));

test("the catalog holds nothing that moves when an unrelated line is added", () => {
  assert.deepEqual(Object.keys(catalog), ["generatedBy", "routes"]);
  assert.deepEqual(catalog.routes.filter((r) => /:\d+$/.test(r.file)).map((r) => r.path), []);
});

test("the dark-theme css is not in git, and everything that serves the app writes it first", () => {
  assert.match(readFileSync(".gitignore", "utf8"), /^src\/styles\/dark-theme\.generated\.css\r?$/m);
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const name of ["dev", "dev:worker", "build"]) assert.match(scripts[name], /^node scripts\/gen-dark-theme\.mjs && /, name);
});
