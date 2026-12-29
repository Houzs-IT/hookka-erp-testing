// Clock Out stands where Clock In stood: a second tap ended the day of workers who stayed.
import { i18n, missingLangs } from "./worker-words.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clockOutIsEarly } from "../src/lib/punch-early.ts";

const page = readFileSync(new URL("../src/pages/worker/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const KEYS = ["home.earlyOutTitle", "home.earlyOutText", "home.earlyOutStay", "home.earlyOutGo"];

test("within the first hour it is asked first, later it is not", () => {
  for (const now of ["07:46", "07:47", "08:13", "08:45"]) assert.equal(clockOutIsEarly("07:46", now), true, now);
  for (const now of ["08:46", "12:00", "18:00", "07:45"]) assert.equal(clockOutIsEarly("07:46", now), false, now);
});

test("no usable clock-in: never in the way of a clock-out", () => {
  for (const at of [null, undefined, "", "abc"]) assert.equal(clockOutIsEarly(at, "08:00"), false);
});

test("the question and both answers are in every language, with the time in it", () => {
  for (const k of KEYS) assert.deepEqual(missingLangs(k), [], k);
  for (const l of ["en", "ms", "zh", "my"]) assert.match(i18n.translateFor(l, "home.earlyOutText"), /\{time\}/, l);
});

test("the Clock Out button asks; only the Yes in the question clocks out early", () => {
  const button = page.slice(page.indexOf("{!clockedOut && ("), page.indexOf("<DeptDayCard day={data.deptDay}"));
  assert.match(button, /if \(clockOutIsEarly\(data\.attendance\?\.clockIn, [^\n]*\) setAskOut\(true\);\n\s*else void handleClock\("CLOCK_OUT"\);/);
  const box = page.slice(page.indexOf("{askOut && ("), page.indexOf("{/* Greeting */}"));
  assert.match(box, /onClick=\{\(\) => setAskOut\(false\)\}[\s\S]*home\.earlyOutStay/);
  assert.match(box, /setAskOut\(false\);\n\s*void handleClock\("CLOCK_OUT"\);[\s\S]*home\.earlyOutGo/);
  assert.equal(page.split('handleClock("CLOCK_OUT")').length - 1, 2);
});
