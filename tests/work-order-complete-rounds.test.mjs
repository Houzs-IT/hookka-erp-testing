// Reporting many pieces at once: the server answers in parts, and the phone and
// the office send the rest themselves. A retry must reuse the same request id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { completeInRounds } from "../src/lib/work-order-complete.ts";

const answer = (completed, remaining = [], refused = []) => ({ data: { completed, refused, more: remaining.length > 0, remaining } });

test("the rest is sent with a new request id until nothing is left", async () => {
  const sent = [], progress = [];
  const replies = [answer(20, [{ lineNo: 1, qty: 30 }]), answer(20, [{ lineNo: 1, qty: 10 }], [{ lineNo: 1, poNo: "A", reason: "x" }]), answer(9)];
  const out = await completeInRounds([{ lineNo: 1, qty: 50 }], "order", new Map(), async (lines, id) => { sent.push([lines[0].qty, id]); return replies.shift(); }, (n) => progress.push(n));
  assert.deepEqual(sent.map(([q]) => q), [50, 30, 10]);
  assert.equal(new Set(sent.map(([, id]) => id)).size, 3);
  assert.deepEqual(progress, [20, 40, 49]);
  assert.deepEqual([out.completed, out.refused.length, out.error, out.left], [49, 1, "", []]);
});

test("after a lost answer the same count goes again with the same request id", async () => {
  const ids = new Map(), seen = [];
  const lines = [{ lineNo: 1, qty: 5 }];
  const lost = await completeInRounds(lines, "order", ids, async (_l, id) => { seen.push(id); return { error: "offline" }; });
  assert.deepEqual([lost.error, lost.completed, lost.left], ["offline", 0, lines]);
  await completeInRounds(lines, "order", ids, async (_l, id) => { seen.push(id); return answer(5); });
  assert.equal(seen[0], seen[1]);
  await completeInRounds(lines, "order", ids, async (_l, id) => { seen.push(id); return answer(5); });
  assert.notEqual(seen[1], seen[2], "a new report of the same count is a new request");
});

test("a round that got nowhere stops instead of repeating for ever", async () => {
  let calls = 0;
  const out = await completeInRounds([{ lineNo: 1, qty: 5 }], "order", new Map(), async () => { calls++; return answer(0, [{ lineNo: 1, qty: 5 }]); });
  assert.equal(calls, 1);
  assert.match(out.error, /try again/i);
});
