import test from "node:test";
import assert from "node:assert/strict";
import { describeAllocation } from "../src/api/lib/spare-wip-store.ts";
import { offerNotesOf } from "../src/api/lib/work-order-cancel.ts";

// Extra pieces are cancelled together and their steps offered once. Each piece's
// history names only the orders that took its own steps.
test("a cancelled extra piece names only the orders that took its own steps", () => {
  const all = ["Webbed A", "Webbed AB"];
  const used = (wipCode, poNo) => ({ useId: "u", wipCode, deptCode: "WEBBING", deptName: "Webbing", qty: 1, poId: poNo, poNo, salesOrderNo: "" });
  const general = "Spare WIP could not be checked for this order.";
  const notes = describeAllocation({ used: [used("Webbed A", "PO-1"), used("Webbed AB", "PO-2")], failures: ["Spare Webbed AB could not be used on PO-3: other orders kept taking it.", general] });
  assert.deepEqual(offerNotesOf(["Webbed A"], all, notes), [notes[0], general]);
  assert.deepEqual(offerNotesOf(["Webbed AB"], all, notes), [notes[1], notes[2], general]);
  assert.deepEqual(offerNotesOf([], all, notes), [], "a piece that gave nothing back");
});
