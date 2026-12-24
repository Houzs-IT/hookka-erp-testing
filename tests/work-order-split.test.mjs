import { test } from "node:test";
import assert from "node:assert/strict";
import { splitLines } from "../src/lib/work-order-split.ts";

const show = (parts) => parts.map((p) => p.map((l) => `${l.needKey}${l.qty}`).join("+"));

test("300 pieces become 6 orders of 50", () => {
  assert.deepEqual(show(splitLines([{ needKey: "a", qty: 300 }], 50)), Array(6).fill("a50"));
});
test("a line runs on into the next order and no piece is lost or added", () => {
  const parts = splitLines([{ needKey: "a", qty: 30 }, { needKey: "b", qty: 45 }, { needKey: "c", qty: 1 }], 50);
  assert.deepEqual(show(parts), ["a30+b20", "b25+c1"]);
});
test("no size, or a size above the total, keeps one order", () => {
  const lines = [{ needKey: "a", qty: 3 }];
  assert.deepEqual(splitLines(lines, 0), [lines]);
  assert.deepEqual(show(splitLines(lines, 50)), ["a3"]);
});
