// BUG-2026-12-25-973: a clock-in that got no answer said "Punch NOT recorded",
// although the server may have saved it.
import { i18n, missingLangs } from "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const page = read("src/pages/worker/index.tsx");

test("the no-answer text exists in all four languages", () => {
  assert.deepEqual(missingLangs("home.punchUnclear"), []);
  // today's times are drawn above the message on the worker home
  assert.match(i18n.translateFor("en", "home.punchUnclear"), /Check above /);
});

test("a dropped clock request reads today again before it says anything", () => {
  assert.match(
    page,
    /catch \{\n[^\n]*\n\s*await refreshToday\(\)\.catch\(\(\) => \{\}\);\n\s*setClockErr\(t\("home\.punchUnclear"\)\);/,
  );
});

test("there is no automatic second punch", () => {
  assert.equal(page.split("/api/worker/clock").length - 1, 1);
});
