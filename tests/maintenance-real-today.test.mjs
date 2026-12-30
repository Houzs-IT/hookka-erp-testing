// The Maintenance page worked out overdue, due soon and "this month" from a
// day written into the code. No page may carry its own "today".
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const files = execFileSync("git", ["ls-files", "src/pages/*.tsx", "src/pages/**/*.tsx"], { encoding: "utf8" }).split("\n").filter(Boolean);
const FIXED_TODAY = /const (today|now) = new Date\("20\d\d-|defaultValue="20\d\d-\d\d-\d\d"|startsWith\("20\d\d-/;

test("no page has a fixed day as today", () => {
  assert.ok(files.length > 100);
  assert.deepEqual(files.filter((f) => FIXED_TODAY.test(readFileSync(f, "utf8"))), []);
  assert.match('const today = new Date("2026-04-14");', FIXED_TODAY); // the guard sees what was there
});

test("an announcement or party change that is refused or unanswered is told", () => {
  const a = readFileSync("src/pages/announcements.tsx", "utf8");
  assert.equal(a.match(/toast\.error\(res \? await responseErrorMessage\(res, "The announcement was not \w+\."\) : UNCLEAR_SAVE\)/g)?.length, 2);
  const p = readFileSync("src/pages/accounting/tabs/PartyListTab.tsx", "utf8");
  assert.equal(p.match(/if \(!j\) \{ toast\.error\(UNCLEAR_SAVE\); refreshOthers\(\); \}/g)?.length, 2);
});
