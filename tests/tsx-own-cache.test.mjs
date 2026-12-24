// ---------------------------------------------------------------------------
// tsx-own-cache.test.mjs — `npm test` gives every checkout its own folder for
// tsx's compiled files (tests/_tsx-own-cache.mjs). In the shared folder of one
// Windows user a 63-file sample took 11.4 s, with an own folder 6.3 s.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

test("npm test loads TypeScript through the own folder", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.match(scripts.test, /^node --import \.\/tests\/_tsx-own-cache\.mjs --test /);
});

test("only tsx uses the folder; a test still sees the real temp folder", () => {
  const code = 'import { tmpdir } from "node:os"; const m = await import("./src/lib/theme.ts"); console.log(JSON.stringify([tmpdir(), typeof m.resolveTheme]));';
  const r = spawnSync(process.execPath, ["--import", "./tests/_tsx-own-cache.mjs", "--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [tmpdir(), "function"]);
  assert.ok(readdirSync("tmp/tsx-cache").some((d) => d.startsWith("tsx-")));
});
