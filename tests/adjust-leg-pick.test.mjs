// A finished piece entered without picking its leg was saved as "No leg" and
// then fitted no order (BUG-2026-12-24-892).
import test from "node:test";
import assert from "node:assert/strict";
import { changePick, fgLine, firstPick, missingField } from "../src/lib/spare-wip-options.ts";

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

test("a cost that comes back as text still adds up (BUG-2026-12-24-894)", async () => {
  const { fgUnitCostSen } = await import("../src/lib/stock-breakdown.ts");
  const costs = [fgUnitCostSen(null, "7270.50"), fgUnitCostSen("100.25", null), fgUnitCostSen(null, null)];
  assert.equal(costs.reduce((s, c) => s + (c ?? 0), 0), 7370.75);
  assert.equal(costs[2], null);
});
