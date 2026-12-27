// Production orders (PRD-YYMM-NNN) through the real endpoints and the real scan
// completion, on a real SQL engine. Rules: docs/PRODUCTION-ORDER-MODULE.md.

import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite } from "./_spare-wip-db.mjs";
import {
  all, appFor, ARM, arms, balance, cardIds, count, create, frames, make, need, ok, one, order, patch, poOf, punchIn, rid, spare, status, t, T1, T2,
  webbing,
} from "./_work-order-db.mjs";
import { formatWorkOrderCode, parseWorkOrderCode, splitWorkOrderCode, STOCK_DEPTS } from "../src/lib/work-order-code.ts";
import { attachCustomerSO, fetchPO } from "../src/api/routes/production-orders/_helpers.ts";
import { traceSpareUses } from "../src/api/lib/work-order-stock.ts";

// --- what goes on an order ---------------------------------------------------
t("10 needed, 30 ordered: the 10 order cards, earliest delivery first, and 20 extras", async (db, call) => {
  for (let i = 1; i <= 10; i++) await order(db, `o${i}`, `2027-01-${String(20 - i).padStart(2, "0")}`, [ARM]);
  assert.deepEqual([(await need(call, "WEBBING")).needQty, (await need(call, "WEBBING")).toMakeQty], [10, 10]);
  const doc = await make(call, "WEBBING", 30);
  assert.match(doc.orderNo, /^PRD-\d{4}-001$/);
  assert.deepEqual([doc.qty, doc.stockQty, doc.status, doc.lines.length], [30, 20, "OPEN", 1]);
  assert.deepEqual([doc.lines[0].forOrdersQty, doc.lines[0].stockQty], [10, 20]);
  const own = doc.lines[0].cards.filter((c) => !c.isStock).map((c) => c.due);
  assert.deepEqual(own, [...own].sort());
  assert.equal(count(db, "production_orders WHERE is_stock = 1"), 20, "one production order per extra piece");
  assert.deepEqual(
    all(db, "SELECT DISTINCT department_code AS d FROM job_cards WHERE production_order_id IN (SELECT id FROM production_orders WHERE is_stock = 1) ORDER BY d").map((r) => r.d),
    ["FRAMING", "WEBBING", "WOOD_CUT"], "only that part, only up to the department ordered",
  );
  const after = await need(call, "WEBBING");
  assert.deepEqual([after.needQty, after.onOrderQty, after.toMakeQty], [10, 30, 0]);
  assert.ok(after.orders.every((o) => o.status === "ON_ORDER"));
  assert.equal((await need(call, "WOOD_CUT")).needQty, 30, "the earlier steps of the extras are work too");
});

t("materials: what the open cards still need, and nothing is blocked by a shortage", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  db.raw.exec("UPDATE raw_materials SET balance_qty = 5 WHERE id = 'rm1'");
  const doc = await make(call, "WEBBING", 10);
  assert.equal(doc.materialsError, undefined);
  assert.deepEqual(doc.materials.map((m) => ({ ...m })), [{
    code: "WEB", description: "Elastic webbing", uom: "MTR", needed: 20, stock: 5, onPurchaseOrder: 7, short: 8, status: "SHORT",
  }]);
});

t("part of what is needed: the earliest delivery dates go first", async (db, call) => {
  await order(db, "late", "2027-03-01", [ARM]);
  await order(db, "soon", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 1);
  const log = one(db, "SELECT * FROM audit_events WHERE resource = 'work-orders'");
  assert.deepEqual([log.action, log.resource_id, JSON.parse(log.after_json).jobCardIds.length], ["create", doc.id, 1]);
  assert.deepEqual(doc.lines[0].cards.map((c) => c.customer), ["Cust soon"]);
  const { sales_order_id } = one(db, "SELECT sales_order_id FROM production_orders WHERE customer_name = 'Cust soon' LIMIT 1");
  assert.ok(sales_order_id);
  assert.deepEqual([doc.lines[0].cards[0].salesOrderId, doc.lines[0].cards[0].consignmentOrderId], [sales_order_id, ""], "the map links by id");
  assert.equal((await need(call, "WEBBING")).toMakeQty, 1);
});

t("a double click, also at the same moment, opens one order; a changed one is refused", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const body = { requestId: "same", source: "MRP", dept: "WEBBING", lines: [{ needKey: (await need(call, "WEBBING")).key, qty: 3, stockQty: 2 }] };
  const [x, y] = await Promise.all([call("POST", "/api/work-orders", body), call("POST", "/api/work-orders", body)]);
  assert.equal(ok(x).orderNo, ok(y).orderNo);
  assert.equal(ok(await call("POST", "/api/work-orders", body)).id, x.body.data.id);
  assert.deepEqual([count(db, "work_orders"), count(db, "production_orders WHERE is_stock = 1")], [1, 2]);
  const other = await call("POST", "/api/work-orders", { ...body, lines: [{ ...body.lines[0], qty: 4 }] });
  assert.equal(other.status, 409);
});

t("two people take the same card: the second save is refused whole, or skips it", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const card = arms(db, po, "WEBBING").id;
  const key = (await need(call, "WEBBING")).key;
  const steal = async () => {
    db.raw.exec("INSERT INTO work_orders VALUES ('x','hookka','PRD-X','1','WEBBING','MANUAL','x','{}','{}',NULL,'2026-12-24',NULL,NULL,NULL,NULL,NULL,NULL)");
    db.raw.prepare("INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, qty, added_status) VALUES ('x', ?, 1, ?, 1, 'WAITING')").run(card, po);
  };
  db.beforeBatch = steal;
  const r = await create(call, { dept: "WEBBING", lines: [{ needKey: key, qty: 3, stockQty: 2 }] });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.deepEqual([count(db, "work_orders"), count(db, "production_orders WHERE is_stock = 1")], [1, 0], "nothing half saved");

  db.raw.exec("DELETE FROM work_orders; DELETE FROM work_order_cards");
  db.beforeBatch = steal;
  const d = ok(await create(call, { dept: "WEBBING", source: "SCHEDULE", lines: [{ jobCardIds: [card] }] }));
  assert.deepEqual([d.id, d.skipped], [null, [{ jobCardId: card, orderNo: "PRD-X" }]]);
});

t("a card finished while the order is being saved is not put on it", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const card = arms(db, po, "WEBBING").id;
  db.beforeBatch = async () => db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE id = ?").run(card);
  const d = ok(await create(call, { dept: "WEBBING", lines: [{ jobCardIds: [card] }] }));
  assert.deepEqual([d.id, d.skipped], [null, [{ jobCardId: card, orderNo: "" }]]);
});

t("printing the same schedule twice opens nothing new and keeps the number", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const [b] = await order(db, "b", "2027-01-02", [ARM]);
  const ca = arms(db, a, "FAB_SEW").id, cb = arms(db, b, "FAB_SEW").id;
  db.raw.prepare("UPDATE job_cards SET distributed_at = 'EARLIER', distributed_by = 'Old' WHERE id = ?").run(ca);
  const first = ok(await create(call, { dept: "FAB_SEW", source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: [ca] }] }));
  assert.deepEqual({ ...one(db, "SELECT distributed_at AS at, distributed_by AS who FROM job_cards WHERE id = ?", ca) }, { at: "EARLIER", who: "Old" }, "an earlier Sent stamp stays");
  const again = ok(await create(call, { dept: "FAB_SEW", source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: [ca] }] }));
  assert.deepEqual([again.id, again.skipped], [null, [{ jobCardId: ca, orderNo: first.orderNo }]]);
  const more = ok(await create(call, { dept: "FAB_SEW", source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: [ca, cb] }] }));
  assert.equal(more.skipped.length, 1);
  assert.equal(one(db, "SELECT distributed_by AS who FROM job_cards WHERE id = ?", cb).who, "Office");
  const numbers = ok(await call("POST", "/api/work-orders/numbers", { jobCardIds: [ca, cb, "nope"] }));
  assert.deepEqual(numbers, {
    [ca]: { id: first.id, orderNo: first.orderNo, barcode: first.barcode }, [cb]: { id: more.id, orderNo: more.orderNo, barcode: more.barcode },
  });
});

t("departments tied to the order refuse extra pieces, and nothing is saved", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  for (const dept of ["FAB_SEW", "UPHOLSTERY"]) {
    const key = (await need(call, dept)).key;
    const r = await create(call, { dept, lines: [{ needKey: key, qty: 2 }] });
    assert.equal(r.status, 400);
    assert.deepEqual([r.body.errors[0].line, r.body.errors[0].field], [1, "qty"]);
    assert.match(r.body.errors[0].message, /belongs to the customer order.*waiting for 1 only/);
    ok(await create(call, { dept, lines: [{ needKey: key, qty: 1 }] }));
  }
  assert.equal(count(db, "production_orders WHERE is_stock = 1"), 0);
});

t("a wrong card, a wrong department and too many extras are line errors", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const key = (await need(call, "WEBBING")).key;
  const r = await create(call, { dept: "WEBBING", lines: [
    { jobCardIds: ["gone"] }, { jobCardIds: [arms(db, po, "FRAMING").id] }, { needKey: key, qty: 0 }, { needKey: "x", qty: 1 }, {}, { needKey: key, qty: 102 },
  ] });
  assert.equal(r.status, 400);
  assert.deepEqual(r.body.errors.map((e) => e.line), [1, 2, 3, 4, 5, 6]);
  assert.equal(count(db, "work_orders"), 0);
});

t("divans of a king bed are made in pairs", async (db, call) => {
  await order(db, "a", "2027-01-01", [{ code: "1003-(K)", divan: 8, gap: 12, leg: 2 }]);
  const row = await need(call, "FRAMING", "Divan");
  assert.equal(row.needQty, 2);
  const odd = await create(call, { dept: "FRAMING", lines: [{ needKey: row.key, qty: 5, stockQty: 3 }] });
  assert.match(odd.body.errors[0].message, /sets of 2/);
  const d = ok(await create(call, { dept: "FRAMING", lines: [{ needKey: row.key, qty: 6, stockQty: 4 }] }));
  const doc = ok(await call("GET", `/api/work-orders/${d.id}`));
  assert.deepEqual([doc.qty, doc.stockQty, count(db, "production_orders WHERE is_stock = 1")], [6, 4, 2]);
});

t("a picked piece takes the waiting orders first, then makes extras; none waiting works too", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const o = (await call("GET", "/adj/spare-options?category=SOFA&model=5531")).body.data;
  const pick = { category: "SOFA", model: "5531", partId: o.parts.find((p) => p.partName === "Left Arm").id, deptCode: "WEBBING" };
  const d = ok(await create(call, { dept: "WEBBING", source: "MANUAL", dueDate: "2027-02-02", lines: [{ pick, qty: 3 }] }));
  const doc = ok(await call("GET", `/api/work-orders/${d.id}`));
  assert.deepEqual([doc.lines.length, doc.qty, doc.stockQty], [1, 3, 2]);
  assert.ok(doc.lines[0].cards.filter((c) => c.isStock).every((c) => c.due === "2027-02-02"));
  const only = ok(await create(call, { dept: "WEBBING", source: "MANUAL", lines: [{ pick: { ...pick, partId: o.parts.find((p) => p.partName === "Right Arm").id }, qty: 1 }] }));
  assert.ok(only.id);
});

// Two planners, the same line. The second one still sees the list from before.
t("two planners order the same line: the second is refused and told the first order", async (db, call) => {
  for (const id of ["a", "b", "c", "d"]) await order(db, id, "2027-01-01", [ARM]);
  const key = (await need(call, "WEBBING")).key;
  const body = { dept: "WEBBING", lines: [{ needKey: key, qty: 4, stockQty: 0 }] };
  const both = await Promise.all([create(call, body), create(call, body)]);
  const won = both.find((r) => r.status === 200), lost = both.find((r) => r.status !== 200);
  assert.ok(won && lost, JSON.stringify(both.map((r) => r.body)));
  const first = ok(won).orderNo;
  assert.equal(lost.body.errors[0].message, `${first} already has some of these pieces: no order is waiting for more. Check the quantity and create again.`);
  // Minutes later, with the old list, and also from a caller that says nothing about stock.
  for (const line of [{ needKey: key, qty: 4, stockQty: 0 }, { needKey: key, qty: 4 }]) {
    const late = await create(call, { dept: "WEBBING", lines: [line] });
    assert.equal(late.status, 400);
    assert.match(late.body.errors[0].message, new RegExp(`^${first} already has`));
  }
  assert.deepEqual([count(db, "work_orders"), count(db, "production_orders WHERE is_stock = 1")], [1, 0], "no extra pieces");
  // The first order's pieces are finished, so nothing holds the line any more: still refused.
  db.raw.exec("UPDATE job_cards SET status = 'COMPLETED' WHERE id IN (SELECT job_card_id FROM work_order_cards)");
  await order(db, "e", "2027-01-01", [ARM]); // a new order keeps the line on the list
  const after = await create(call, { dept: "WEBBING", lines: [{ needKey: key, qty: 4 }] });
  assert.equal(after.status, 400);
  assert.match(after.body.errors[0].message, /^The orders changed/);
  assert.equal(count(db, "production_orders WHERE is_stock = 1"), 0);
  // Seen and meant: the screen showed 2 to stock.
  ok(await create(call, { dept: "WEBBING", lines: [{ needKey: key, qty: 3, stockQty: 2 }] }));
  assert.equal(count(db, "production_orders WHERE is_stock = 1"), 2);
});

t("a date that does not exist is refused", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const key = (await need(call, "WEBBING")).key;
  const r = await create(call, { dept: "WEBBING", dueDate: "2026-13-45", lines: [{ needKey: key, qty: 1 }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not a real date/);
  assert.equal(count(db, "work_orders"), 0);
});

// --- the extra pieces --------------------------------------------------------
t("a finished extra goes into stock once and reaches the earliest waiting order", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 2);
  await order(db, "late", "2027-03-01", [ARM]);
  const [soon] = await order(db, "soon", "2027-02-01", [ARM]);
  const [extra] = cardIds(doc, true);
  await frames(call, db, doc);
  const framesOnly = await balance(db);
  assert.deepEqual(framesOnly, []);
  ok(await patch(call, db, extra, "COMPLETED", { pic1Id: "w1", pic1Name: "Ali" }));
  assert.equal(status(db, arms(db, soon, "WEBBING").id), "COMPLETED");
  assert.equal(status(db, arms(db, soon, "WOOD_CUT").id), "COMPLETED", "the steps inside it are done as well");
  assert.deepEqual([spare(db), count(db, "spare_wip_moves WHERE kind = 'IN'")], [0, 1]);
  assert.deepEqual(await balance(db), []);
  assert.equal(webbing(db), 98, "2 metres for the extra, nothing more for the order that took it");
  assert.equal(count(db, "cost_ledger WHERE type = 'RM_ISSUE' AND ref_id = ?", soon), 0);
  const row = await need(call, "WEBBING");
  assert.deepEqual([row.needQty, row.toMakeQty], [2, 1], "the served order is done and not subtracted again");
  const shown = await fetchPO(db, soon);
  await attachCustomerSO(db, [shown]);
  const mark = shown.jobCards.find((c) => c.id === arms(db, soon, "WEBBING").id);
  assert.deepEqual([mark.fromSpare, mark.fromSpareBy], ["5531 -Left Arm (Webbing)", "Ali"]);
});

t("many extras finished in one office save enter stock once each", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  const extras = cardIds(doc, true);
  const real = globalThis.fetch;
  // bulk-patch sends each change back to the server's own PATCH.
  globalThis.fetch = async (url, init) => {
    const r = await call(init.method, new URL(url).pathname, JSON.parse(init.body));
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  try {
    const patches = extras.map((id) => ({ poId: poOf(db, id), jobCardId: id, status: "COMPLETED", completedDate: "2026-12-24" }));
    for (let i = 0; i < 2; i++) assert.equal((await call("POST", "/api/production-orders/bulk-patch", { patches })).status, 200);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(extras.map((id) => status(db, id)), ["COMPLETED", "COMPLETED"]);
  assert.deepEqual([spare(db), count(db, "spare_wip_moves WHERE kind = 'IN'")], [2, 2]);
  assert.deepEqual(await balance(db), []);
});

t("pieces already in stock count against the need, and the extras use stocked frames themselves", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const o = (await call("GET", "/adj/spare-options?category=SOFA&model=5531")).body.data;
  const line = { category: "SOFA", model: "5531", partId: o.parts.find((p) => p.partName === "Left Arm").id, direction: "IN", reason: "FOUND", qty: 2 };
  const add = (deptCode) => call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{ ...line, deptCode }] });
  assert.equal((await add("FRAMING")).status, 201);
  assert.equal(await need(call, "FRAMING"), undefined, "the waiting order took a frame at once");
  assert.equal(spare(db), 1);
  assert.equal((await need(call, "WEBBING")).toMakeQty, 1, "a frame is not a webbed frame");
  const doc = await make(call, "WEBBING", 2);
  const [extra] = cardIds(doc, true);
  assert.deepEqual([status(db, arms(db, poOf(db, extra), "FRAMING").id), status(db, extra)], ["COMPLETED", "WAITING"]);
  assert.equal(spare(db), 0, "one frame went to the customer order, the other to the extra piece");
  assert.deepEqual(await balance(db), []);
});

t("cards that are sent, started or on an order, and held or cancelled orders, receive nothing", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 2);
  const [sent] = await order(db, "sent", "2027-01-02", [ARM]);
  const [started] = await order(db, "started", "2027-01-03", [ARM]);
  const [taken] = await order(db, "taken", "2027-01-04", [ARM]);
  const [hold] = await order(db, "hold", "2027-01-05", [ARM]);
  const [soHold] = await order(db, "sohold", "2027-01-05", [ARM]);
  const [gone] = await order(db, "gone", "2027-01-06", [ARM]);
  db.raw.prepare("UPDATE job_cards SET distributed_at = 'x' WHERE id = ?").run(arms(db, sent, "WEBBING").id);
  db.raw.prepare("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE id = ?").run(arms(db, started, "FRAMING").id);
  ok(await create(call, { dept: "WEBBING", lines: [{ jobCardIds: [arms(db, taken, "WEBBING").id] }] }));
  db.raw.prepare("UPDATE production_orders SET status = 'ON_HOLD' WHERE id = ?").run(hold);
  db.raw.prepare("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'sohold'").run();
  db.raw.prepare("UPDATE production_orders SET status = 'CANCELLED' WHERE id = ?").run(gone);
  await frames(call, db, doc);
  ok(await patch(call, db, cardIds(doc, true)[0], "COMPLETED"));
  assert.equal(spare(db), 1, "it stays in stock");
  for (const po of [sent, started, taken, hold, soHold, gone]) {
    assert.notEqual(status(db, arms(db, po, "WEBBING").id), "COMPLETED");
  }
  const orders = (await need(call, "WEBBING")).orders.map((o) => [o.customer, o.status]);
  assert.deepEqual(orders, [["Cust a", "ON_ORDER"], ["Cust sent", "SENT"], ["Cust started", "OPEN"], ["Cust taken", "ON_ORDER"]]);
});

t("undo takes the piece out of stock, doing it again puts it back; a used piece is refused", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 2);
  const [extra] = cardIds(doc, true);
  await frames(call, db, doc);
  for (const qty of [1, 1]) {
    ok(await patch(call, db, extra, "COMPLETED"));
    assert.equal(spare(db), qty);
    assert.deepEqual(await balance(db), []);
    ok(await patch(call, db, extra, "WAITING"));
    assert.equal(spare(db), 0);
    assert.deepEqual(await balance(db), []);
  }
  const [b] = await order(db, "b", "2027-01-02", [ARM]);
  ok(await patch(call, db, extra, "COMPLETED"));
  assert.equal(status(db, arms(db, b, "WEBBING").id), "COMPLETED");
  const no = await patch(call, db, extra, "WAITING");
  assert.equal(no.status, 409);
  assert.match(no.body.error, /already used on SO-b-01/);
  assert.equal(status(db, extra), "COMPLETED");
  assert.deepEqual(await balance(db), []);
});

t("Create Stock PO works as before: finished work does not enter spare WIP", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const r = await call("POST", "/api/production-orders/stock", { type: "WIP", sourcePoId: po, sourceJcId: arms(db, po, "WEBBING").id, quantity: 2, targetEndDate: "2027-02-01" });
  assert.ok(r.status < 300, JSON.stringify(r.body).slice(0, 800));
  const stock = all(db, "SELECT * FROM production_orders WHERE is_stock = 1");
  assert.deepEqual([stock.length, stock[0].quantity], [1, 2]);
  assert.equal((await need(call, "WEBBING")).needQty, 1, "it is not a customer's need");
  for (const d of ["WOOD_CUT", "FRAMING", "WEBBING"]) ok(await patch(call, db, arms(db, stock[0].id, d).id, "COMPLETED"));
  assert.deepEqual([spare(db), count(db, "spare_wip_moves")], [0, 0]);
  assert.equal(status(db, arms(db, po, "WEBBING").id), "WAITING");
  assert.deepEqual(await balance(db), []);
});

// --- the phone ---------------------------------------------------------------
t("the phone opens the order or the line, and completes a count, earliest delivery first", async (db, call) => {
  await order(db, "late", "2027-03-01", [ARM]);
  await order(db, "soon", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 3);
  const lineCode = doc.lines[0].barcode;
  const get = (code, h = T1) => call("GET", `/api/worker/work-order?code=${code}`, undefined, h);
  assert.equal(ok(await get(doc.barcode)).lineNo, null);
  assert.equal(ok(await get(lineCode)).lineNo, 1);
  assert.deepEqual([(await get(lineCode, {})).status, (await get("9912345678")).status], [401, 400]);
  assert.equal((await get(formatWorkOrderCode("1234567890"))).status, 404);

  const complete = (requestId, qty, h = T1) => call("POST", "/api/worker/work-order/complete", { code: lineCode, requestId, lines: [{ lineNo: 1, qty }] }, h);
  punchIn(db, "w1", "FRAMING");
  const early = await complete("c0", 1);
  assert.deepEqual([early.status, early.body.code, early.body.currentDept, early.body.cardDept], [409, "WRONG_DEPT", "FRAMING", "WEBBING"]);
  db.raw.exec("UPDATE dept_scan_events SET departmentcode = 'WEBBING'");

  const locked = ok(await complete("c1", 2));
  assert.equal(locked.completed, 0);
  assert.equal(locked.refused.length, 3, "every open card is tried, none is unlocked");
  assert.match(locked.refused[0].reason, /must be completed first/);
  assert.equal(locked.refused[0].poNo, "SO-soon-01");

  await frames(call, db, doc);
  assert.deepEqual(ok(await complete("c2", 1)), { completed: 1, refused: [], more: false, remaining: [] });
  assert.deepEqual(ok(await complete("c2", 1)), { completed: 1, refused: [], more: false, remaining: [] }, "the same report counts once");
  assert.equal((await complete("c2", 2)).status, 409);
  let now = ok(await call("GET", `/api/work-orders/${doc.id}`));
  assert.deepEqual(now.lines[0].cards.map((c) => [c.customer, c.status, c.workerName]), [
    ["Cust soon", "COMPLETED", "Ali"], ["Cust late", "WAITING", ""], ["Factory Stock", "WAITING", ""],
  ]);
  assert.equal(now.status, "IN_PROGRESS");

  const rest = ok(await complete("c3", 5));
  assert.equal(rest.completed, 2);
  assert.deepEqual(rest.refused.map((r) => [r.poNo, r.reason]), [["", "3 more than what is still open on this line were not counted."]]);
  assert.equal(spare(db), 1, "the extra is in stock, by the scan path too");
  now = ok(await call("GET", `/api/work-orders/${doc.id}`));
  assert.deepEqual([now.status, now.doneQty], ["DONE", 3]);
  assert.deepEqual(await balance(db), []);
  assert.equal(webbing(db), 94, "2 metres for each of the 3 pieces, however often it is reported");
});

t("two phones count at the same time: no card is counted twice", async (db, call) => {
  for (let i = 1; i <= 4; i++) await order(db, `o${i}`, `2027-01-0${i}`, [ARM]);
  const doc = await make(call, "WEBBING", 4);
  await frames(call, db, doc);
  punchIn(db, "w1", "WEBBING");
  punchIn(db, "w2", "WEBBING");
  const go = (requestId, h) => call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId, lines: [{ lineNo: 1, qty: 2 }] }, h);
  const [a, b] = await Promise.all([go("p1", T1), go("p2", T2)]);
  assert.equal(ok(a).completed + ok(b).completed, 4);
  const by = all(db, "SELECT pic1_name AS w, COUNT(*) AS n FROM job_cards WHERE department_code = 'WEBBING' AND status = 'COMPLETED' GROUP BY pic1_name ORDER BY w");
  assert.deepEqual(by.map((r) => ({ ...r })), [{ w: "Ali", n: 2 }, { w: "Siti", n: 2 }]);
});

t("a report cut off half way carries on; a card that was saved counts even if a later step failed", async (db, call) => {
  for (let i = 1; i <= 3; i++) await order(db, `o${i}`, `2027-01-0${i}`, [ARM]);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  punchIn(db, "w1", "WEBBING");
  const go = () => call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId: "cut", lines: [{ lineNo: 1, qty: 2 }] }, T1);
  db.raw.exec("ALTER TABLE workers RENAME COLUMN basic_salary_sen TO gone");
  assert.deepEqual(ok(await go()), { completed: 2, refused: [], more: false, remaining: [] });
  db.raw.exec("ALTER TABLE workers RENAME COLUMN gone TO basic_salary_sen");
  // As if the server stopped after the first card: no answer stored yet.
  const second = doc.lines[0].cards[1].jobCardId;
  ok(await patch(call, db, second, "WAITING"));
  db.raw.exec("UPDATE work_order_scans SET result_json = NULL");
  const early = await go();
  assert.deepEqual([early.status, early.body.code], [409, "STILL_SAVING"]);
  db.raw.exec("UPDATE work_order_scans SET created_at = '2026-01-01T00:00:00.000Z'");
  assert.deepEqual(ok(await go()), { completed: 2, refused: [], more: false, remaining: [] });
  assert.equal(count(db, "job_cards WHERE department_code = 'WEBBING' AND status = 'COMPLETED'"), 2);
});

t("only people who may change production orders can open, send or cancel one", async (db) => {
  const call = appFor(db, { role: "NOBODY" });
  for (const [method, path] of [["GET", "/api/work-orders"], ["GET", "/api/work-orders/need?dept=WEBBING"], ["POST", "/api/work-orders"], ["POST", "/api/work-orders/x/send"], ["POST", "/api/work-orders/x/cancel"], ["POST", "/api/work-orders/bulk"], ["POST", "/api/work-orders/details"], ["POST", "/api/work-orders/numbers"]]) {
    assert.equal((await call(method, path, method === "POST" ? {} : undefined)).status, 403, `${method} ${path}`);
  }
});

t("many lines at once; a held order is refused by name and the rest goes on", async (db, call) => {
  await order(db, "hold", "2027-01-01", [ARM]);
  await order(db, "b", "2027-01-02", [ARM]);
  const left = await need(call, "WOOD_CUT"), right = await need(call, "WOOD_CUT", "Right Arm");
  const d = ok(await create(call, { dept: "WOOD_CUT", lines: [{ needKey: left.key, qty: 2 }, { needKey: right.key, qty: 2 }] }));
  db.raw.prepare("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'hold'").run();
  punchIn(db, "w1", "WOOD_CUT");
  const out = ok(await call("POST", "/api/worker/work-order/complete", { code: d.barcode, requestId: "m1", lines: [{ lineNo: 1, qty: 1 }, { lineNo: 2, qty: 2 }] }, T1));
  assert.equal(out.completed, 2);
  assert.deepEqual(out.refused.map((r) => [r.lineNo, r.poNo]), [[1, "SO-hold-01"], [2, "SO-hold-01"]]);
  assert.match(out.refused[0].reason, /on hold/);
});

// --- send, cancel, many at once ----------------------------------------------
t("cancel frees the unfinished cards and cancels unfinished extras; finished pieces stay", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 3, { markSent: true });
  const [own] = cardIds(doc, false);
  const [x, y] = cardIds(doc, true);
  await frames(call, db, { lines: [{ cards: [{ jobCardId: x }] }] });
  ok(await patch(call, db, x, "COMPLETED"));
  const out = ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.deepEqual([out.status, out.qty, out.doneQty], ["CANCELLED", 3, 1]);
  assert.equal(one(db, "SELECT status FROM production_orders WHERE id = ?", poOf(db, y)).status, "CANCELLED");
  assert.equal(status(db, x), "COMPLETED");
  assert.equal(one(db, "SELECT distributed_at AS d FROM job_cards WHERE id = ?", own).d, null);
  assert.deepEqual([status(db, own), spare(db)], ["COMPLETED", 0], "the freed order takes the finished extra piece");
  assert.deepEqual(ok(await call("POST", "/api/work-orders/numbers", { jobCardIds: [own, x] })), {});
  ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  assert.equal((await call("POST", `/api/work-orders/${doc.id}/send`, {})).status, 409);
  punchIn(db, "w1", "WEBBING");
  const phone = await call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId: "z", lines: [{ lineNo: 1, qty: 1 }] }, T1);
  assert.equal(phone.status, 409);
  assert.deepEqual(await balance(db), []);
});

t("bulk send and cancel, details in one go, and the list by status", async (db, call) => {
  await order(db, "a", "2027-01-01", [ARM]);
  const one1 = await make(call, "WEBBING", 1), two = await make(call, "FRAMING", 1), three = await make(call, "WOOD_CUT", 1);
  const sent = ok(await call("POST", "/api/work-orders/bulk", { action: "send", ids: [one1.id, "nope", two.id] }));
  assert.deepEqual(sent.done, [one1.id, two.id]);
  assert.deepEqual(sent.failed, [{ id: "nope", orderNo: "", error: "Production order not found." }]);
  assert.equal(count(db, "job_cards WHERE distributed_at IS NOT NULL"), 2);
  ok(await call("POST", "/api/work-orders/bulk", { action: "cancel", ids: [two.id] }));
  const list = async (q) => (await call("GET", `/api/work-orders?${q}`)).body;
  assert.deepEqual([(await list("status=open")).total, (await list("status=cancelled")).total, (await list("status=all")).total], [2, 1, 3]);
  assert.deepEqual((await list("status=all&dept=WEBBING")).data.map((o) => [o.orderNo, o.status]), [[one1.orderNo, "SENT"]]);
  assert.equal((await list("status=all&q=cust a&limit=1&page=2")).data.length, 1);
  const docs = ok(await call("POST", "/api/work-orders/details", { ids: [three.id, one1.id] }));
  assert.deepEqual(docs.map((x) => x.orderNo), [three.orderNo, one1.orderNo]);
  assert.ok(docs.every((x) => x.lines[0].cards.length === 1 && !("materials" in x)));
  assert.equal((await call("POST", "/api/work-orders/bulk", { action: "send", ids: Array.from({ length: 101 }, (_, i) => `${i}`) })).status, 400);
  assert.equal((await call("POST", "/api/work-orders/details", { ids: Array.from({ length: 51 }, (_, i) => `${i}`) })).status, 400);
});

// --- pure --------------------------------------------------------------------
test("barcode: round trip, a wrong digit and other codes are refused", () => {
  const code = formatWorkOrderCode("0123456789", 7);
  assert.match(code, /^90\d{14}$/);
  assert.deepEqual(splitWorkOrderCode(code), { token: "0123456789", lineNo: 7 });
  assert.deepEqual(splitWorkOrderCode(formatWorkOrderCode("0123456789")), { token: "0123456789", lineNo: null });
  for (let i = 2; i < 16; i++) {
    const bad = code.slice(0, i) + String((Number(code[i]) + 1) % 10) + code.slice(i + 1);
    assert.equal(parseWorkOrderCode(bad), null);
  }
  for (const other of ["1012345678", "FG-1-2", "", "RACK-A1", "9551234567890"]) assert.equal(parseWorkOrderCode(other), null);
  assert.ok(!STOCK_DEPTS.includes("FAB_CUT") && !STOCK_DEPTS.includes("UPHOLSTERY"));
});

test("who made it: first in, first out, also after a return and an undone completion", () => {
  const mv = (kind, qty, adjustmentId = "", useId = "", ref = "") => ({ kind, qty, adjustmentId, useId, ref });
  assert.deepEqual([...traceSpareUses([mv("IN", 1, "a"), mv("IN", 1, "b"), mv("USE", 1, "", "u1"), mv("USE", 1, "", "u2")])], [["u1", ["a"]], ["u2", ["b"]]]);
  assert.deepEqual([...traceSpareUses([mv("IN", 1, "a"), mv("USE", 1, "", "u1"), mv("RETURN", 1, "", "u1"), mv("IN", 1, "b"), mv("USE", 1, "", "u2")])].at(-1), ["u2", ["a"]]);
  assert.deepEqual([...traceSpareUses([mv("IN", 1, "a", "", "x"), mv("IN", 1, "b", "", "y"), mv("OUT", 1, "", "", "x"), mv("USE", 1, "", "u")])], [["u", ["b"]]]);
});
