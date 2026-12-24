import assert from "node:assert/strict";
import test from "node:test";
import { shareLines, splitLines } from "../src/lib/work-order-split.ts";

test("a shared line goes on that many orders, a whole one stays on the first", () => {
  const got = shareLines([{ line: { needKey: "a", qty: 50 }, into: 2 }, { line: { needKey: "b", qty: 5 }, into: 1 }, { line: { needKey: "c", qty: 7 }, into: 3 }]);
  assert.deepEqual(got.map((g) => g.map((l) => [l.needKey, l.qty])), [[["a", 25], ["b", 5], ["c", 3]], [["a", 25], ["c", 2]], [["c", 2]]]);
});
test("never more orders than pieces, and nothing is lost when split again", () => {
  assert.equal(shareLines([{ line: { qty: 2 }, into: 5 }]).length, 2);
  const parts = shareLines([{ line: { qty: 101 }, into: 2 }]).flatMap((g) => splitLines(g, 20));
  assert.equal(parts.flat().reduce((n, l) => n + l.qty, 0), 101);
});
