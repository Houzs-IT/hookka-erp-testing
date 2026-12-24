// On a department's sheet the other departments' cards are only date pills and
// padlocks, so they travel with nothing else (BUG-2026-12-25-946).
import test from "node:test";
import assert from "node:assert/strict";
import { rowToMinimalJobCard } from "../src/api/routes/production-orders/_helpers.ts";
import { buildBaseRows, buildPickerIndex } from "../src/pages/production/baserows-core.ts";

const DEPTS = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
const PILL = ["branchKey", "completedDate", "departmentCode", "dueDate", "id", "sequence", "status", "wipKey", "wipType"];
const row = (over = {}) => ({
  id: "jc", productionOrderId: "po", departmentCode: "FOAM", sequence: 3, status: "WAITING", dueDate: "2026-12-20", completedDate: null,
  wipKey: "K", wipCode: "CODE", wipType: "HEADBOARD", wipLabel: "LABEL", wipQty: 2, branchKey: "B", prerequisiteMet: 1,
  pic1Id: "w1", pic1Name: "Demo One", pic2Id: "w2", pic2Name: "Demo Two", productionTimeMinutes: 10, estMinutes: 10,
  category: "CAT 1", rackingNumber: "R1", distributedAt: "2026-12-19T00:00:00Z", distributedBy: "Demo", ...over,
});
// dept = null is the Overview, where every card travels whole.
const sent = (r, dept) =>
  JSON.parse(JSON.stringify(rowToMinimalJobCard(r, new Map([[r.id, 1]]), "2026-12-30", "BEDFRAME", null, null, null, null, null, dept)));

test("another department's card carries only what its date pill and padlock read", () => {
  assert.deepEqual(Object.keys(sent(row(), "PACKING")).sort(), PILL);
  for (const whole of [sent(row(), "FOAM"), sent(row(), null)]) {
    assert.equal(whole.pic1Name, "Demo One");
    assert.equal(whole.prerequisiteMet, true);
    assert.equal(whole.expectedDueDate, "");
  }
});

// A bedframe and a two-piece sofa set whose Fab Cut card sits on the first piece.
function orders(dept) {
  const card = (po, code, seq, over = {}) => sent(row({ id: `${po}-${code}-${over.wipKey ?? "K"}`, productionOrderId: po, departmentCode: code, sequence: seq, ...over }), dept);
  const chain = (po, wipKey, codes, over) => codes.map((c, i) => card(po, c, i + 1, { wipKey, dueDate: `2026-12-${10 + i}`, ...over }));
  const order = (id, over, jobCards) => ({ id, poNo: id, quantity: 1, itemCategory: "BEDFRAME", productCode: "BED-1", fabricCode: "F1", sizeLabel: "Q", gapInches: 2, divanHeightInches: 8, legHeightInches: 4, companySOId: id, ...over, jobCards });
  const sofa = { itemCategory: "SOFA", productCode: "5530-1NA", companySOId: "SO-2" };
  return [
    order("bed", {}, [
      card("bed", "FAB_CUT", 0, { wipKey: "bed::M::F1::FAB_CUT", status: "COMPLETED", completedDate: "2026-12-09" }),
      ...chain("bed", "HB", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM", "FIBRE", "UPHOLSTERY", "PACKING"]),
      ...chain("bed", "DV", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"], { wipType: "DIVAN", status: "COMPLETED", completedDate: "2026-12-11" }),
    ]),
    order("sofaA", sofa, [card("sofaA", "FAB_CUT", 0, { wipKey: "SO-2::5530::F1::FAB_CUT" }), ...chain("sofaA", "BASE", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "UPHOLSTERY"]), card("sofaA", "PACKING", 9, { wipKey: "FG" })]),
    order("sofaB", sofa, [...chain("sofaB", "BASE", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "UPHOLSTERY"]), card("sofaB", "PACKING", 9, { wipKey: "FG" })]),
  ];
}

test("every sheet shows the same rows as with whole cards", () => {
  for (const dept of DEPTS) {
    const rows = (list) => buildBaseRows(list, buildPickerIndex(list), "dept", dept, "2026-12-15");
    const slim = rows(orders(dept));
    assert.ok(slim.length > 0, dept);
    assert.deepEqual(slim, rows(orders(null)), dept);
  }
});

test("a Fab Cut card is sent the same way, and whole on the Fab Cut sheet", () => {
  const fc = row({ departmentCode: "FAB_CUT", wipKey: "bed::M::F1::FAB_CUT" });
  for (const dept of DEPTS.filter((d) => d !== "FAB_CUT")) assert.deepEqual(Object.keys(sent(fc, dept)).sort(), PILL, dept);
  assert.equal(sent(fc, "FAB_CUT").pic1Name, "Demo One");
});
