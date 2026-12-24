// work-files.test.mjs — scripts/work.mjs: an ask gets its own file and stays on
// the list of open work until it is closed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("open asks are listed from both places, closed ones are not", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-files-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "docs/work"), { recursive: true });
    copyFileSync("scripts/work.mjs", join(dir, "scripts/work.mjs"));
    writeFileSync(join(dir, "docs/work/README.md"), "# how\n");
    const recent = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
    writeFileSync(join(dir, "docs/WORK-TRACKER.md"), [
      "# tracker", "", `## 🔵 half done (owner ${recent})`, "- text", "", `## ✅ shipped (owner ${recent})`, "- text", "",
      `## ✅ shipped but one point left (owner ${recent})`, "- [x] a", "- [ ] b", "", "## 🔵 forgotten (owner 2026-01-02)", "",
    ].join("\n"));
    const run = (...a) => spawnSync(process.execPath, [join(dir, "scripts/work.mjs"), ...a], { encoding: "utf8" });

    const file = run("new", "Price list PDF: show the photo").stdout.trim();
    assert.match(file, /^docs\/work\/\d{4}-\d\d-\d\d-price-list-pdf-show-the-photo\.md$/);
    assert.equal(run("new", "Price list PDF: show the photo").status, 1, "never overwrites");
    assert.equal(run("new", "只有中文").status, 1, "a file name needs a title in English");

    const list = run().stdout.trim().split("\n");
    assert.equal(list.length, 4);
    assert.match(list[0], /🔵 Price list PDF: show the photo .*\[1 open\] {2}docs\/work\//);
    assert.match(list.join("\n"), /half done .* docs\/WORK-TRACKER\.md:3/);
    assert.match(list.join("\n"), /one point left .*\[1 open\] {2}docs\/WORK-TRACKER\.md:9/);
    assert.match(list[3], /1 older entries/);
    assert.match(run("--all").stdout, /forgotten/);

    const text = readFileSync(join(dir, file), "utf8");
    writeFileSync(join(dir, file), text.replace("🔵", "✅").replace("- [ ]", "- [x]"));
    assert.doesNotMatch(run().stdout, /show the photo/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
