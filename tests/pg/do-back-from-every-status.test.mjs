// Owner 29 Dec 2026: 「pending dispatch reverse 不到，delivery return 又做不到」 and
// 「你确定它的 reverse 的功能那些全部都会跟着这些状态跑吗」. The whole app on real
// Postgres: from every status a delivery order can be taken back, and the order, the
// finished pieces and the invoice go with it. Made-up names and prices.
import test from "node:test";
import assert from "node:assert/strict";
import { SQL_ERROR, wholeApp } from "./_app.mjs";

const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 10_000 ? 0 : ms, ...args);

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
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

/** One finished order of one piece on one delivery order. */
async function start() {
  const res = ok(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerState: "Johor", customerDeliveryDate: "2030-02-01",
    items: [{ productId: "p0", productCode: "STOOL-A", productName: "STOOL-A", itemCategory: "BEDFRAME", quantity: 1, unitPriceSen: 10000, basePriceSen: 10000 }],
  }));
  const so = res.id ?? res.salesOrder?.id;
  ok(await call("POST", `/api/sales-orders/${so}/confirm`, {}));
  const po = one("SELECT id FROM production_orders WHERE sales_order_id = ?", so).id;
  db.raw.prepare("UPDATE production_orders SET status = 'COMPLETED', stocked_in = 1 WHERE id = ?").run(po);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-01-05' WHERE production_order_id = ?").run(po);
  db.raw.prepare("UPDATE sales_orders SET status = 'READY_TO_SHIP' WHERE id = ?").run(so);
  const d = ok(await call("POST", "/api/delivery-orders", { productionOrderIds: [po], deliveryDate: today, driverName: "Driver" })).id;
  return { so, po, d };
}
const put = (d, status) => call("PUT", `/api/delivery-orders/${d}`, { status });
const toDispatched = (d) => call("POST", `/api/delivery-orders/${d}/reverse-to-dispatched`, {});
const cancel = async (dr) => ok(await call("POST", `/api/delivery-returns/${dr}/cancel`, {}));
const giveBack = (x) => call("POST", "/api/delivery-returns", {
  deliveryOrderId: x.d, items: [{ productionOrderId: x.po, productCode: "STOOL-A", productName: "STOOL-A", quantity: 1, problem: "test" }],
});
const state = (x) => ({
  do: one("SELECT status AS s FROM delivery_orders WHERE id = ?", x.d).s,
  so: one("SELECT status AS s FROM sales_orders WHERE id = ?", x.so).s,
  pieces: all("SELECT status AS s FROM fg_units WHERE po_id = ?", x.po).map((u) => u.s).join(),
  bills: all("SELECT status AS s FROM invoices WHERE delivery_order_id = ? AND status <> 'CANCELLED'", x.d).length,
});

test("Dispatched, On the way, Delivered with an unpaid invoice: each goes back to Pending Dispatch and out again", async () => {
  for (const path of [["LOADED"], ["LOADED", "IN_TRANSIT"], ["LOADED", "DELIVERED"], ["LOADED", "IN_TRANSIT", "DELIVERED"]]) {
    const x = await start();
    const before = state(x);
    for (const s of path) ok(await put(x.d, s));
    if (path.at(-1) === "DELIVERED") {
      ok(await toDispatched(x.d));
      assert.deepEqual([state(x).do, state(x).so, state(x).bills], ["LOADED", "SHIPPED", 0], path.join());
    }
    ok(await put(x.d, "DRAFT"));
    const back = state(x);
    assert.deepEqual([back.do, back.so, back.bills], [before.do, before.so, 0], path.join());
    assert.doesNotMatch(back.pieces, /LOADED|DELIVERED/, path.join());
    for (const s of ["LOADED", "DELIVERED"]) ok(await put(x.d, s));
    assert.deepEqual([state(x).so, state(x).bills], ["INVOICED", 1], `${path.join()}, delivered again`);
  }
});

test("a cancelled return does not stand in the way of taking the delivery back, or of a new return", async () => {
  const x = await start();
  for (const s of ["LOADED", "DELIVERED"]) ok(await put(x.d, s));
  await cancel(ok(await giveBack(x)).id);
  await cancel(ok(await giveBack(x)).id);
  ok(await toDispatched(x.d));
  ok(await put(x.d, "DRAFT"));
  assert.deepEqual([state(x).do, state(x).so, state(x).bills], ["DRAFT", "READY_TO_SHIP", 0]);
});

test("cancelled from every status, the goods can go on a new delivery order and be billed once", async () => {
  for (const path of [[], ["LOADED"], ["LOADED", "IN_TRANSIT"], ["LOADED", "DELIVERED"]]) {
    const x = await start();
    for (const s of path) ok(await put(x.d, s));
    if (path.at(-1) === "DELIVERED") {
      const refused = await put(x.d, "CANCELLED");
      assert.equal(refused.status, 409, "its invoice is still there");
      assert.match(refused.body.error, /INV-/);
      ok(await toDispatched(x.d));
    }
    ok(await put(x.d, "CANCELLED"));
    assert.deepEqual([state(x).do, state(x).so, state(x).bills], ["CANCELLED", "READY_TO_SHIP", 0], path.join());
    assert.doesNotMatch(state(x).pieces, /LOADED|DELIVERED/, path.join());
    const y = { ...x, d: ok(await call("POST", "/api/delivery-orders", { productionOrderIds: [x.po], deliveryDate: today, driverName: "Driver" })).id };
    for (const s of ["LOADED", "DELIVERED"]) ok(await put(y.d, s));
    assert.deepEqual([state(y).so, state(y).bills], ["INVOICED", 1], path.join());
    assert.equal((await call("POST", `/api/delivery-orders/${x.d}/revive`, {})).status, 409, "the goods are on the new one");
  }
});

test("a paid invoice refuses the way back, and a return is still possible", async () => {
  const x = await start();
  for (const s of ["LOADED", "DELIVERED"]) ok(await put(x.d, s));
  const inv = one("SELECT id, total_sen AS t FROM invoices WHERE delivery_order_id = ?", x.d);
  ok(await call("POST", "/api/payments", { customerId: "c1", date: today, method: "BANK_TRANSFER", amount: inv.t, allocations: [{ invoiceId: inv.id, amount: inv.t }] }));
  const was = state(x);
  const refused = await toDispatched(x.d);
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /payment/);
  assert.deepEqual(state(x), was, "nothing is written");
  ok(await giveBack(x));
});

test("a return that counts refuses in plain words, with its number", async () => {
  const x = await start();
  for (const s of ["LOADED", "DELIVERED"]) ok(await put(x.d, s));
  const dr = ok(await giveBack(x));
  const no = one("SELECT return_no AS n FROM delivery_returns WHERE id = ?", dr.id).n;
  const refused = await toDispatched(x.d);
  assert.equal(refused.status, 409);
  assert.ok(refused.body.error.includes(no) && !refused.body.error.includes(dr.id), refused.body.error);
});

test("goods that never left cannot be returned: the answer says what to press", async () => {
  const x = await start();
  const r = await giveBack(x);
  assert.equal(r.status, 409, JSON.stringify(r.body).slice(0, 200));
  assert.match(r.body.error, /Edit DO/);
  ok(await put(x.d, "CANCELLED"));
  assert.equal((await giveBack(x)).status, 409);
  assert.equal(all("SELECT id FROM delivery_returns WHERE delivery_order_id = ?", x.d).length, 0);
});

test("a return on goods that left, before they are marked delivered: nothing is billed for them", async () => {
  const x = await start();
  ok(await put(x.d, "LOADED"));
  ok(await giveBack(x));
  ok(await put(x.d, "DELIVERED"));
  assert.equal(state(x).bills, 0);
});
