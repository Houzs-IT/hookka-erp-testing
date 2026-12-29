// Editing an order on real Postgres: a line is priced by the product it is stored
// with, also when only the code is sent (the phone's form, 30 Dec 2026: such a line
// was saved at RM 0 or at the old product's price). And the earned time of the
// Efficiency Overview leaves out days without production hours. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { editItemFromServer, newEditLine, soEditItemsBody } from "../../src/pages/m/lib/so-edit.ts";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen, price1_sen) VALUES
    ('pa', 'BED-A', 'Bed A', 'BEDFRAME', 'BED-A', '', '', 'ACTIVE', 50000, 40000), ('pb', 'BED-B', 'Bed B', 'BEDFRAME', 'BED-B', '', '', 'ACTIVE', 80000, 70000),
    ('pc', 'BED-C', 'Bed C', 'BEDFRAME', 'BED-C', '', '', 'ACTIVE', 0, 0);
  INSERT INTO customer_products (id, customer_id, product_id, base_price_sen, price1_sen) VALUES ('cp1', 'c1', 'pb', 75000, 65000);
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('r1', 'FAB-1', 'Fabric 1', 'M', 'B.M-FABR', 1, 0), ('r2', 'FAB-2', 'Fabric 2', 'M', 'B.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f1', 'FAB-1', 'PRICE_1'), ('f2', 'FAB-2', 'PRICE_2');`);

const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
const lines = async (id) => good(await call("GET", `/api/sales-orders/${id}`)).items;
/** An order of one bed A in fabric 2, sold at `price`. */
async function order(price) {
  const made = good(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerState: "Johor", customerDeliveryDate: "2030-02-01",
    items: [{ productId: "pa", productCode: "BED-A", productName: "Bed A", itemCategory: "BEDFRAME", fabricCode: "FAB-2", quantity: 1, basePriceSen: price }],
  }));
  return made.id ?? made.salesOrder?.id;
}
/** The phone's edit sheet: the saved lines, changed, sent as the sheet sends them. */
async function edit(id, change) {
  const sheet = change((await lines(id)).map(editItemFromServer));
  good(await call("PUT", `/api/sales-orders/${id}`, { items: soEditItemsBody(sheet) }));
  return (await lines(id)).map((l) => [l.productId, l.basePriceSen]);
}

test("a line added on the phone without a price gets the customer's own price", async () => {
  const got = await edit(await order(45000), (l) => [...l, { ...newEditLine("n"), category: "BEDFRAME", productCode: "BED-B", fabricCode: "FAB-2" }]);
  assert.deepEqual(got, [["pa", 45000], ["pb", 75000]]);
});

test("another product on a line: its own price, not the old product's", async () => {
  assert.deepEqual(await edit(await order(45000), ([l]) => [{ ...l, productCode: "BED-B" }]), [["pb", 75000]]);
});

test("another fabric: the price of its group; a price typed with it stands", async () => {
  assert.deepEqual(await edit(await order(45000), ([l]) => [{ ...l, fabricCode: "FAB-1" }]), [["pa", 40000]]);
  assert.deepEqual(await edit(await order(45000), ([l]) => [{ ...l, fabricCode: "FAB-1", priceRm: "420" }]), [["pa", 42000]]);
});

test("anything else changed: the agreed price stays; a product without a list price keeps its own", async () => {
  const id = await order(45000);
  assert.deepEqual(await edit(id, ([l]) => [{ ...l, qty: "2", notes: "gate 3" }]), [["pa", 45000]]);
  assert.deepEqual(await edit(id, ([l]) => [{ ...l, productCode: "BED-C", priceRm: "333" }]), [["pc", 33300]]);
  assert.deepEqual(await edit(id, ([l]) => [{ ...l, fabricCode: "FAB-1" }]), [["pc", 33300]]);
});

test("a sofa priced for the first time after the order date, or with one price for every size, is never saved at RM 0", async () => {
  const seats = (o) => JSON.stringify(Object.entries(o).map(([height, priceSen]) => ({ height, priceSen, tier: "PRICE_2" })));
  db.raw.exec(`
    INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen, seat_height_prices) VALUES
      ('s1', 'SOFA-NEW', 'Sofa New', 'SOFA', 'SN', '1A', '1A', 'ACTIVE', NULL, '[]'), ('s2', 'SOFA-ONE', 'Sofa One', 'SOFA', 'SO', '7FT', '7FT', 'ACTIVE', NULL, '${seats({ DEFAULT: 90000 })}'),
      ('s3', 'SOFA-NONE', 'Sofa None', 'SOFA', 'SX', '1A', '1A', 'ACTIVE', NULL, '[]');
    INSERT INTO product_prices (id, product_id, seat_height_prices, effective_from) VALUES ('pp0', 's1', '[]', '2026-10-01'), ('pp3', 's3', '${seats({ 28: 44400 })}', '2030-01-01'), ('pp1', 's1', '${seats({ 28: 73000, 32: 91000 })}', '2026-11-20'), ('pp2', 's1', '${seats({ 28: 99900, 32: 99900 })}', '2030-01-01');
    INSERT INTO kv_config (key, value) VALUES ('variants-config', '{"sofaSizes":["28","32","DEFAULT"]}') ON CONFLICT (key) DO UPDATE SET value = excluded.value;`);
  const sofa = async (id, code, size, price, day = "2026-11-17") => {
    const made = good(await call("POST", "/api/sales-orders", {
      customerId: "c1", customerState: "Johor", customerDeliveryDate: "2030-02-01", companySODate: day,
      items: [{ productId: id, productCode: code, productName: code, itemCategory: "SOFA", fabricCode: "FAB-2", seatHeight: size, sizeLabel: size, sizeCode: size, quantity: 1, basePriceSen: price }],
    }));
    return made.id ?? made.salesOrder?.id;
  };
  const again = async (id, basePriceSen, more = {}) => {
    const [l] = await lines(id);
    good(await call("PUT", `/api/sales-orders/${id}`, { items: [{ id: l.id, productId: l.productId, productCode: l.productCode, itemCategory: "SOFA", fabricCode: l.fabricCode, sizeCode: l.sizeCode, sizeLabel: l.sizeLabel, quantity: 1, basePriceSen, ...more }] }));
    return (await lines(id))[0].basePriceSen;
  };
  const early = await sofa("s1", "SOFA-NEW", "28", 0);
  assert.equal((await lines(early))[0].basePriceSen, 73000);
  assert.equal(await again(early, 0, { sizeCode: "32", sizeLabel: "32" }), 91000);
  // In force on the order date: the list decides, whatever the screen sent.
  assert.equal(await again(await sofa("s1", "SOFA-NEW", "28", 0, "2026-12-01"), 12300), 73000);
  // One price for every size, with the size written out or left blank; an agreed price stands.
  const one = await sofa("s2", "SOFA-ONE", "DEFAULT", 0);
  assert.equal((await lines(one))[0].basePriceSen, 90000);
  assert.equal(await again(one, 0), 90000);
  assert.equal(await again(one, 0, { sizeCode: "", sizeLabel: "" }), 90000);
  assert.equal(await again(one, 82500), 82500);
  // No list at all: the typed price stays, and RM 0 is still allowed.
  assert.equal(await again(await sofa("s3", "SOFA-NONE", "28", 55000), 55000), 55000);
  assert.equal(await again(await sofa("s3", "SOFA-NONE", "28", 0), 0), 0);
});

test("earned time: a day with finished work but no production hours is left out, as in the allowance", async () => {
  db.raw.exec(`
    INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'WAREHOUSE', 'Warehouse', 'WH', 9, 0);
    INSERT INTO workers (id, emp_no, name, status, department_code) VALUES ('w1', 'E1', 'Worker One', 'ACTIVE', 'WEBBING'), ('w2', 'E2', 'Worker Two', 'ACTIVE', 'WEBBING');`);
  const po = db.raw.prepare("SELECT id FROM production_orders LIMIT 1").get()?.id;
  let n = 0;
  const card = (day, minutes, pic1, pic2 = null) => run(
    `INSERT INTO job_cards (id, production_order_id, department_id, department_code, department_name, sequence, status, completed_date, production_time_minutes, est_minutes, wip_qty, pic1_id, pic2_id)
     VALUES (?, ?, 'd1', 'WEBBING', 'Webbing', 1, 'COMPLETED', ?, ?, ?, 1, ?, ?)`, `jc${++n}`, po ?? "po1", day, minutes, minutes, pic1, pic2);
  const hours = (day, w, dept, h) => run("INSERT INTO working_hour_entries (id, worker_id, date, department_code, hours, category) VALUES (?, ?, ?, ?, ?, '')", `h${++n}`, w, day, dept, h);
  if (!po) run("INSERT INTO production_orders (id, po_no, status, item_category, quantity, line_no) VALUES ('po1', 'PO-1', 'IN_PROGRESS', 'BEDFRAME', 1, 1)");
  card("2026-12-08", 120, "w1"); hours("2026-12-08", "w1", "WEBBING", 9);
  card("2026-12-09", 300, "w1"); hours("2026-12-09", "w1", "WAREHOUSE", 9);
  card("2026-12-10", 60, "w1", "w2"); hours("2026-12-10", "w2", "WEBBING", 9);
  const earned = async (from, to) => Object.fromEntries(good(await call("GET", `/api/job-cards/summary?from=${from}&to=${to}`)).map((r) => [r.workerId, r.productionMinutes]));
  assert.deepEqual(await earned("2026-12-01", "2026-12-12"), { w1: 120, w2: 30 });
  // November is paid already and keeps its figure.
  card("2026-11-20", 45, "w1");
  assert.deepEqual(await earned("2026-11-01", "2026-11-30"), { w1: 45 });
  // The hours of the 9th are put right: the kept copy must not answer.
  hours("2026-12-09", "w1", "WEBBING", 2);
  assert.deepEqual(await earned("2026-12-01", "2026-12-12"), { w1: 420, w2: 30 });
  assert.ok(today >= "2026-12-13");
});
