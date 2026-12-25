// new-bug-number.test.mjs — scripts/new-bug.mjs never gives the same number
// twice, and the number is one check-docs-freshness.mjs counts as a bug id.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("each call starts its own file, with the heading the bug log uses", () => {
  const dir = mkdtempSync(join(tmpdir(), "new-bug-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "docs/bugs"), { recursive: true });
    copyFileSync("scripts/new-bug.mjs", join(dir, "scripts/new-bug.mjs"));
    const run = (...a) => spawnSync(process.execPath, [join(dir, "scripts/new-bug.mjs"), ...a], { encoding: "utf8" });
    const made = [1, 2, 3].map(() => run("stickers skip lines", "production", "stickers").stdout.trim());
    assert.equal(new Set(made).size, 3);
    assert.equal(readdirSync(join(dir, "docs/bugs")).length, 3);
    const first = readFileSync(join(dir, made[0]), "utf8").split("\n")[0];
    assert.match(first, /^## BUG-\d{4}-\d{2}-\d{2}-\d{6} — stickers skip lines `production` `stickers` 🟡$/);
    const idRule = readFileSync("scripts/check-docs-freshness.mjs", "utf8").match(/matchAll\(\/(\^## .*?)\/gm\)/)[1];
    assert.equal(first.match(new RegExp(idRule))[1], made[0].slice("docs/bugs/".length, -".md".length));
    assert.equal(run().status, 1, "no title, no file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
