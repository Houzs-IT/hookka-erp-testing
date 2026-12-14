// m-production-search.test.mjs — phone Production search matches what desktop matches
// (BUG-2026-12-14-836). The match rule and the server's customer-field join are run; the
// board route's field list and cache key are pinned by reading the source.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchesProductionSearch } from "../src/pages/m/lib/production-search.ts";
import { attachCustomerSO } from "../src/api/routes/production-orders/_helpers.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const PO = {
  id: "po1", poNo: "PO-2612-001", companySOId: "SO-2612-010", customerSO: "CSO-77",
  customerPOId: "HC-PO-440", customerReference: "REF-Sunway", productCode: "HB-1",
  productName: "Hilton Bedframe", customerName: "ACME", fabricCode: "PC151-12", sizeLabel: "Queen",
};

test("finds an order by customer PO, customer reference, fabric and size", () => {
  for (const q of ["hc-po-440", "sunway", "pc151-12", "queen"]) assert.ok(matchesProductionSearch(PO, q), q);
  assert.ok(!matchesProductionSearch(PO, "king"));
});

test("the earlier search fields still match, and missing fields are harmless", () => {
  for (const q of ["po-2612-001", "so-2612-010", "cso-77", "hb-1", "hilton", "acme", ""]) assert.ok(matchesProductionSearch(PO, q), q);
  assert.ok(!matchesProductionSearch({ id: "x" }, "queen"));
});

test("covers every field of the desktop search", () => {
  const desktop = read("src/pages/production/index.tsx").match(/haystackByPo = useMemo[\s\S]*?\[([\s\S]*?)\]\.map/)[1];
  const fields = [...desktop.matchAll(/o\.(\w+)/g)].map((m) => m[1]);
  assert.equal(fields.length, 9);
  for (const f of fields) assert.ok(matchesProductionSearch({ id: "x", [f]: "needle" }, "needle"), f);
});

test("customer PO and reference come from the sales order, else the production order", async () => {
  const db = {
    prepare: (sql) => ({
      bind() { return this; },
      all: async () => ({
        results: /FROM sales_orders/.test(sql)
          ? [{ id: "so1", customerPOId: null, customerPO: "SO-PO", reference: "SO-REF" }]
          : /FROM consignment_orders/.test(sql) ? [{ id: "co1", customerCOId: "CO-NUM" }] : [],
      }),
    }),
  };
  const row = (o) => ({ salesOrderId: "", consignmentOrderId: "", customerSO: "", customerPOId: "", customerReference: "", ...o });
  const rows = [row({ salesOrderId: "so1", customerPOId: "OLD" }), row({ consignmentOrderId: "co1" }), row({ customerPOId: "OWN", customerReference: "OWN-REF" })];
  await attachCustomerSO(db, rows);
  assert.deepEqual(rows.map((r) => [r.customerPOId, r.customerReference]), [["SO-PO", "SO-REF"], ["CO-NUM", ""], ["OWN", "OWN-REF"]]);
});

test("the board route sends the four fields under a new cache key", () => {
  const api = read("src/api/routes/production-orders.ts");
  const route = api.slice(api.indexOf('app.get("/board"'), api.indexOf('app.get("/scan-lookup"'));
  for (const f of ["customerPOId", "customerReference", "fabricCode", "sizeLabel"]) {
    assert.match(route, new RegExp(`SELECT[\\s\\S]*\\b${f}\\b[\\s\\S]*FROM production_orders`), f);
    assert.match(route, new RegExp(`${f}: r\\.${f} \\?\\? ""`), f);
  }
  assert.match(route, /attachCustomerSO\(db, rows\)/);
  assert.match(route, /\n    "v2",\n/);
});
