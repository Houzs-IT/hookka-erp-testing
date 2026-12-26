// POST /api/delivery-orders/:id/revive — a wrongly cancelled DO comes back as
// a draft under the same number (owner 2026-12-26). These tests RUN the routes
// over an in-memory database (tests/_do-cycle-db.mjs): the goods must leave the
// batch and be costed exactly once however often the DO goes round.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import { loadOverdueLocks, overdueLockBody } from "../src/api/lib/overdue-lock.ts";

const T = "2026-01-01T00:00:00.000Z";
const DO_ROW = {
  id: "do1", doNo: "DO-1", salesOrderId: "so1", customerId: "c1", customerName: "Customer One",
  hubId: "h1", hubName: "North", status: "DRAFT", overdue: "PENDING", created_at: T, updated_at: T,
};
const fixture = () => ({
  customers: [
    { id: "c1", code: "C1", name: "Customer One", email: "one@example.com", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 },
    { id: "c2", code: "C2", name: "Customer Two", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 },
  ],
  products: [{ id: "p-bed", code: "BED", name: "Bed" }],
  sales_orders: [{ id: "so1", companySOId: "SO-1", customerId: "c1", customerName: "Customer One", hubId: "h1", hubName: "North", status: "READY_TO_SHIP", created_at: T }],
  sales_order_items: [{ id: "soi1", salesOrderId: "so1", lineNo: 1, productCode: "BED", quantity: 4, unitPriceSen: 50000, lineTotalSen: 200000 }],
  production_orders: [{ id: "po1", poNo: "SO-1-01", salesOrderId: "so1", salesOrderNo: "SO-1", companySOId: "SO-1", lineNo: 1, quantity: 4, status: "COMPLETED", productCode: "BED", productName: "Bed" }],
  delivery_orders: [{ ...DO_ROW }],
  delivery_order_items: [{ id: "i1", deliveryOrderId: "do1", productionOrderId: "po1", poNo: "SO-1-01", salesOrderNo: "SO-1", productCode: "BED", productName: "Bed", quantity: 4 }],
  fg_units: [1, 2, 3, 4].map((n) => ({ id: `u${n}`, poId: "po1", poNo: "SO-1-01", status: "PENDING", productCode: "BED" })),
  fg_batches: [{ id: "b1", productId: "p-bed", productionOrderId: "po1", completedDate: "2026-01-01", originalQty: 10, remainingQty: 10, unitCostSen: 30000 }],
});
// The same DO, already cancelled before it was ever sent.
const cancelled = (change = () => {}) => {
  const rows = fixture();
  rows.delivery_orders[0] = { ...rows.delivery_orders[0], status: "CANCELLED", overdue: "CANCELLED" };
  change(rows);
  return doApp(rows);
};

const row = (a) => a.one("SELECT * FROM delivery_orders WHERE id = 'do1'");
const batchQty = (a) => a.one("SELECT remainingQty AS q FROM fg_batches WHERE id = 'b1'").q;
const cost = (a) => ({
  rows: a.all("SELECT refType, direction, qty, unitCostSen FROM cost_ledger ORDER BY rowid").map((r) => `${r.refType} ${r.direction} ${r.qty} @ ${r.unitCostSen}`),
  netSen: a.one("SELECT COALESCE(SUM(CASE WHEN direction = 'IN' THEN -totalCostSen ELSE totalCostSen END), 0) AS n FROM cost_ledger").n,
});
const history = (a) => a.all("SELECT action, afterJson FROM audit_events WHERE resource = 'delivery-orders' ORDER BY rowid").map((r) => `${r.action} ${JSON.parse(r.afterJson).status}`);
const ok = (res) => assert.equal(res.status, 200, JSON.stringify(res.body));
const refused = (a, res, words) => {
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error, words);
  assert.equal(row(a).status, "CANCELLED", "the DO stays cancelled");
  assert.deepEqual(history(a), [], "nothing is written to the history");
};
const until = async (done) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), "timed out");
};
// Two requests that both read the DO before either one writes it.
async function together(a, first, second) {
  let open;
  const gate = new Promise((r) => { open = r; });
  let waiting = 0;
  a.hooks.beforeBatch = async (sqls) => {
    if (!sqls.some((s) => /UPDATE delivery_orders\s+SET/.test(s))) return;
    waiting += 1;
    await gate;
  };
  const one = first();
  await until(() => waiting === 1);
  await new Promise((r) => setTimeout(r, 5));
  const two = second();
  await until(() => waiting === 2);
  open();
  const out = await Promise.all([one, two]);
  a.hooks.beforeBatch = null;
  return out;
}

test("deliver, cancel, revive, dispatch, deliver, reverse, cancel: stock and cost stay right all the way", needsSqlite, async () => {
  const a = doApp(fixture());
  const pod = { receiverName: "Receiver", signatureDataUrl: "data:,x", deliveredAt: T };

  ok(await a.call("PUT", "do1", { status: "LOADED" }));
  assert.equal(batchQty(a), 10, "dispatch does not touch the batch");
  assert.ok(row(a).dispatchedAt);
  assert.ok(row(a).dispatchEmailAt, "the dispatch email went out");

  // Delivered with issues: no invoice yet, so it can be cancelled straight away.
  ok(await a.call("PUT", "do1", { status: "DELIVERED", deliveryIncomplete: true, proofOfDelivery: pod }));
  assert.equal(batchQty(a), 6);
  assert.deepEqual(cost(a), { rows: ["DELIVERY_ORDER OUT 4 @ 30000"], netSen: 120000 });
  assert.equal(row(a).delivery_incomplete, 1);
  assert.equal(row(a).overdue, "COMPLETED");
  assert.equal(JSON.parse(row(a).proofOfDelivery).receiverName, "Receiver");
  a.exec("UPDATE delivery_orders SET deliveredEmailAt = '2026-01-02T00:00:00.000Z'");

  ok(await a.call("PUT", "do1", { status: "CANCELLED" }));
  assert.equal(batchQty(a), 10);
  assert.equal(cost(a).netSen, 0);
  assert.equal(cost(a).rows.at(-1), "DELIVERY_ORDER_CANCEL IN 4 @ 30000");
  a.exec("UPDATE sales_orders SET hookkaDeliveryOrder = NULL");

  ok(await a.call("POST", "do1/revive"));
  const draft = row(a);
  assert.deepEqual(
    [draft.doNo, draft.status, draft.overdue, draft.dispatchedAt, draft.deliveredAt, draft.delivery_incomplete, draft.dispatchEmailAt, draft.deliveredEmailAt],
    ["DO-1", "DRAFT", "PENDING", null, null, 0, null, null],
  );
  const kept = JSON.parse(draft.proofOfDelivery);
  assert.equal(kept.receiverName, undefined, "no current proof of delivery on a draft");
  assert.equal(kept.earlierAttempts.length, 1);
  assert.equal(kept.earlierAttempts[0].receiverName, "Receiver");
  assert.equal(a.one("SELECT hookkaDeliveryOrder AS n FROM sales_orders").n, "DO-1");
  assert.equal(batchQty(a), 10, "reviving moves no stock");
  assert.equal(cost(a).rows.length, 2, "reviving books no cost");
  assert.deepEqual(history(a), ["revive DRAFT"]);

  ok(await a.call("PUT", "do1", { status: "LOADED" }));
  assert.ok(row(a).dispatchedAt);
  assert.ok(row(a).dispatchEmailAt, "the customer is told about the new dispatch");

  ok(await a.call("PUT", "do1", { status: "DELIVERED" }));
  assert.equal(batchQty(a), 6, "the second delivery takes the goods out again");
  assert.equal(cost(a).netSen, 120000, "and is costed once");
  assert.equal(cost(a).rows.at(-1), "DELIVERY_ORDER OUT 4 @ 30000");
  assert.deepEqual(a.all("SELECT status, totalSen FROM invoices").map((r) => ({ ...r })), [{ status: "SENT", totalSen: 200000 }]);

  ok(await a.call("POST", "do1/reverse-to-dispatched"));
  assert.equal(row(a).status, "LOADED");
  assert.equal(row(a).deliveredAt, null);
  assert.equal(batchQty(a), 10);
  assert.equal(cost(a).netSen, 0);
  assert.equal(a.one("SELECT status FROM invoices").status, "CANCELLED");

  ok(await a.call("PUT", "do1", { status: "CANCELLED" }));
  assert.equal(batchQty(a), 10, "goods the reverse gave back are not given back again");
  assert.equal(cost(a).netSen, 0);
  assert.equal(cost(a).rows.length, 4);

  // Once more round, to be sure nothing is only-once.
  ok(await a.call("POST", "do1/revive"));
  ok(await a.call("PUT", "do1", { status: "LOADED" }));
  ok(await a.call("PUT", "do1", { status: "DELIVERED", deliveryIncomplete: true }));
  assert.equal(batchQty(a), 6);
  assert.equal(cost(a).netSen, 120000);
  ok(await a.call("PUT", "do1", { status: "CANCELLED" }));
  assert.equal(batchQty(a), 10);
  assert.equal(cost(a).netSen, 0);
  assert.deepEqual(history(a), ["revive DRAFT", "update LOADED", "revive DRAFT"]);
  assert.equal(JSON.parse(row(a).proofOfDelivery).earlierAttempts.length, 1);
});

test("a batch re-costed between two deliveries is given back at the cost of the second", needsSqlite, async () => {
  const a = doApp(fixture());
  const deliver = async () => {
    ok(await a.call("PUT", "do1", { status: "LOADED" }));
    ok(await a.call("PUT", "do1", { status: "DELIVERED", deliveryIncomplete: true }));
  };
  await deliver();
  ok(await a.call("PUT", "do1", { status: "CANCELLED" }));
  ok(await a.call("POST", "do1/revive"));
  a.exec("UPDATE fg_batches SET unitCostSen = 32000");
  await deliver();
  ok(await a.call("PUT", "do1", { status: "CANCELLED" }));
  assert.equal(batchQty(a), 10);
  assert.deepEqual(cost(a), {
    rows: ["DELIVERY_ORDER OUT 4 @ 30000", "DELIVERY_ORDER_CANCEL IN 4 @ 30000", "DELIVERY_ORDER OUT 4 @ 32000", "DELIVERY_ORDER_CANCEL IN 4 @ 32000"],
    netSen: 0,
  });
});

test("two cancels at once give the goods back once", needsSqlite, async () => {
  const a = doApp(fixture());
  ok(await a.call("PUT", "do1", { status: "LOADED" }));
  ok(await a.call("PUT", "do1", { status: "DELIVERED", deliveryIncomplete: true }));
  const cancel = () => a.call("PUT", "do1", { status: "CANCELLED" });
  const res = await together(a, cancel, cancel);
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], JSON.stringify(res.map((r) => r.body.error)));
  assert.equal(batchQty(a), 10);
  assert.deepEqual(cost(a).rows, ["DELIVERY_ORDER OUT 4 @ 30000", "DELIVERY_ORDER_CANCEL IN 4 @ 30000"]);
});

test("two revives at once: one wins, one is told, one line of history", needsSqlite, async () => {
  const a = cancelled();
  const revive = () => a.call("POST", "do1/revive");
  const res = await together(a, revive, revive);
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409]);
  const lost = res.find((r) => r.status === 409).body;
  assert.equal(lost.code, "status_changed");
  assert.doesNotMatch(lost.error, /DRAFT|CANCELLED/, "plain words, not codes");
  assert.doesNotMatch(lost.error, /another delivery order/);
  assert.deepEqual(history(a), ["revive DRAFT"]);
  // A third press, later.
  const again = await revive();
  assert.equal(again.status, 409);
  assert.match(again.body.error, /Only a cancelled delivery order can be revived\. DO-1 is Pending Dispatch\./);
});

test("refused when the DO no longer matches its orders", needsSqlite, async (t) => {
  const cases = [
    ["the order moved to another customer", (r) => Object.assign(r.sales_orders[0], { customerId: "c2", customerName: "Customer Two" }), /addressed to Customer One, but sales order SO-1 is now for Customer Two/],
    ["the order moved to another branch", (r) => Object.assign(r.sales_orders[0], { hubId: "h2", hubName: "South" }), /addressed to the branch North, but sales order SO-1 now goes to South/],
    ["the sales order is cancelled", (r) => Object.assign(r.sales_orders[0], { status: "CANCELLED" }), /sales order SO-1 is cancelled/],
    ["the production order is cancelled", (r) => Object.assign(r.production_orders[0], { status: "CANCELLED" }), /production order SO-1-01 is cancelled/],
    ["the production order went back to stock", (r) => {
      r.sales_orders.push({ id: "st1", companySOId: "STK-1", customerId: "c1", hubId: "h1", status: "CONFIRMED", isStock: 1 });
      Object.assign(r.production_orders[0], { salesOrderId: "st1", salesOrderNo: "STK-1", companySOId: "STK-1" });
    }, /went back to stock/],
    ["the production order is on a consignment order", (r) => Object.assign(r.production_orders[0], { consignmentOrderId: "co1", salesOrderId: null }), /belongs to a consignment order/],
    ["the goods were given to another sales order", (r) => {
      r.sales_orders.push({ id: "so2", companySOId: "SO-2", customerId: "c1", customerName: "Customer One", hubId: "h1", status: "READY_TO_SHIP", isStock: 0 });
      Object.assign(r.production_orders[0], { salesOrderId: "so2", salesOrderNo: "SO-2", companySOId: "SO-2" });
    }, /now belongs to sales order SO-2, not SO-1/],
    ["a service order moved to another customer", (r) => {
      r.delivery_orders[0].salesOrderId = null;
      r.service_orders = [{ id: "sv1", hubId: "h1", customerId: "c2", customerName: "Customer Two" }];
      Object.assign(r.production_orders[0], { salesOrderId: null, salesOrderNo: null, companySOId: null, serviceOrderId: "sv1" });
    }, /its service order is now for Customer Two/],
  ];
  for (const [name, change, words] of cases) {
    await t.test(name, async () => {
      const a = cancelled(change);
      refused(a, await a.call("POST", "do1/revive"), words);
    });
  }
});

test("an order on hold does not stop a revive", needsSqlite, async () => {
  const a = cancelled((r) => Object.assign(r.sales_orders[0], { status: "ON_HOLD" }));
  ok(await a.call("POST", "do1/revive"));
});

test("a customer locked for overdue payment: the same refusal as creating a DO", needsSqlite, async () => {
  const a = cancelled((r) => {
    r.invoices = [{ id: "inv9", invoiceNo: "INV-9", customerId: "c1", invoiceDate: "2026-01-05", totalSen: 100000, paidAmount: 0, status: "SENT" }];
  });
  const res = await a.call("POST", "do1/revive");
  refused(a, res, /INV-9/);
  assert.equal(res.body.code, "PAYMENT_OVERDUE");
  assert.deepEqual(res.body, overdueLockBody("Customer One", (await loadOverdueLocks(a.DB, ["c1"])).get("c1")));
  // Paid: the next press goes through.
  a.exec("UPDATE invoices SET status = 'PAID', paidAmount = totalSen");
  ok(await a.call("POST", "do1/revive"));
});

const claim = (a) => {
  a.insert("delivery_orders", { ...DO_ROW, id: "do2", doNo: "DO-2", status: "DRAFT" });
  a.insert("delivery_order_items", { id: "i2", deliveryOrderId: "do2", productionOrderId: "po1", quantity: 4 });
};

test("goods already on another DO: refused by name, also when it happens in between", needsSqlite, async () => {
  const before = cancelled();
  claim(before);
  refused(before, await before.call("POST", "do1/revive"), /SO-1-01 → DO-2/);

  const race = cancelled();
  race.hooks.beforeBatch = async () => { race.hooks.beforeBatch = null; claim(race); };
  refused(race, await race.call("POST", "do1/revive"), /SO-1-01 → DO-2/);
});

test("any other database fault is not dressed up as another DO's claim", needsSqlite, async () => {
  const a = cancelled();
  a.hooks.beforeBatch = async () => { throw new Error("connection lost"); };
  const res = await a.call("POST", "do1/revive");
  assert.equal(res.status, 500);
  assert.match(res.body.error, /connection lost/);
  assert.equal(row(a).status, "CANCELLED");
  assert.deepEqual(history(a), []);
});

test("the list, the DO page and the phone offer the same action in the same words", () => {
  const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
  const list = read("pages/delivery/index.tsx");
  const page = read("pages/delivery/detail.tsx");
  const phone = read("pages/m/screens/delivery/DeliveryDetailPhone.tsx");
  for (const [name, src] of Object.entries({ list, page, phone })) {
    for (const word of ["REVIVE_DO_LABEL", "reviveDoTitle(", "reviveDoDone("]) assert.ok(src.includes(word), `${name} uses ${word}`);
  }
  for (const src of [list, page, read("pages/m/screens/delivery/actions.ts")]) {
    assert.match(src, /\/revive`/);
    assert.match(src, /expect: \{ status: "DRAFT" \}/);
  }
  assert.match(list, /disabled: row\.status !== "CANCELLED"/);
  assert.match(page, /order\.status === "CANCELLED" && \(/);
  assert.doesNotMatch(phone, /Terminal status/);
  assert.doesNotMatch(read("api/lib/howto/screens-sales.ts"), /free for a new DO\. Cannot be undone/);
});
