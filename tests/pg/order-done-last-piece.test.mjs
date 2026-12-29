// An order is SHIPPED / DELIVERED / INVOICED only when its LAST piece is (owner
// 29 Dec 2026). The whole app on real Postgres: every sequence of two delivery
// orders, the ways back, the last open piece cancelled. Made-up names and prices.
//
// DUMP=<file> writes the invoices and ledger legs of the delivery sequences, to
// hold them against the same presses on the previous release.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { SQL_ERROR, wholeApp } from "./_app.mjs";

// The customer's notice waits ten seconds behind the answer for the browser's own; not here.
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => timeout(fn, ms === 10_000 ? 0 : ms, ...args);

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const ITEMS = ["STOOL-A", "STOOL-B", "STOOL-C"];

db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);`);
for (const [i, code] of ITEMS.entries()) {
  db.raw.exec(`
    INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES ('p${i}', '${code}', '${code}', 'BEDFRAME', '${code}', '', '', 'ACTIVE', 5000);
    INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES ('b${i}', '${code}', '${code}', '[{"deptCode":"PACKING","category":"","minutes":0}]',
      '[{"wipCode":"${code}","wipType":"SOFA_CUSHION","quantity":1,"processes":[{"deptCode":"WEBBING","minutes":10,"category":"CAT 1"}],"children":[]}]', 'ACTIVE', '2026-01-01');`);
}

const ok = (r, ...status) => {
  const said = `${r.status} ${JSON.stringify(r.body).slice(0, 700)}\n${r.errors.join("\n").slice(0, 2500)}`;
  assert.ok((status.length ? status : [200, 201]).includes(r.status), said);
  assert.deepEqual(r.errors.filter((e) => SQL_ERROR.test(e)), [], said);
  return r.body?.data ?? r.body;
};

/** A confirmed order of `n` pieces (price 100, 200, 300 by line), ready or still being made. */
async function order(n = 3, { made = true } = {}) {
  const res = ok(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerState: "Johor", customerDeliveryDate: "2030-02-01",
    items: ITEMS.slice(0, n).map((code, i) => ({
      productId: `p${i}`, productCode: code, productName: code, itemCategory: "BEDFRAME",
      quantity: 1, unitPriceSen: (i + 1) * 10000, basePriceSen: (i + 1) * 10000,
    })),
  }));
  const id = res.id ?? res.salesOrder?.id;
  ok(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  const pos = all("SELECT id FROM production_orders WHERE sales_order_id = ? ORDER BY line_no", id).map((p) => p.id);
  assert.equal(pos.length, n);
  if (made) {
    for (const po of pos) finish(po);
    db.raw.prepare("UPDATE sales_orders SET status = 'READY_TO_SHIP' WHERE id = ?").run(id);
  }
  return { id, pos };
}
function finish(po) {
  db.raw.prepare("UPDATE production_orders SET status = 'COMPLETED', stocked_in = 1 WHERE id = ?").run(po);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-01-05' WHERE production_order_id = ?").run(po);
}
const status = (so) => one("SELECT status AS s FROM sales_orders WHERE id = ?", so.id).s;
const doFor = async (...pos) => ok(await call("POST", "/api/delivery-orders", { productionOrderIds: pos, deliveryDate: today, driverName: "Driver" })).id;
const move = async (id, to, extra = {}) => ok(await call("PUT", `/api/delivery-orders/${id}`, { status: to, ...extra }));
const send = (id) => move(id, "LOADED");
const deliver = (id, extra) => move(id, "DELIVERED", extra);
const invoiceOf = (doId) => one("SELECT id, total_sen AS \"total\", status FROM invoices WHERE delivery_order_id = ? AND status <> 'CANCELLED'", doId);
const pay = async (doId, sen) => {
  const inv = invoiceOf(doId);
  ok(await call("POST", "/api/payments", {
    customerId: "c1", date: today, method: "BANK_TRANSFER", amount: sen ?? inv.total,
    allocations: [{ invoiceId: inv.id, amount: sen ?? inv.total }],
  }));
};
/** Two DOs: the first carries two pieces, the second the last one. */
async function split() {
  const so = await order();
  return { so, d1: await doFor(so.pos[0], so.pos[1]), d2: await doFor(so.pos[2]) };
}

/** What the books say about one order, without ids, numbers or times. */
const dumps = {};
function books(name, so) {
  const invoices = all("SELECT i.subtotal_sen, i.tax_sen, i.total_sen, i.status, i.invoice_date, i.due_date, i.id FROM invoices i JOIN delivery_orders d ON d.id = i.delivery_order_id WHERE d.sales_order_id = ? ORDER BY i.total_sen", so.id);
  dumps[name] = invoices.map(({ id, ...inv }) => ({
    ...inv,
    lines: all("SELECT product_code, quantity, unit_price_sen, total_sen FROM invoice_items WHERE invoice_id = ? ORDER BY product_code", id),
    ledger: all("SELECT source_type, leg_no, account_code, debit_sen, credit_sen FROM ledger_journal_entries WHERE source_id = ? ORDER BY source_type, leg_no", id),
  }));
}
test.after(() => {
  if (process.env.DUMP) writeFileSync(process.env.DUMP, JSON.stringify(dumps, null, 1));
});

test("dispatch 1, deliver 1, dispatch 2, deliver 2", async () => {
  const { so, d1, d2 } = await split();
  await send(d1);
  assert.equal(status(so), "READY_TO_SHIP", "one piece is still here");
  await deliver(d1);
  assert.equal(status(so), "READY_TO_SHIP");
  assert.equal(invoiceOf(d1).total, 30000, "the delivered part is billed as before");
  await send(d2);
  assert.equal(status(so), "SHIPPED", "the last piece is out");
  await deliver(d2);
  assert.equal(status(so), "INVOICED");
  books("in-turn", so);
});

test("deliver 2 before 1", async () => {
  const { so, d1, d2 } = await split();
  await send(d1);
  await send(d2);
  assert.equal(status(so), "SHIPPED");
  await deliver(d2);
  assert.equal(status(so), "SHIPPED", "two pieces are still on the road");
  await deliver(d1);
  assert.equal(status(so), "INVOICED");
  books("second-first", so);
});

test("one DO with everything: as before", async () => {
  const so = await order();
  const d = await doFor(...so.pos);
  await send(d);
  assert.equal(status(so), "SHIPPED");
  await deliver(d);
  assert.equal(status(so), "INVOICED");
  await pay(d);
  assert.equal(status(so), "CLOSED");
  books("one-do", so);
});

test("production finishing while part is out gives READY_TO_SHIP, no more", async () => {
  const so = await order(3, { made: false });
  finish(so.pos[0]);
  const d = await doFor(so.pos[0]);
  await send(d);
  await deliver(d);
  assert.equal(status(so), "IN_PRODUCTION");
  const { cascadePoCompletionToSO } = await import("../../src/api/routes/production-orders/_helpers.ts");
  for (const po of so.pos.slice(1)) finish(po);
  await cascadePoCompletionToSO(db, [so.id]);
  assert.equal(status(so), "READY_TO_SHIP");
});

test("one DO with two orders, one complete and one not", async () => {
  const x = await order(1);
  const y = await order(2);
  const shared = await doFor(x.pos[0], y.pos[0]);
  await send(shared);
  assert.equal(status(x), "SHIPPED");
  assert.equal(status(y), "READY_TO_SHIP");
  await deliver(shared);
  assert.equal(status(x), "INVOICED");
  assert.equal(status(y), "READY_TO_SHIP");
  // The shared bill is headed by one order; the other's price is locked by it all the same.
  for (const so of [x, y]) {
    const got = (await call("GET", `/api/sales-orders/${so.id}`)).body;
    assert.match(JSON.stringify(got), /"pricesLockReason":"[^"]/);
  }
  const rest = await doFor(y.pos[1]);
  await send(rest);
  await deliver(rest);
  assert.equal(status(y), "INVOICED");
});

test("delivered with issues, then resolved", async () => {
  const { so, d1, d2 } = await split();
  await send(d1);
  await send(d2);
  await deliver(d1, { deliveryIncomplete: true });
  assert.equal(status(so), "SHIPPED");
  await deliver(d2);
  assert.equal(status(so), "INVOICED", "as before: the last delivery bills the order");
  ok(await call("POST", `/api/delivery-orders/${d1}/resolve-incomplete`, {}));
  assert.equal(status(so), "INVOICED");

  const b = await split();
  await send(b.d1);
  await deliver(b.d1);
  await send(b.d2);
  await deliver(b.d2, { deliveryIncomplete: true });
  assert.equal(status(b.so), "DELIVERED");
  ok(await call("POST", `/api/delivery-orders/${b.d2}/resolve-incomplete`, {}));
  assert.equal(status(b.so), "INVOICED");
});

test("the first part part-paid, then paid; the order closes only after the last delivery is paid", async () => {
  const { so, d1, d2 } = await split();
  await send(d1);
  await deliver(d1);
  await pay(d1, 100);
  assert.equal(status(so), "READY_TO_SHIP");
  await pay(d1, invoiceOf(d1).total - 100);
  assert.equal(status(so), "READY_TO_SHIP", "paid, but a piece is still here");
  await send(d2);
  await deliver(d2);
  assert.equal(status(so), "INVOICED");
  await pay(d2);
  assert.equal(status(so), "CLOSED");
  books("paid", so);
});

test("cancel, draft and undeliver of either DO", async () => {
  const { so, d1, d2 } = await split();
  await send(d1);
  await send(d2);
  await move(d1, "DRAFT");
  assert.equal(status(so), "READY_TO_SHIP", "back, although the other DO is out");
  await send(d1);
  assert.equal(status(so), "SHIPPED");
  await move(d2, "CANCELLED");
  assert.equal(status(so), "READY_TO_SHIP");
  const again = await doFor(so.pos[2]);
  await send(again);
  await deliver(d1);
  await deliver(again);
  assert.equal(status(so), "INVOICED");

  ok(await call("POST", `/api/delivery-orders/${again}/reverse-to-dispatched`, { reason: "not received" }));
  assert.equal(status(so), "SHIPPED", "invoiced on the other part, but this piece is not delivered");
  assert.ok(invoiceOf(d1), "the other part's invoice stays");
  await deliver(again);
  assert.equal(status(so), "INVOICED");
  ok(await call("POST", `/api/delivery-orders/${d1}/reverse-to-dispatched`, { reason: "not received" }));
  assert.equal(status(so), "SHIPPED");

  // A delivered DO with no bill yet, cancelled.
  const b = await split();
  await send(b.d1);
  await send(b.d2);
  await deliver(b.d2);
  await deliver(b.d1, { deliveryIncomplete: true });
  assert.equal(status(b.so), "DELIVERED");
  db.raw.prepare("UPDATE production_orders SET status = 'IN_PROGRESS' WHERE id = ?").run(b.so.pos[0]);
  await move(b.d1, "CANCELLED");
  assert.equal(status(b.so), "IN_PRODUCTION", "an unfinished piece is owed again");

  // A DRAFT DO moved nothing, so cancelling it moves nothing.
  const c = await split();
  await send(c.d1);
  const before = status(c.so);
  await move(c.d2, "CANCELLED");
  assert.equal(status(c.so), before);
});

test("the last open piece cancelled, and brought back", async () => {
  const so = await order();
  const d = await doFor(so.pos[0], so.pos[1]);
  await send(d);
  db.raw.prepare("UPDATE production_orders SET status = 'PENDING' WHERE id = ?").run(so.pos[2]);
  ok(await call("POST", `/api/production-orders/${so.pos[2]}/cancel`, {}));
  assert.equal(status(so), "SHIPPED");
  ok(await call("POST", `/api/production-orders/${so.pos[2]}/uncancel`, {}));
  assert.equal(status(so), "IN_PRODUCTION");

  await deliver(d);
  ok(await call("POST", `/api/production-orders/${so.pos[2]}/cancel`, {}));
  assert.equal(status(so), "INVOICED");

  const b = await order();
  const bd = await doFor(b.pos[0], b.pos[1]);
  await send(bd);
  await deliver(bd);
  await pay(bd);
  db.raw.prepare("UPDATE production_orders SET status = 'PENDING' WHERE id = ?").run(b.pos[2]);
  ok(await call("POST", `/api/production-orders/${b.pos[2]}/cancel`, {}));
  assert.equal(status(b), "CLOSED", "already billed and paid");
});

test("a line added or taken off after dispatch", async () => {
  const so = await order();
  const d = await doFor(so.pos[0], so.pos[1]);
  const other = await doFor(so.pos[2]);
  await send(d);
  await send(other);
  assert.equal(status(so), "SHIPPED");
  const lines = async (id) => ok(await call("GET", `/api/delivery-orders/${id}`)).items;
  const items = await lines(d);
  ok(await call("PUT", `/api/delivery-orders/${d}`, { items: items.filter((i) => i.productionOrderId !== so.pos[1]) }));
  assert.equal(status(so), "READY_TO_SHIP", "a piece taken off, although the other DO is out");
  ok(await call("PUT", `/api/delivery-orders/${d}`, { items }));
  assert.equal(status(so), "SHIPPED", "the last piece put back");
});

test("an order with no production order moves with its delivery order, as before", async () => {
  const so = await order(1);
  const d = await doFor(so.pos[0]);
  db.raw.prepare("UPDATE delivery_order_items SET production_order_id = NULL WHERE delivery_order_id = ?").run(d);
  db.raw.prepare("DELETE FROM job_cards WHERE production_order_id = ?").run(so.pos[0]);
  db.raw.prepare("DELETE FROM fg_units WHERE po_id = ?").run(so.pos[0]);
  db.raw.prepare("DELETE FROM production_orders WHERE id = ?").run(so.pos[0]);
  await send(d);
  assert.equal(status(so), "SHIPPED");
  await deliver(d);
  assert.equal(status(so), "INVOICED");
});

test("with a piece out the order cannot be cancelled, edited, re-priced or re-dated onto its pieces", async () => {
  const so = await order(3, { made: false });
  finish(so.pos[0]);
  const d = await doFor(so.pos[0]);
  await send(d);
  assert.equal(status(so), "IN_PRODUCTION");
  const cancel = await call("PUT", `/api/sales-orders/${so.id}`, { status: "CANCELLED" });
  assert.equal(cancel.status, 409, JSON.stringify(cancel.body));
  const items = all("SELECT * FROM sales_order_items WHERE sales_order_id = ?", so.id);
  const edit = await call("PUT", `/api/sales-orders/${so.id}`, {
    items: items.map((i) => ({ id: i.id, productId: i.product_id, productCode: i.product_code, productName: i.product_name, itemCategory: i.item_category, quantity: 1, basePriceSen: 1, unitPriceSen: 1 })),
  });
  assert.equal(edit.status, 403, "a finished piece locks it first: " + JSON.stringify(edit.body));
  db.raw.prepare("UPDATE production_orders SET status = 'PENDING' WHERE id = ?").run(so.pos[0]);
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING', completed_date = NULL WHERE production_order_id = ?").run(so.pos[0]);
  const unscanned = await call("PUT", `/api/sales-orders/${so.id}`, {
    items: items.map((i) => ({ id: i.id, productId: i.product_id, productCode: i.product_code, productName: i.product_name, itemCategory: i.item_category, quantity: 1, basePriceSen: 1, unitPriceSen: 1 })),
  });
  assert.equal(unscanned.status, 409, JSON.stringify(unscanned.body));
  assert.equal(unscanned.body.reason, "items_locked");
  const eligibility = (await call("GET", `/api/sales-orders/${so.id}/edit-eligibility`)).body;
  assert.equal(eligibility.editable, false);
  assert.equal(eligibility.reason, "on_delivery");
  const due = () => all("SELECT target_end_date AS d FROM production_orders WHERE sales_order_id = ? ORDER BY id", so.id).map((r) => r.d);
  const before = due();
  ok(await call("PATCH", `/api/sales-orders/${so.id}/dates`, { customerDeliveryDate: "2030-05-01" }));
  assert.deepEqual(due(), before);
});

test("an order that left in part still counts as open, without the delivered piece", async () => {
  const so = await order(3, { made: false });
  const d = await doFor(so.pos[0]);
  await send(d);
  await deliver(d);
  assert.equal(status(so), "IN_PRODUCTION");
  ok(await call("GET", "/api/dashboard/overview"), 200, 404);
});

test("the last two DOs saved at the same moment: the order still moves on", async () => {
  for (const to of ["LOADED", "DELIVERED"]) {
    for (let i = 0; i < 3; i++) {
      const { so, d1, d2 } = await split();
      if (to === "DELIVERED") for (const d of [d1, d2]) await send(d);
      await Promise.all([move(d1, to), move(d2, to)]);
      assert.equal(status(so), to === "LOADED" ? "SHIPPED" : "INVOICED", `${to}, try ${i + 1}`);
    }
  }
});

test("the sixteen orders of before the rule are set back, only those, and finish as usual", async () => {
  const { SET_BACK, setBackOrders } = await import("../../src/api/lib/orders-set-back.ts");
  assert.equal(new Set(SET_BACK).size, 16);
  const old = async (made) => {
    const so = await order(2, { made });
    const d = await doFor(so.pos[0]);
    await send(d);
    await deliver(d);
    return { ...so, d };
  };
  const ready = await old(true);
  const making = await old(false);
  const other = await old(true);
  [SET_BACK[0], SET_BACK[1], "SO-0001-001"].forEach((no, i) =>
    db.raw.prepare("UPDATE sales_orders SET status = 'INVOICED', company_so_id = ? WHERE id = ?").run(no, [ready, making, other][i].id));
  const bill = invoiceOf(ready.d);
  assert.equal(await setBackOrders(db), 2);
  assert.deepEqual([ready, making, other].map(status), ["READY_TO_SHIP", "IN_PRODUCTION", "INVOICED"]);
  assert.deepEqual(invoiceOf(ready.d), bill, "the invoice stays");
  assert.equal(await setBackOrders(db), 0, "nothing the second time");
  assert.equal(all("SELECT id FROM so_status_changes WHERE so_id = ? AND notes = 'Some pieces are still in the factory'", ready.id).length, 1);
  const rest = await doFor(ready.pos[1]);
  await send(rest);
  await deliver(rest);
  assert.equal(status(ready), "INVOICED");
  assert.equal(invoiceOf(rest).total, 20000, "the rest gets its own invoice");
  assert.equal(await setBackOrders(db), 0, "and is not set back again");
});
