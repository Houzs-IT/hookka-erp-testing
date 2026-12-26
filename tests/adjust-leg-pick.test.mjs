// A finished piece entered without picking its leg was saved as "No leg" and
// then fitted no order (BUG-2026-12-24-892).
import test from "node:test";
import assert from "node:assert/strict";
import { changePick, fgLine, firstPick, missingField, onHandOf, shelfQtyOf, spareChoices } from "../src/lib/spare-wip-options.ts";

const catalog = {
  models: [], loaded: {}, config: { totalHeights: [], divanHeights: [], specials: [], sofaSpecials: [] },
  fg: {
    products: [{ productCode: "5547-CNR", productName: "SOFA 5547 CNR", category: "SOFA", model: "5547", sizeLabel: "", asks: { fabric: true, seatSize: true, divan: false, totalHeight: false, leg: true } }],
    fabrics: ["HR805-90", "HR805-91"], sofaSizes: ["28", "30"], divanHeights: [], gaps: [], legHeights: [], sofaLegHeights: [1, 2], specials: [], sofaSpecials: [],
  },
};

test("the leg is asked, never filled in", () => {
  const p = changePick(catalog, firstPick(catalog, "SOFA", true), { size: "30", fabric: "HR805-90" });
  assert.equal(missingField(catalog, p), "leg");
  const none = changePick(catalog, p, { leg: "0" });
  assert.equal(missingField(catalog, none), null);
  assert.equal(fgLine(catalog.fg, none).legHeightInches, null);
  assert.equal(fgLine(catalog.fg, changePick(catalog, p, { leg: "1" })).legHeightInches, 1);
});

test("a cost that comes back as text still adds up (BUG-2026-12-24-986)", async () => {
  const { fgUnitCostSen } = await import("../src/lib/stock-breakdown.ts");
  const costs = [fgUnitCostSen(null, "7270.50"), fgUnitCostSen("100.25", null), fgUnitCostSen(null, null)];
  assert.equal(costs.reduce((s, c) => s + (c ?? 0), 0), 7370.75);
  assert.equal(costs[2], null);
});

test("a sofa without a seat size is picked in words and counts what is on the shelf", () => {
  const some = { ...catalog, fg: { ...catalog.fg, sofaSizes: ["28", "DEFAULT"] } };
  const p = changePick(some, firstPick(some, "SOFA", true), { size: "DEFAULT", fabric: "HR805-90", leg: "1" });
  assert.deepEqual(spareChoices(some, p).size, [{ value: "28", label: '28"' }, { value: "DEFAULT", label: "No seat size" }]);
  const row = { productCode: "5547-CNR", fabricCode: "HR805-90", gapInches: null, divanHeightInches: null, legHeightInches: 1, specialOrder: "" };
  const shelf = [{ ...row, sizeCode: "", sizeLabel: "", qty: 2 }, { ...row, sizeCode: "28", sizeLabel: '28"', qty: 5 }];
  assert.equal(shelfQtyOf(shelf, fgLine(some.fg, p)), 2);
  assert.equal(shelfQtyOf(shelf, fgLine(some.fg, changePick(some, p, { size: "28" }))), 5);
});

test("on the floor: pieces of every size, without a size and of one size are told apart", () => {
  const piece = { category: "SOFA", model: "5530", partId: "base", deptCode: "FRAMING", special: "", fabricCode: "", divanHeightInches: null, totalHeightInches: null };
  const shelf = [{ ...piece, sizeCode: "", anySize: true, qty: 1 }, { ...piece, sizeCode: "", anySize: false, qty: 2 }, { ...piece, sizeCode: "28", anySize: false, qty: 4 }];
  const at = (size) => onHandOf(shelf, { finished: false, category: "SOFA", model: "5530", part: "base", dept: "FRAMING", size, height: "", divan: "", gap: "", leg: "", fabric: "", specials: [] });
  assert.deepEqual([at("DEFAULT"), at("28"), at("30")], [2, 4, 0]);
});
