// The driver hands every column back in camelCase. Code that read the snake_case name
// got nothing, without an error. These doors run against real Postgres (made-up data).
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const body = async (r) => (await r).body;

test("a service case waiting for approval says what for, and can be approved once", async () => {
  await call("GET", "/api/service-cases/approvals"); // adds the approval columns
  run("INSERT INTO service_cases (id, case_no, customer_name, status) VALUES ('c1', 'SC-1', 'Shop A', 'OPEN')");
  const asked = await call("POST", "/api/service-cases/c1/approval/request", { kind: "EXCHANGE", note: "leg broken" });
  assert.equal(asked.status, 200);
  assert.equal((await call("POST", "/api/service-cases/c1/approval/request", { kind: "EXCHANGE" })).status, 409);
  const [row] = (await body(await call("GET", "/api/service-cases/approvals"))).data;
  assert.deepEqual([row.caseNo, row.kind, row.note, !!row.requestedAt], ["SC-1", "EXCHANGE", "leg broken", true]);
  assert.equal((await call("POST", "/api/service-cases/c1/approval/approve", {})).status, 200);
  assert.equal((await call("POST", "/api/service-cases/c1/approval/approve", {})).status, 409);
  assert.equal((await body(await call("GET", "/api/service-cases/approvals"))).data.length, 0);
});

test("a supplier invoice keeps the time it was entered", async () => {
  run("INSERT INTO purchase_invoices (id, pi_no, supplier_id, supplier_name, status, invoice_date, amount_sen, org_id, created_at) VALUES ('p1', 'PI-1', 's1', 'Mill', 'DRAFT', '2026-12-01', 100, 'hookka', '2026-12-01T02:00:00.000Z')");
  const one = await body(await call("GET", "/api/purchase-invoices/p1"));
  assert.match(String(one.data.created_at), /^2026-12-01/);
});

test("the invoice price list says which invoice has a posted note", async () => {
  run("INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status, invoice_date, total_sen, paid_amount, org_id) VALUES ('i1', 'INV-1', 'cust-x', 'Shop A', 'SENT', '2026-12-05', 500, 0, 'hookka')");
  run("INSERT INTO invoice_items (id, invoice_id, product_code, product_name, quantity, unit_price_sen, total_sen) VALUES ('ii1', 'i1', 'STOOL-A', 'Stool', 1, 500, 500)");
  run("INSERT INTO debit_notes (id, note_number, invoice_id, status) VALUES ('d1', 'DN-1', 'i1', 'POSTED')");
  const said = JSON.stringify(await body(await call("GET", "/api/invoices/line-summary?from=2026-12-01&to=2026-12-31")));
  assert.match(said, /Credit\/debit note issued/, said.slice(0, 400));
});

test("Ship by date says where each piece is", async () => {
  run("INSERT INTO sales_orders (id, companySOId, customerName, customerDeliveryDate, status) VALUES ('so-r', 'SO-R', 'Shop A', '2099-01-05', 'IN_PRODUCTION')");
  run("INSERT INTO production_orders (id, salesOrderId, poNo, productCode, currentDepartment, status, itemCategory) VALUES ('po-r', 'so-r', 'SO-R-01', 'P1', 'UPHOLSTERY', 'IN_PROGRESS', 'SOFA')");
  const row = (await body(await call("GET", "/api/planning/runway"))).data.find((r) => r.soId === "so-r");
  assert.deepEqual([row.soNo, row.pieces[0].currentDept, row.gateDept], ["SO-R", "UPHOLSTERY", "UPHOLSTERY"]);
});
