// Production orders: one test per defect of the audit of 2026-12-24
// (docs/bugs/BUG-2026-12-24-896.md and the ones after it).
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Hono } from "hono";
import {
  all, ARM, arms, balance, cardIds, count, create, frames, make, need, ok, one, order, patch, poOf, punchIn, report, rid, spare, status, stockIn,
  t, webbing,
} from "./_work-order-db.mjs";
import { buildProductionRebuild } from "../src/api/routes/_shared/production-builder.ts";
import { buildWebhookHmacPayload } from "../src/api/lib/sheets-sync.ts";
import { freshReads } from "../src/api/lib/db-reads.ts";
import { openOrdersHolding } from "../src/api/lib/work-order-tables.ts";
import salesOrders from "../src/api/routes/sales-orders.ts";
import consignmentOrders from "../src/api/routes/consignment-orders.ts";

// --- 1: an order edit may not rebuild cards that are on a production order ----
const rebuild = (db) =>
  buildProductionRebuild(db, {
    id: "a", sourceType: "SO", companyOrderId: "SO-a", companyOrderDate: "2026-12-01", customerPOId: "", reference: "", customerName: "C",
    customerState: "", hookkaExpectedDD: "", customerDeliveryDate: "",
  }, [{
    lineNo: 1, productId: "p", productCode: ARM.code, productName: "x", itemCategory: "SOFA", sizeCode: "28", sizeLabel: "28", fabricCode: "BF-9",
    quantity: 1, gapInches: 0, divanHeightInches: 0, legHeightInches: 0, specialOrder: "", notes: "", repairScope: null,
  }]);

t("the rebuild itself refuses to replace cards on an open production order", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 1);
  assert.deepEqual(await openOrdersHolding(db, { salesOrderId: "a" }), [{ id: doc.id, orderNo: doc.orderNo, jobCardIds: cardIds(doc, false) }]);
  const before = all(db, "SELECT * FROM job_cards ORDER BY id");
  await assert.rejects(async () => db.batch((await rebuild(db)).statements));
  assert.deepEqual(all(db, "SELECT * FROM job_cards ORDER BY id"), before, "nothing changed");
  ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.deepEqual(await openOrdersHolding(db, { salesOrderId: "a" }), []);
  await db.batch((await rebuild(db)).statements);
  assert.equal(count(db, "production_orders WHERE fabric_code = 'BF-9'"), 1, "after the cancel the edit goes through");
});

/** The two edit routes on a database that answers just enough to reach the check. */
function editDb(kind, held) {
  const head = {
    id: "x", orgId: "hookka", status: "CONFIRMED", companySOId: "SO-1", companyCOId: "CO-1", companySODate: "2026-12-01", companyCODate: "2026-12-01",
    customerId: "c", customerName: "Test", customerState: "Selangor", reference: "", customerPOId: "", subtotalSen: 0, totalSen: 0,
  };
  const line = {
    id: "i1", lineNo: 1, productId: null, productCode: "SB03", productName: "SANDBACK 03", itemCategory: "ACCESSORY", sizeCode: null, sizeLabel: null,
    fabricCode: null, quantity: 1, basePriceSen: 1000, unitPriceSen: 1000, notes: null, salesOrderId: "x", consignmentOrderId: "x",
  };
  const batches = [];
  const prepare = (sql) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const rows = () =>
      /FROM work_order_cards w JOIN work_orders o/.test(s) ? held.map((order_no) => ({ id: "wo-4", order_no, job_card_id: "jc-1" }))
      : new RegExp(`FROM ${kind.slice(0, -1)}_items WHERE`).test(s) ? [line]
      : new RegExp(`FROM ${kind} WHERE id`).test(s) ? [head]
      : [];
    const st = {
      sql: s, bind: () => st, first: async () => rows()[0] ?? null, all: async () => ({ results: rows() }), run: async () => ({ meta: { changes: 1 } }), rows,
    };
    return st;
  };
  return {
    prepare, batches,
    batch: async (l) => { batches.push(l.map((x) => x.sql)); return l.map((x) => ({ results: x.rows(), meta: { changes: 1 } })); },
    line,
  };
}
for (const [kind, route] of [["sales_orders", salesOrders], ["consignment_orders", consignmentOrders]]) {
  const put = async (held, patch) => {
    const db = editDb(kind, held);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "u1"); await next(); });
    app.route("/", route);
    const res = await app.request("/x", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ items: [{ ...db.line, ...patch }] }) });
    return { status: res.status, body: await res.json(), writes: db.batches.flat().filter((s) => !/^SELECT/i.test(s)) };
  };
  test(`${kind}: a quantity change is refused by name while the pieces are on a production order; a price change saves`, async () => {
    const no = await put(["PRD-2612-004"], { quantity: 3 });
    assert.deepEqual([no.status, no.body.code], [409, "ON_PRODUCTION_ORDER"], JSON.stringify(no.body));
    assert.match(no.body.error, /Take them off that production order/);
    assert.match(no.body.error, /PRD-2612-004/);
    assert.deepEqual(no.body.held, [{ id: "wo-4", orderNo: "PRD-2612-004", jobCardIds: ["jc-1"] }]);
    assert.deepEqual(no.writes, [], "refused before anything is written");
    const price = await put(["PRD-2612-004"], { basePriceSen: 2000, unitPriceSen: 2000 });
    assert.equal(price.status, 200, JSON.stringify(price.body));
    assert.ok(!price.writes.some((s) => /^DELETE FROM (production_orders|job_cards)/i.test(s)), "production is left alone");
    const free = await put([], { quantity: 3 });
    assert.equal(free.status, 200, JSON.stringify(free.body));
    assert.ok(free.writes.some((s) => /^DELETE FROM production_orders/i.test(s)), "without a production order it rebuilds as before");
  });
}

// --- 2 and 3: stock goes to whoever waits, customers first --------------------
t("stock put in by hand goes to the earliest delivery at once", async (db, call) => {
  const [late] = await order(db, "late", "2027-03-01", [ARM]);
  const [soon] = await order(db, "soon", "2027-01-01", [ARM]);
  await stockIn(call, "FRAMING", 1);
  assert.deepEqual([arms(db, soon, "FRAMING").status, arms(db, late, "FRAMING").status, spare(db)], ["COMPLETED", "WAITING", 0]);
  assert.deepEqual(await balance(db), []);
});

t("a piece given back by an undo goes to the next order, never back to the same one", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  await stockIn(call, "FRAMING", 1);
  const [b] = await order(db, "b", "2027-02-01", [ARM]);
  ok(await patch(call, db, arms(db, a, "FRAMING").id, "WAITING"));
  assert.deepEqual([arms(db, a, "FRAMING").status, arms(db, b, "FRAMING").status, spare(db)], ["WAITING", "COMPLETED", 0]);
  ok(await patch(call, db, arms(db, b, "FRAMING").id, "WAITING"));
  assert.deepEqual([arms(db, a, "FRAMING").status, arms(db, b, "FRAMING").status], ["COMPLETED", "WAITING"]);
  assert.deepEqual(await balance(db), []);
});

t("opening an order with extras: a waiting customer gets the stocked frame before the extra piece", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  db.raw.prepare("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'a'").run();
  await stockIn(call, "FRAMING", 1);
  assert.equal(spare(db), 1, "nobody can take it while the order is on hold");
  db.raw.prepare("UPDATE sales_orders SET status = 'CONFIRMED' WHERE id = 'a'").run();
  const doc = await make(call, "WEBBING", 2);
  const [x] = cardIds(doc, true);
  assert.deepEqual([arms(db, a, "FRAMING").status, arms(db, poOf(db, x), "FRAMING").status, spare(db)], ["COMPLETED", "WAITING", 0]);
  assert.deepEqual(await balance(db), []);
});

// --- 4: cancelling keeps what was already made ---------------------------------
t("cancelling an extra piece keeps its finished frame, once, and offers it", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 2);
  const [x] = cardIds(doc, true);
  for (const d of ["WOOD_CUT", "FRAMING"]) ok(await patch(call, db, arms(db, poOf(db, x), d).id, "COMPLETED"));
  ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.equal(arms(db, a, "FRAMING").status, "COMPLETED", "the customer order that became free takes it");
  assert.deepEqual([spare(db), count(db, "spare_wip_moves WHERE kind = 'IN'")], [0, 1], "the frame once, its wood cut not again");
  assert.deepEqual(await balance(db), []);
  await call("PATCH", `/api/production-orders/${poOf(db, x)}`, { status: "PENDING" });
  assert.equal(one(db, "SELECT status FROM production_orders WHERE id = ?", poOf(db, x)).status, "CANCELLED");
  const back = await call("POST", `/api/production-orders/${poOf(db, x)}/uncancel`, {});
  assert.equal(back.status, 409, "its frame is in stock now, so the piece cannot be reopened");
});

t("cancelling a customer's own production order books nothing into stock", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  ok(await patch(call, db, arms(db, a, "WOOD_CUT").id, "COMPLETED"));
  ok(await call("POST", `/api/production-orders/${a}/cancel`, {}));
  assert.equal(count(db, "spare_wip_moves"), 0);
});

// --- 5: the Google Sheet follows the same rules --------------------------------
async function sheet(call, jobCardId, date) {
  const b = { jobCardId, timestamp: Date.now(), completionDate: date, pic1Name: date ? "Ali" : "", pic2Name: null };
  return call("POST", "/sheets/apps-script-webhook", { ...b, signature: createHmac("sha256", "k").update(buildWebhookHmacPayload(b)).digest("hex") });
}
t("the sheet books a finished extra piece in, and cannot clear one that is used", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WOOD_CUT", 3, { markSent: true });
  const [x, y] = cardIds(doc, true);
  assert.equal((await sheet(call, x, "2026-12-24")).status, 200);
  assert.equal(spare(db), 0, "wood cut fits both arms: the order's right arm, not on this order, took it");
  const no = await sheet(call, x, null);
  assert.deepEqual([no.status, no.body.code], [409, "STOCK_PIECE_USED"]);
  assert.match(no.body.error, /SO-a-01/);
  assert.equal(status(db, x), "COMPLETED");
  assert.equal((await sheet(call, y, "2026-12-24")).status, 200);
  assert.equal(spare(db), 1);
  assert.equal((await sheet(call, y, null)).status, 200);
  assert.deepEqual([status(db, y), spare(db)], ["WAITING", 0], "not used yet: it comes out of stock again");
  assert.deepEqual(await balance(db), []);
});

// --- 6: send, when the cards are on an order that was not sent -----------------
t("create and send: an open order that already has the cards is sent too, once, and named", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  await order(db, "b", "2027-01-02", [ARM]);
  const first = await make(call, "WEBBING", 2);
  const card = arms(db, a, "WEBBING").id;
  const body = { requestId: "s1", source: "SCHEDULE", dept: "WEBBING", markSent: true, lines: [{ jobCardIds: [card] }] };
  for (let i = 0; i < 2; i++) {
    const out = ok(await call("POST", "/api/work-orders", body));
    assert.equal(out.id, null);
    assert.deepEqual(out.skipped.map((s) => s.orderNo), [first.orderNo]);
    if (i === 0) assert.deepEqual(out.alsoSent, [first.orderNo]);
  }
  const now = ok(await call("GET", `/api/work-orders/${first.id}`));
  assert.deepEqual([now.status, now.sentByName], ["SENT", "Office"]);
  assert.equal(count(db, "job_cards WHERE department_code = 'WEBBING' AND distributed_at IS NOT NULL"), 2, "the whole order, not only that card");
  assert.equal(count(db, "audit_events WHERE action = 'send'"), 1);
  assert.equal(count(db, "work_orders"), 1);
});

// --- 7: a report that ran out of time ------------------------------------------
t("out of time: the answer says how much is left, and the rest goes on with a new requestId", async (db, call) => {
  for (let i = 1; i <= 3; i++) await order(db, `o${i}`, `2027-01-0${i}`, [ARM]);
  const doc = await make(call, "WOOD_CUT", 3);
  punchIn(db, "w1", "WOOD_CUT");
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  db.beforeBatch = () => { skew = 21_000; }; // the first save takes longer than the limit
  let first;
  try {
    first = ok(await report(call, doc, "r1", [{ lineNo: 1, qty: 3 }]));
  } finally {
    Date.now = real;
  }
  if (first.more) assert.deepEqual(first.remaining, [{ lineNo: 1, qty: 3 - first.completed }]);
  assert.deepEqual(first.refused, []);
  if (first.more) ok(await report(call, doc, "r2", first.remaining));
  assert.equal(count(db, "job_cards WHERE department_code = 'WOOD_CUT' AND wip_label LIKE '%Left Arm%' AND status = 'COMPLETED'"), 3);
});

// --- 8: an undone card can be counted again at once ----------------------------
t("a card undone in the office can be counted again straight away", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WOOD_CUT", 1);
  punchIn(db, "w1", "WOOD_CUT");
  assert.equal(ok(await report(call, doc, "x1", [{ lineNo: 1, qty: 1 }])).completed, 1);
  ok(await patch(call, db, arms(db, a, "WOOD_CUT").id, "WAITING"));
  assert.deepEqual(ok(await report(call, doc, "x2", [{ lineNo: 1, qty: 1 }])), { completed: 1, refused: [], more: false, remaining: [] });
});

// --- 9 and A: what the header and the lines tell -------------------------------
t("the header gives the due date and who sent and cancelled; the lines give the special order", async (db, call) => {
  await order(db, "a", "2027-01-01", [{ ...ARM, special: "5568 Backrest" }]);
  await order(db, "b", "2027-01-02", [ARM]);
  const rows = (await call("GET", "/api/work-orders/need?dept=WEBBING")).body.data.filter((r) => r.partName === "Left Arm");
  assert.ok(rows.every((r) => typeof r.special === "string"));
  const doc = ok(await create(call, { dept: "WEBBING", markSent: true, dueDate: "2026-12-30", lines: rows.map((r) => ({ needKey: r.key, qty: 1 })) }));
  const now = ok(await call("GET", `/api/work-orders/${doc.id}`));
  assert.deepEqual([now.dueDate, now.sentByName, now.cancelledAt, now.cancelledByName], ["2026-12-30", "Office", null, ""]);
  assert.deepEqual(now.lines.map((l) => l.special).sort(), rows.map((r) => r.special).sort());
  const off = ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.ok(off.cancelledAt);
  assert.equal(off.cancelledByName, "Office");
});

// --- 11: nothing left to cancel ------------------------------------------------
t("a finished order cannot be cancelled, in bulk neither", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WOOD_CUT", 1);
  ok(await patch(call, db, arms(db, a, "WOOD_CUT").id, "COMPLETED"));
  assert.equal((await call("POST", `/api/work-orders/${doc.id}/cancel`, {})).status, 409);
  const bulk = ok(await call("POST", "/api/work-orders/bulk", { action: "cancel", ids: [doc.id] }));
  assert.deepEqual([bulk.done, bulk.failed.map((f) => f.orderNo)], [[], [doc.orderNo]]);
  assert.equal(ok(await call("GET", `/api/work-orders/${doc.id}`)).status, "DONE");
});

// --- 12: C29, the database proxy answers a plain read from a minute ago --------
t("right after opening an order every screen shows it, also behind the query cache", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  // Like Hyperdrive: a SELECT outside a transaction is answered from its first result.
  const cache = new Map();
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const wrap = (st, args) => new Proxy(st, {
      get(target, k) {
        if (k === "bind") return (...a) => wrap(target.bind(...a), a);
        if (k !== "all" && k !== "first") return target[k];
        return async () => {
          const key = JSON.stringify([k, sql, args]);
          if (!cache.has(key)) cache.set(key, await target[k]());
          return cache.get(key);
        };
      },
    });
    return wrap(prepare(sql), []);
  };
  assert.equal((await need(call, "WEBBING")).toMakeQty, 1);
  assert.equal((await call("GET", "/api/work-orders")).body.total, 0);
  const doc = await make(call, "WEBBING", 2);
  const row = await need(call, "WEBBING");
  assert.deepEqual([row.toMakeQty, row.onOrderQty], [0, 2]);
  assert.equal((await call("GET", "/api/work-orders")).body.total, 1);
  assert.equal(ok(await call("POST", `/api/work-orders/${doc.id}/send`, {})).status, "SENT");
  assert.equal(ok(await call("GET", `/api/work-orders/${doc.id}`)).status, "SENT");
  ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.equal((await need(call, "WEBBING")).toMakeQty, 1);
});

test("freshReads: reads started together share a transaction, and one bad read does not fail the others", async () => {
  const sizes = [];
  const st = (sql) => ({ sql, bind: () => st(sql) });
  const db = {
    prepare: st,
    batch: async (l) => {
      sizes.push(l.length);
      if (l.some((s) => s.sql === "bad")) throw new Error("bad");
      return l.map((s) => ({ results: [{ v: s.sql }] }));
    },
  };
  const f = freshReads(db);
  assert.equal(freshReads(f), f);
  const [a, b] = await Promise.all([f.prepare("one").all(), f.prepare("two").bind(1).first()]);
  assert.deepEqual([a.results, b, sizes], [[{ v: "one" }], { v: "two" }, [2]]);
  const out = await Promise.allSettled([f.prepare("bad").all(), f.prepare("three").first()]);
  assert.deepEqual(out.map((x) => x.status), ["rejected", "fulfilled"]);
});
