// The quality inspector's whole way on real Postgres (made-up data): find the order, open a
// service case on it, make a service order and confirm it. The account has its own access list
// with service cases and service orders, and no sales orders.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const OWN = ["create", "read", "update", "delete"].flatMap((a) =>
  ["service-cases", "service-orders", "product-pricing", "qc-inspections", "products"].map((r) => `${r}:${a}`));

const person = (id, list) => {
  run(`INSERT INTO users (id, email, role, is_active, display_name, org_id, password_hash, created_at) VALUES ('${id}', '${id}@example.test', 'QA', 1, 'ZZ ${id}', 'hookka', 'x', '2026-01-01')`);
  run(`INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('tok-${id}', '${id}', '2099-01-01T00:00:00.000Z')`);
  run("CREATE TABLE IF NOT EXISTS user_permissions (user_id TEXT PRIMARY KEY, permissions TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT)");
  run("INSERT INTO user_permissions (user_id, permissions, updated_at) VALUES (?, ?, '2026-01-01')", id, JSON.stringify(list));
  return (method, path, body) => call(method, path, body, { authorization: `Bearer tok-${id}` });
};
const qa = person("qa1", OWN);
const qaConfirms = person("qa2", [...OWN, "service-orders:confirm"]);
const stranger = person("qa3", ["qc-inspections:read"]);

run("INSERT INTO customers (id, code, name) VALUES ('c1', 'C-1', 'ZZ Shop')");
run("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom) VALUES ('m1', 'F-1', 'ZZ fabric', 'B.M-FABR', 'MTR')");
run("INSERT INTO products (id, code, name, category) VALUES ('p1', 'BED-1', 'ZZ Bed', 'BEDFRAME')");
const step = (deptCode) => ({ deptCode, category: "", minutes: 0 });
const bom = [{ id: "w1", wipCode: "ZZ-HB", codeSegments: [], wipType: "HEADBOARD", quantity: 1, processes: [step("FOAM")], materials: [], children: [] }];
run("INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'FOAM', 'Foam', 'FOAM', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1)");
run("INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES ('b1', 'BED-1', 'BED-1', ?, ?, 'ACTIVE', '2025-01-01')", JSON.stringify([step("PACKING")]), JSON.stringify(bom));
run("INSERT INTO sales_orders (id, company_so_id, customer_id, customer_name, status, total_sen, subtotal_sen, reference, org_id, is_service_order, created_at, updated_at) VALUES ('so-1', 'SO-9901-001', 'c1', 'ZZ Shop', 'DELIVERED', 77700, 77700, 'REF-1', 'hookka', FALSE, '2026-01-01', '2026-01-01')");
run("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, quantity, unit_price_sen, base_price_sen, line_total_sen, size_label, fabric_code) VALUES ('l1', 'so-1', 1, 'p1', 'BED-1', 'ZZ Bed', 'BEDFRAME', 2, 38850, 38850, 77700, '6FT', 'F-1')");

const noMoney = (body) => assert.doesNotMatch(JSON.stringify(body), /sen"|price|amount|77700|38850/i);

test("the order is found by its number, without a price, also when the question asks for more", async () => {
  for (const extra of ["", "&include=progress", "&minSen=1", "&sort=amount:asc", "&includeArchive=true", "&limit=500"]) {
    const res = await qa("GET", `/api/sales-orders?fields=case&search=SO-9901-001&statusIs=DELIVERED,INVOICED&page=1${extra}`);
    assert.equal(res.status, 200, `${extra} ${JSON.stringify(res.body)}`);
    assert.deepEqual(res.body.data.map((o) => [o.id, o.companySOId, o.customerName, o.status, o.reference]), [["so-1", "SO-9901-001", "ZZ Shop", "DELIVERED", "REF-1"]], extra);
    noMoney(res.body);
  }
  // Without a page the whole list is not handed out either, and a filter on the amount tells nothing.
  noMoney((await qa("GET", "/api/sales-orders?fields=case")).body);
  assert.equal((await qa("GET", "/api/sales-orders?fields=case&minSen=99999999")).body.data.length, 1);
});

test("its products can be ticked, without a price", async () => {
  const res = await qa("GET", "/api/sales-orders/so-1?fields=case");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.items.map((i) => [i.id, i.productId, i.productCode, i.quantity, i.sizeLabel, i.fabricCode]), [["l1", "p1", "BED-1", 2, "6FT", "F-1"]]);
  noMoney(res.body);
  assert.equal((await qa("GET", "/api/sales-orders/so-none?fields=case")).status, 404);
});

test("the sales order itself stays closed, and a person without service cases finds nothing", async () => {
  for (const path of ["/api/sales-orders", "/api/sales-orders?search=SO-9901-001&page=1", "/api/sales-orders/so-1", "/api/sales-orders/stats", "/api/delivery-orders?page=1"])
    assert.equal((await qa("GET", path)).status, 403, path);
  for (const path of ["/api/sales-orders?fields=case&search=SO", "/api/sales-orders/so-1?fields=case", "/api/delivery-orders?fields=case-pipeline&scope=so-1"])
    assert.equal((await stranger("GET", path)).status, 403, path);
});

test("from the case to a confirmed service order", async () => {
  const made = await qa("POST", "/api/service-cases", {
    sourceType: "SO", sourceId: "so-1", issueDescription: "ZZ scratched", affectedProducts: [{ productId: "p1", code: "BED-1", name: "ZZ Bed", qty: 1 }],
  });
  assert.equal(made.status, 201, JSON.stringify([made.body, made.errors]));
  const caseId = made.body.data.id;
  assert.equal((await qa("GET", `/api/service-cases/${caseId}`)).status, 200);
  assert.equal((await qa("GET", "/api/service-cases")).status, 200);
  assert.equal((await qa("GET", "/api/delivery-orders?fields=case-pipeline&scope=so-1")).status, 200);

  const copy = await qa("POST", "/api/sales-orders/copy-for-service-order", { sourceType: "SO", sourceId: "so-1" });
  assert.equal(copy.status, 200, JSON.stringify(copy.body));

  const order = (customerPOId) => ({
    isServiceOrder: true, serviceCaseId: caseId, customerId: "c1", customerPOId, status: "DRAFT", companySODate: "2026-12-30", hookkaExpectedDD: "2027-01-10", customerDeliveryDate: "2027-01-12",
    items: [{ productId: "p1", productCode: "BED-1", productName: "ZZ Bed", itemCategory: "BEDFRAME", sizeCode: "K", sizeLabel: "6FT", fabricCode: "F-1", quantity: 1, basePriceSen: 0, unitPriceSen: 0 }],
  });
  const sv = await qa("POST", "/api/sales-orders", order("ZZ-1"));
  assert.equal(sv.status, 201, JSON.stringify([sv.body, sv.errors]));
  const id = sv.body.data.id;
  assert.equal((await qa("GET", "/api/sales-orders?isServiceOrder=true&page=1")).body.data.some((o) => o.id === id), true);
  assert.equal((await qa("GET", `/api/sales-orders/${id}`)).status, 200);
  assert.equal((await qa("PUT", `/api/sales-orders/${id}`, { notes: "ZZ changed" })).status, 200);
  assert.equal((await qa("POST", `/api/sales-orders/${id}/confirm`, {})).status, 403, "confirming has its own tick");
  const done = await qaConfirms("POST", `/api/sales-orders/${id}/confirm`, {});
  assert.equal(done.status, 200, JSON.stringify([done.body, done.errors]));
});
