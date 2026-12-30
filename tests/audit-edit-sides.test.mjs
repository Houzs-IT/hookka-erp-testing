// Both sides of an edit are told in one shape (30 Dec 2026: the history said an order's
// service case link was emptied, and showed the new lines but never the old ones).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { editSides } from "../src/api/lib/audit-lines.ts";

const line = (qty) => ({ lineNo: 1, code: "A", quantity: qty });
const label = (l) => `Line ${l.lineNo} ${l.code}`;

test("edited lines: old and new, one field each", () => {
  assert.deepEqual(editSides({ total: 1, items: [line(1)] }, { total: 2, items: [line(3)] }, true, label, ["quantity"]), {
    before: { total: 1, "Line 1 A.quantity": 1 }, after: { total: 2, "Line 1 A.quantity": 3 },
  });
});

test("lines not edited, or the old ones not known: no line is told", () => {
  assert.deepEqual(editSides({ total: 1, items: [] }, { total: 2, items: [line(3)] }, false, label, ["quantity"]), { before: { total: 1 }, after: { total: 2 } });
  assert.equal(editSides({ items: [] }, null, false, label, []).after, null);
});

for (const [file, anchors] of [["sales-orders.ts", ['action: "update"', 'action: "confirm"']], ["purchase-orders.ts", ['action: "update"']], ["grn.ts", ['action: "update"', 'action: "arrival-update"']]]) {
  test(`${file} tells an edit in one shape`, () => {
    const src = readFileSync(`src/api/routes/${file}`, "utf8").replace(/\r\n/g, "\n");
    for (const a of anchors) assert.match(src, new RegExp(`${a},\\n\\s+\\.\\.\\.editSides\\(`), a);
  });
}
