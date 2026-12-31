// The order on top of a delivery order, on real Postgres (made-up data). A DO is made for
// one order, another order's goods are added and the first one's are taken off: the DO and
// its invoice name the order that really went, and the first order is free again.
import test from "node:test";
import assert from "node:assert/strict";
import { SQL_ERROR, wholeApp } from "./_app.mjs";

const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 10_000 ? 0 : ms, ...args);

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1), ('h2', 'c1', 'H2', 'North', 'Penang', 'Test Road 2', 0);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES ('p0', 'STOOL-A', 'STOOL-A', 'BEDFRAME', 'STOOL-A', '', '', 'ACTIVE', 5000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES ('b0', 'STOOL-A', 'STOOL-A', '[{"deptCode":"PACKING","category":"","minutes":0}]',
    '[{"wipCode":"STOOL-A","wipType":"SOFA_CUSHION","quantity":1,"processes":[{"deptCode":"WEBBING","minutes":10,"category":"CAT 1"}],"children":[]}]', 'ACTIVE', '2026-01-01');`);

const ok = (r) => {
  const said = `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`;
  assert.ok([200, 201].includes(r.status), said);
  assert.deepEqual(r.errors.filter((e) => SQL_ERROR.test(e)), [], said);
  return r.body?.data ?? r.body;
};

/** A finished order of one piece. */
async function order(customerPOId) {
  const res = ok(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerState: "Johor", hubId: "h1", customerPOId, customerDeliveryDate: "2030-02-01",
    items: [{ productId: "p0", productCode: "STOOL-A", productName: "STOOL-A", itemCategory: "BEDFRAME", quantity: 1, unitPriceSen: 10000, basePriceSen: 10000 }],
  }));
  const so = res.id ?? res.salesOrder?.id;
  ok(await call("POST", `/api/sales-orders/${so}/confirm`, {}));
  const po = one("SELECT id FROM production_orders WHERE sales_order_id = ?", so).id;
  run("UPDATE production_orders SET status = 'COMPLETED', stocked_in = 1 WHERE id = ?", po);
  run("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-01-05' WHERE production_order_id = ?", po);
  run("UPDATE sales_orders SET status = 'READY_TO_SHIP' WHERE id = ?", so);
  return { so, po, no: one("SELECT company_so_id AS n FROM sales_orders WHERE id = ?", so).n };
}
const line = (o) => ({ productionOrderId: o.po, salesOrderNo: o.no, productCode: "STOOL-A", productName: "STOOL-A", quantity: 1 });
const lines = (d, ...orders) => call("PUT", `/api/delivery-orders/${d}`, { items: orders.map(line) });
const header = (d) => ({ ...one("SELECT sales_order_id AS so, company_so_id AS no, customer_po_id AS po FROM delivery_orders WHERE id = ?", d) });
const status = (o) => one("SELECT status AS s, hookka_delivery_order AS d FROM sales_orders WHERE id = ?", o.so);
const toHub = (o, hubId) => call("PATCH", `/api/sales-orders/${o.so}/hub`, { hubId });

test("lines changed before the lorry leaves: DO, invoice and both orders say what really went", async () => {
  const [a, b] = [await order("PO-A"), await order("PO-B")];
  const made = ok(await call("POST", "/api/delivery-orders", { productionOrderIds: [a.po], deliveryDate: today, driverName: "Driver" }));
  const d = made.id;
  assert.deepEqual(header(d), { so: a.so, no: a.no, po: "PO-A" });
  ok(await lines(d, a, b));
  assert.equal(header(d).so, a.so, "the first order is still on it");
  ok(await lines(d, b));
  assert.deepEqual(header(d), { so: b.so, no: b.no, po: "PO-B" });
  assert.deepEqual([status(a).d ?? "", status(b).d], ["", made.doNo]);

  for (const s of ["LOADED", "DELIVERED"]) ok(await call("PUT", `/api/delivery-orders/${d}`, { status: s }));
  assert.deepEqual([status(a).s, status(b).s], ["READY_TO_SHIP", "INVOICED"]);
  assert.deepEqual({ ...one("SELECT sales_order_id AS so, company_so_id AS no, customer_po_id AS po FROM invoices WHERE delivery_order_id = ?", d) }, { so: b.so, no: b.no, po: "PO-B" });
  ok(await toHub(a, "h2"));
  assert.equal((await toHub(b, "h2")).status, 409, "the order that left keeps its hub");
});

test("a DO that already carries the wrong order on top: hub free, invoice right", async () => {
  const [a, b] = [await order("PO-C"), await order("PO-D")];
  const d = ok(await call("POST", "/api/delivery-orders", { productionOrderIds: [b.po], deliveryDate: today, driverName: "Driver" })).id;
  run("UPDATE delivery_orders SET sales_order_id = ?, company_so_id = ?, customer_po_id = 'PO-C' WHERE id = ?", a.so, a.no, d);
  for (const s of ["LOADED", "DELIVERED"]) ok(await call("PUT", `/api/delivery-orders/${d}`, { status: s }));
  assert.deepEqual([status(a).s, status(b).s], ["READY_TO_SHIP", "INVOICED"]);
  assert.deepEqual({ ...one("SELECT sales_order_id AS so, customer_po_id AS po FROM invoices WHERE delivery_order_id = ?", d) }, { so: b.so, po: "PO-D" });
  ok(await toHub(a, "h2"));

  // An invoice raised before the repair has the first order's number on it, too.
  run("UPDATE invoices SET sales_order_id = ?, company_so_id = ?, status = 'SENT' WHERE delivery_order_id = ?", a.so, a.no, d);
  const invoicesOf = async (o) => {
    const r = await call("GET", `/api/sales-orders/${o.so}`);
    ok(r);
    return r.body.linkedInvoices.length;
  };
  assert.deepEqual([await invoicesOf(a), await invoicesOf(b)], [0, 1]);
});
