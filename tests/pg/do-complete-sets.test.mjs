// "It must be 5/5, 7/7 before a DO can be opened" (owner 2026-12-29), asked of the server itself: the page
// hides an incomplete set, Add Items and every other way in did not. Real Postgres, made-up orders.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const now = "2026-12-29T01:00:00.000Z";
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage) VALUES ('c1', 'C-1', 'Shop One', 1, 100000000, 'ACTIVE');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);`);
const names = { SOFA: "SOFA 5530 1A", ACCESSORY: "SOFA SQUARE PILLOW", BEDFRAME: "TEST BEDFRAME" };
/** One order; `pieces`: [id, category, finished]. */
function order(so, pieces) {
  db.raw.prepare(`INSERT INTO sales_orders (id, company_so, company_so_id, customer_id, customer_name, customer_state, hub_id, hub_name, status, org_id, company_so_date, subtotal_sen, total_sen, created_at, updated_at)
    VALUES (?, ?, ?, 'c1', 'Shop One', 'Johor', 'h1', 'Main', 'IN_PRODUCTION', 'hookka', '2026-12-01', 0, 0, ?, ?)`).run(so, so, so, now, now);
  pieces.forEach(([id, category, done], i) => {
    db.raw.prepare(`INSERT INTO production_orders (id, po_no, sales_order_id, sales_order_no, company_so_id, customer_name, customer_state, product_code, product_name, item_category, quantity, status, line_no, org_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Shop One', 'Johor', ?, ?, ?, 1, 'IN_PROGRESS', ?, 'hookka', ?, ?)`).run(id, id, so, so, so, category, names[category], category, i + 1, now, now);
    const last = category === "ACCESSORY" ? "FIBRE" : "UPHOLSTERY";
    for (const [dept, status] of [[last, done ? "COMPLETED" : "WAITING"], ["PACKING", "WAITING"]]) {
      db.raw.prepare("INSERT INTO job_cards (id, production_order_id, department_code, status, sequence, org_id) VALUES (?, ?, ?, ?, 1, 'hookka')").run(`${id}-${dept}`, id, dept, status);
    }
  });
}
const open = (...ids) => call("POST", "/api/delivery-orders", { productionOrderIds: ids, deliveryDate: "2026-12-30", driverName: "Driver" });
const finish = (id) => db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE production_order_id = ? AND department_code <> 'PACKING'").run(id);
const said = (r) => `${r.status} ${JSON.stringify(r.body).slice(0, 500)} ${r.errors.join(" ").slice(0, 900)}`;

test("a sofa set: refused at 2/3 with the reason, let through at 3/3", async () => {
  order("SO-A", [["A1", "SOFA", true], ["A2", "SOFA", false], ["A3", "ACCESSORY", true]]);
  for (const ids of [["A1"], ["A3"], ["A1", "A3"], ["A1", "A2", "A3"]]) {
    const r = await open(...ids);
    assert.equal(r.status, 409, said(r));
    assert.match(r.body.error, /SO-A is 2\/3 ready, still in production: A2/);
  }
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM delivery_orders").get().n, 0);
  finish("A2");
  const r = await open("A1", "A2", "A3");
  assert.equal(r.status, 201, said(r));
});

test("pillows of an order without a sofa wait for the last one; a bed goes on its own", async () => {
  order("SO-B", [["B1", "ACCESSORY", true], ["B2", "ACCESSORY", false], ["B3", "BEDFRAME", true], ["B4", "BEDFRAME", false]]);
  const r = await open("B1", "B2");
  assert.equal(r.status, 409, said(r));
  assert.match(r.body.error, /SO-B is 1\/2 ready/);
  const bed = await open("B3");
  assert.equal(bed.status, 201, said(bed));
  finish("B2");
  const both = await open("B1", "B2");
  assert.equal(both.status, 201, said(both));
});

test("Add Items is asked the same; what a delivery order already carries is not asked about again", async () => {
  order("SO-C", [["C1", "BEDFRAME", true], ["C2", "SOFA", true], ["C3", "SOFA", false]]);
  const made = await open("C1");
  assert.equal(made.status, 201, said(made));
  const id = made.body.data.id;
  const line = (po) => ({ productionOrderId: po, productCode: "X", productName: "X", quantity: 1 });
  const added = await call("PUT", `/api/delivery-orders/${id}`, { items: [line("C1"), line("C2")] });
  assert.equal(added.status, 409, said(added));
  assert.match(added.body.error, /SO-C is/);
  // A delivery order made before this rule, with half a set on it, can still be corrected.
  db.raw.prepare("UPDATE delivery_order_items SET production_order_id = 'C2' WHERE delivery_order_id = ?").run(id);
  const kept = await call("PUT", `/api/delivery-orders/${id}`, { items: [line("C2")] });
  assert.equal(kept.status, 200, said(kept));
});
