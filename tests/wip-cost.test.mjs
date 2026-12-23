// BUG-2026-12-23-851: the WIP page added up the cost of every past completion
// of a code and divided it by today's stock, so a RM 6 divan frame read RM 1,605.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LABOUR_RATE_PER_MIN_SEN as RATE } from "../src/lib/product-costing.ts";
import { cardsOnHand, fabCutSetCost, pieceCost, stepsInPiece, stockCost } from "../src/api/lib/wip-cost.ts";
import { loadStockCoster } from "../src/api/lib/wip-cost-loader.ts";
import { deriveTopLevelWipKey } from "../src/api/lib/bom-wip-breakdown.ts";

const step = (wipKey, branchKey, deptCode, sequence, estMinutes, pieces = 1) =>
  ({ wipKey, branchKey, deptCode, sequence, estMinutes, pieces });
const line = (wipKey, deptCode, amountSen, name = "M") => ({ wipKey, deptCode, name, amountSen });

const DIVAN = [
  step("DV", "fabric", "FAB_CUT", 0, 5, 2),
  step("DV", "fabric", "FAB_SEW", 1, 10, 2),
  step("DV", "frame", "WOOD_CUT", 2, 12, 2),
  step("DV", "frame", "FRAMING", 3, 20, 2),
  step("DV", "frame", "WEBBING", 4, 10, 2),
  step("DV", "", "UPHOLSTERY", 5, 30, 2),
];
const SOFA = [
  step("BASE", "fabric", "FAB_CUT", 0, 8),
  step("BASE", "fabric", "FAB_SEW", 1, 40),
  step("BASE", "foam", "WOOD_CUT", 2, 1),
  step("BASE", "foam", "FRAMING", 3, 2),
  step("BASE", "foam", "WEBBING", 4, 4),
  step("BASE", "foam", "FOAM_CUTTING", 5, 100),
  step("BASE", "foam", "FOAM", 6, 1000),
  step("BASE", "", "UPHOLSTERY", 7, 10000),
];
const minutes = (steps, key, dept) => stepsInPiece(steps, key, dept).reduce((n, s) => n + s.estMinutes, 0);

test("the value is the cost of a piece times the stock, however many were made before", () => {
  const spec = { steps: DIVAN, lines: [line("DV", "WOOD_CUT", 1000)] };
  const history = Array.from({ length: 274 }, (_, i) => ({ completedDate: `2026-0${1 + (i % 9)}-01`, quantity: 2 }));
  const parts = cardsOnHand(history, 2).map(({ qty }) => ({ cost: pieceCost(spec, "DV", "WEBBING"), qty }));
  const c = stockCost(parts, 2);
  assert.equal(c.labourUnitCostSen, Math.round(42 * RATE)); // RM 6.58, was RM 1,605
  assert.equal(c.materialUnitCostSen, 500); // RM 10 a bed, 2 pieces
  assert.equal(c.estTotalValueSen, 2 * c.estUnitCostSen);
});

test("stock is costed on the newest cards, up to the quantity on hand", () => {
  const cards = [
    { completedDate: "2026-12-01", quantity: 2, n: "old" },
    { completedDate: "2026-12-20", quantity: 2, n: "new" },
    { completedDate: "2026-12-10", quantity: 2, n: "mid" },
  ];
  assert.deepEqual(cardsOnHand(cards, 3).map((x) => [x.card.n, x.qty]), [["new", 2], ["mid", 1]]);
});

test("a piece holds the steps of its own branch, joined where the BOM joins them", () => {
  assert.equal(minutes(SOFA, "BASE", "WEBBING"), 7);
  assert.equal(minutes(SOFA, "BASE", "FOAM_CUTTING"), 100);
  assert.equal(minutes(SOFA, "BASE", "FOAM"), 1107);
  assert.equal(minutes(SOFA, "BASE", "FAB_SEW"), 48, "Fab Cut has no card of its own but its minutes count");
  assert.equal(minutes(SOFA, "BASE", "UPHOLSTERY"), 11155);
  assert.equal(stepsInPiece(SOFA, "OTHER", "FOAM"), null);
});

test("only the materials of the departments done count", () => {
  const spec = { steps: SOFA, lines: [line("BASE", "WOOD_CUT", 300), line("BASE", "FAB_CUT", 5000), line("ARM", "WOOD_CUT", 70)] };
  assert.equal(pieceCost(spec, "BASE", "WEBBING").materialSen, 300);
  assert.equal(pieceCost(spec, "BASE", "FAB_SEW").materialSen, 5000);
});

test("a missing price or an empty BOM is flagged, never a real zero", () => {
  const cost = (lines) => pieceCost({ steps: SOFA, lines }, "BASE", "WEBBING");
  assert.equal(cost([]).materialStatus, "none");
  assert.equal(cost([line("BASE", "WOOD_CUT", null, "PLY")]).materialStatus, "none");
  const partial = cost([line("BASE", "WOOD_CUT", null, "PLY"), line("BASE", "FRAMING", 20)]);
  assert.deepEqual([partial.materialStatus, partial.materialSen, partial.missing], ["partial", 20, ["PLY"]]);
  assert.equal(stockCost([{ cost: cost([line("BASE", "FRAMING", 20)]), qty: 1 }, { cost: null, qty: 1 }], 2).materialStatus, "partial");
});

test("a merged Fab Cut card is worth every Fab Cut step, averaged over the orders it covers", () => {
  const bed = { steps: [...DIVAN, step("HB", "f", "FAB_CUT", 0, 20)], lines: [line("DV", "FAB_CUT", 400), line("HB", "FAB_CUT", 600)] };
  const one = fabCutSetCost([{ spec: bed, quantity: 1 }]);
  assert.equal(one.labourSen, 30 * RATE); // 2 divan pieces x 5 + 20
  assert.equal(one.materialSen, 1000);
  const sofa = (min, sen) => ({ spec: { steps: [step("B", "f", "FAB_CUT", 0, min)], lines: [line("B", "FAB_CUT", sen)] }, quantity: 1 });
  const set = fabCutSetCost([sofa(10, 100), sofa(30, 300)]);
  assert.deepEqual([set.labourSen, set.materialSen], [20 * RATE, 200]);
});

// The real loader against a fake database: one sofa template, one priced
// plywood, one plywood with no price.
const TEMPLATE = {
  id: "t1", productCode: "9001-1S", baseModel: "9001", l1Processes: "[]",
  wipComponents: JSON.stringify([{
    id: "w1", wipCode: "9001 -Base", wipType: "SOFA_BASE", quantity: 1, processes: [{ deptCode: "UPHOLSTERY", category: "CAT 1", minutes: 80 }], materials: [],
    children: [{
      id: "w2", wipCode: "9001 -Base Webbing", wipType: "SOFA_BASE", quantity: 1,
      processes: [{ deptCode: "WEBBING", category: "CAT 1", minutes: 50 }], materials: [],
      children: [{
        id: "w3", wipCode: "9001 -Base Frame", wipType: "SOFA_BASE", quantity: 1,
        processes: [{ deptCode: "WOOD_CUT", category: "CAT 1", minutes: 35 }, { deptCode: "FRAMING", category: "CAT 1", minutes: 80 }],
        materials: [{ code: "PLY", inventoryCode: "PLY", name: "Plywood", qty: 2 }], children: [],
      }],
    }],
  }]),
};
const fakeDb = (price) => {
  const rowsOf = (sql) => {
    if (/FROM bom_templates/.test(sql)) return [TEMPLATE];
    if (/FROM raw_materials/.test(sql)) return [{ id: "rm1", itemCode: "PLY", description: "Plywood", status: "ACTIVE", itemGroup: "PLYWOOD" }];
    if (/FROM supplier_material_bindings/.test(sql)) return price ? [{ id: "b1", materialCode: "PLY", unitPrice: price, currency: "MYR", isMainSupplier: 1, effectiveFrom: "2026-01-01" }] : [];
    return [];
  };
  const stmt = (sql) => ({ bind: () => stmt(sql), all: async () => ({ results: rowsOf(sql) }), first: async () => rowsOf(sql)[0] ?? null, run: async () => ({ meta: { changes: 0 } }) });
  return { prepare: stmt, batch: async () => [] };
};
const ORDER = {
  id: "po1", productId: "p1", productCode: "9001-1S", itemCategory: "SOFA", sizeCode: "28", sizeLabel: "28", fabricCode: "",
  quantity: 1, gapInches: null, divanHeightInches: null, legHeightInches: null, companySOId: "SO-1",
};

test("the loader reads the BOM and the supplier price", async () => {
  const wipKey = deriveTopLevelWipKey("9001-1S", 0, JSON.parse(TEMPLATE.wipComponents)[0]);
  const made = [{ card: { departmentCode: "WEBBING", wipKey }, po: ORDER, completedDate: "2026-12-20", quantity: 1 }];
  const priced = await (await loadStockCoster(fakeDb(1500), [ORDER]))(made, 1);
  assert.equal(priced.labourUnitCostSen, Math.round(165 * RATE));
  assert.equal(priced.materialUnitCostSen, 3000);
  assert.equal(priced.materialStatus, "complete");
  const unpriced = await (await loadStockCoster(fakeDb(0), [ORDER]))(made, 1);
  assert.deepEqual([unpriced.materialStatus, unpriced.missingMaterials], ["none", ["PLY"]]);
});

test("costs go only to roles that may see product costs", () => {
  const src = readFileSync(new URL("../src/api/routes/inventory-wip.ts", import.meta.url), "utf8");
  assert.match(src, /hasPermission\(c, "product-costing", "read"\)\) \|\| \(await hasPermission\(c, "cost-ledger", "read"\)/);
  assert.match(src, /if \(!seesCost\) return c\.json/);
});
