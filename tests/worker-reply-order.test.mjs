// Two calls to the same address can come back in the other order. The newer
// answer must stay on the screen. BUG-2026-12-25-950.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ask, isLastAsked, replyOrder, takeUnlessOlder } from "../src/pages/worker/reply-order.ts";

/** A screen that asks, waits for `net[n]` and shows the answer if `rule` lets it. */
function screen(rule) {
  const order = replyOrder();
  const s = { shown: null };
  s.load = async (answer) => {
    const n = ask(order);
    try {
      const value = await answer;
      if (rule(order, n)) s.shown = value;
    } catch {
      /* keep what is shown */
    }
  };
  return s;
}
const later = () => {
  let done, fail;
  const p = new Promise((res, rej) => { done = res; fail = rej; });
  return { p, done, fail };
};

for (const [name, rule] of [["same question", takeUnlessOlder], ["last question", isLastAsked]]) {
  test(`${name}: the first answer arrives last and is ignored`, async () => {
    const s = screen(rule);
    const [first, second] = [later(), later()];
    const a = s.load(first.p);
    const b = s.load(second.p);
    second.done("after the scan");
    await b;
    first.done("before the scan");
    await a;
    assert.equal(s.shown, "after the scan");
  });
}

test("same question: when the newer call fails, the older answer is still shown", async () => {
  const s = screen(takeUnlessOlder);
  const [first, second] = [later(), later()];
  const a = s.load(first.p);
  const b = s.load(second.p);
  second.fail(new Error("no network"));
  await b;
  first.done("older but good");
  await a;
  assert.equal(s.shown, "older but good");
});

test("another range: an answer for the old range is never shown", async () => {
  const s = screen(isLastAsked);
  const [today, month] = [later(), later()];
  const a = s.load(today.p);
  const b = s.load(month.p);
  month.fail(new Error("no network"));
  await b;
  today.done("figures of today");
  await a;
  assert.equal(s.shown, null);
});

test("the worker pages ask before they show", () => {
  const page = (f) => readFileSync(`src/pages/worker/${f}`, "utf8");
  assert.match(page("index.tsx"), /if \(j\.success && [^\n]*takeUnlessOlder\(todayOrder\.current, n\)\)/);
  assert.match(page("index.tsx"), /isLastAsked\(historyOrder\.current, n\)\) \{\s+if \(j\.success\) \{\s+setHist\(/);
  assert.match(page("use-today.ts"), /takeUnlessOlder\(order\.current, n\)\) \{\s+setToday\(/); // the figures on Scan
  assert.match(page("me.tsx"), /isLastAsked\(stdOrder\.current, n\)\) applyPayload\(/);
});
