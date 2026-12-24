// Owner, 2026-12-24: an order filled from stock could not be found in the
// Packing sheet's own Search box (BUG-2026-12-24-893).
import test from "node:test";
import assert from "node:assert/strict";
import { foundByNumber, orderNumberTerm, shownOrderNo } from "../src/pages/production/sheet-search.ts";

test("only a number is asked from the server", () => {
  assert.equal(orderNumberTerm(" 2612-394 "), "2612-394");
  assert.equal(orderNumberTerm("409"), "409");
  assert.equal(orderNumberTerm("houzs"), "");
  assert.equal(orderNumberTerm("28"), "");
});

test("orders are matched on their numbers, not on the model, and not twice", () => {
  const bed = { id: "a", poNo: "SOH-2612-020-01", companySOId: "SO-2612-394", productCode: "1003(A)-(Q)" };
  const sofa = { id: "b", poNo: "SO-2601-001-01", companySOId: "SO-2601-001", productCode: "5530-1NA" };
  assert.deepEqual(foundByNumber([bed, sofa], "2612-394", new Set()).map((o) => o.id), ["a"]);
  assert.deepEqual(foundByNumber([bed, sofa], "5530", new Set()), []);
  assert.deepEqual(foundByNumber([bed], "2612-394", new Set(["a"])), []);
});

test("a bed from stock shows the customer's order number", () => {
  assert.equal(shownOrderNo({ soId: "SOH-2612-020-01", salesOrderNo: "SO-2612-394" }), "SO-2612-394");
  assert.equal(shownOrderNo({ soId: "SOH-2612-020-01", salesOrderNo: "" }), "SOH-2612-020-01");
  assert.equal(shownOrderNo({ soId: "SO-2612-394-01", salesOrderNo: "SO-2612-394" }), "SO-2612-394-01");
});
