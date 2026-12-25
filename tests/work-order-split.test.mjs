import { test } from "node:test";
import assert from "node:assert/strict";
import { splitLines, spreadStock } from "../src/lib/work-order-split.ts";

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
  assert.deepEqual(splitLines([], 0), []);
  assert.deepEqual(show(splitLines(lines, 50)), ["a3"]);
});
test("BUG-886: a whole department is cut to what one order may hold", () => {
  assert.deepEqual(show(splitLines([{ needKey: "a", qty: 1596 }], 0)), ["a1000", "a596"]);
  assert.deepEqual(show(splitLines([{ needKey: "a", qty: 1596 }], 5000)), ["a1000", "a596"]);
  const many = splitLines(Array.from({ length: 1201 }, (_, i) => ({ needKey: `k${i}-`, qty: 1 })), 0);
  assert.deepEqual(many.map((p) => p.length), [500, 500, 201]);
});

test("split parts say which of them make extras", () => {
  const line = { needKey: "k", qty: 7, stockQty: 3 };
  const parts = splitLines([line], 3).reduce(spreadStock([line]), []);
  assert.deepEqual(parts.map((p) => [p[0].qty, p[0].stockQty]), [[3, 0], [3, 2], [1, 1]]);
});
