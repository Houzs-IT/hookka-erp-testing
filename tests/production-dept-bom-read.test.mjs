// Fabric metres are shown on the Fab Cut sheet and the Overview. Only they may
// load every BOM and every sofa order. BUG-2026-12-25-954.
import test from "node:test";
import assert from "node:assert/strict";
import { fetchFilteredPOs, fetchMinimalPOBatches, fetchPaginatedPOs } from "../src/api/routes/production-orders/_helpers.ts";

const OTHERS = ["FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
const BOM = [{ wipType: "HEADBOARD", processes: [{ deptCode: "FAB_CUT" }], materials: [{ autoDetect: "FABRIC", qty: 2.5 }], children: [] }];

function openDb() {
  const ran = [];
  const rows = (sql) => {
    if (/^\s*SELECT COUNT\(\*\)/.test(sql)) return [{ n: 1, total: 1, count: 1, c: 1 }];
    if (/FROM bom_templates WHERE/.test(sql)) return [{ productCode: "BED-1", wipComponents: JSON.stringify(BOM) }];
    if (/^SELECT id, productionOrderId, .* FROM job_cards\b/.test(sql)) {
      return ["FAB_CUT", ...OTHERS].map((d, i) => ({ id: `c-${d}`, productionOrderId: "po-1", departmentCode: d, sequence: i, status: "WAITING", wipKey: "HB", wipType: "HEADBOARD", wipQty: 1 }));
    }
    if (/^SELECT \* FROM production_orders\b/.test(sql)) return [{ id: "po-1", poNo: "PO-1", status: "IN_PROGRESS", itemCategory: "BEDFRAME", productCode: "BED-1", quantity: 1 }];
    return [];
  };
  const stmt = (sql) => ({
    bind: () => stmt(sql),
    all: async () => { ran.push(sql); return { results: rows(sql) }; },
    first: async () => { ran.push(sql); return rows(sql)[0] ?? null; },
    run: async () => ({ meta: { changes: 0 } }),
  });
  return { ran, prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.all())) };
}
const lists = {
  sheet: (db, dept) => fetchFilteredPOs(db, "hookka", null, true, false, true, dept, null, null, null, true),
  history: async (db, dept) => {
    const out = [];
    for await (const part of fetchMinimalPOBatches(db, "hookka", null, true, false, true, dept)) out.push(...part);
    return out;
  },
  "one page": async (db, dept) => (await fetchPaginatedPOs(db, "hookka", null, true, 1, 50, false, true, dept)).data,
};

for (const [name, list] of Object.entries(lists)) {
  test(`${name}: the other nine departments read no BOM and no sofa group`, async () => {
    for (const dept of OTHERS) {
      const db = openDb();
      const [order] = await list(db, dept);
      assert.ok(order.jobCards.length > 0, dept);
      assert.deepEqual(db.ran.filter((s) => /bom_templates/.test(s)), [], dept);
    }
  });
  test(`${name}: Fab Cut and the Overview keep the fabric metres`, async () => {
    for (const dept of ["FAB_CUT", null]) {
      const [order] = await list(openDb(), dept);
      assert.equal(order.jobCards.find((c) => c.departmentCode === "FAB_CUT").fabricUsageMeters, 2.5, String(dept));
    }
  });
}
