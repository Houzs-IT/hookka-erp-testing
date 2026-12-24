// find-docs.test.mjs — scripts/find-docs.mjs names the lines of the docs that
// speak about something, and those lines really do.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const run = (...a) => spawnSync(process.execPath, ["scripts/find-docs.mjs", ...a], { encoding: "utf8" });

test("every place it names contains all the words", () => {
  const out = run("sales order", "--max", "5").stdout.trim().split("\n");
  const places = out.map((l) => /^(\S+\.md):(\d+)-(\d+) \(\d+ KB\) {2}(.*)$/.exec(l)).filter(Boolean);
  assert.equal(places.length, 5);
  assert.match(out.at(-1), /^\(5 of \d+ sections/);
  for (const [, file, from, to] of places) {
    assert.ok(to - from < 80, "short enough to read");
    const all = readFileSync(file, "utf8").split(/\r?\n/);
    const heading = all.slice(0, Number(from)).findLast((l) => /^#{1,4} /.test(l)) ?? "";
    const text = `${heading}\n${all.slice(from - 1, to).join("\n")}`.toLowerCase();
    assert.ok(text.includes("sales") && text.includes("order"), `${file}:${from}-${to}`);
  }
});

test("no hit and no words are said plainly", () => {
  assert.match(run("zzqqxx-not-in-any-doc").stdout, /^\(0 sections\)/);
  assert.equal(run().status, 1);
});
