// BUG-2026-12-23-848: pieces finished on an order that was later cancelled kept
// counting as WIP stock, so the WIP page never matched the physical count.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expectedWipByCode } from "../src/api/lib/wip-expected.ts";

const card = (po, dept, sequence, status) => ({
  id: `${po}-${dept}`, productionOrderId: po, departmentCode: dept, sequence, status,
  wipKey: "BASE", branchKey: "b", wipType: "SOFA_BASE", wipLabel: `Base ${dept}`, wipQty: 1,
});
const cards = ["live", "cancelled"].flatMap((po) => [
  card(po, "WOOD_CUT", 1, "COMPLETED"),
  card(po, "FRAMING", 2, "COMPLETED"),
  card(po, "UPHOLSTERY", 3, "WAITING"),
]);

test("cards whose order is not passed in justify no stock", () => {
  const got = expectedWipByCode([{ id: "live", quantity: 1, itemCategory: "SOFA" }], cards);
  assert.deepEqual([...got], [["Base FRAMING", 1]]);
});

test("the WIP reconcile / reset does not read cancelled orders", () => {
  const src = readFileSync(new URL("../src/api/routes/inventory-wip.ts", import.meta.url), "utf8");
  const load = src.slice(src.indexOf("async function loadWipReconcile"));
  const query = load.slice(0, load.indexOf(".all<"));
  assert.match(query, /FROM production_orders\s+WHERE COALESCE\(status, ''\) <> 'CANCELLED'/);
});
