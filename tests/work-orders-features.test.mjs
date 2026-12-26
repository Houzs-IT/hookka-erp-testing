// Production orders: taking pieces off, finishing from the office, two people,
// the material check, dates, held pieces, and several people at the same time.
import assert from "node:assert/strict";
import {
  all, ARM, arms, balance, cardIds, count, create, frames, make, need, ok, one, order, patch, poOf, punchIn, report, rid, spare, status, stockIn,
  t, T1, T2,
} from "./_work-order-db.mjs";

const reduce = (call, doc, body) => call("POST", `/api/work-orders/${doc.id}/reduce`, body);
const get = async (call, doc) => ok(await call("GET", `/api/work-orders/${doc.id}`));
const office = (call, doc, qty, more = {}) =>
  call("POST", `/api/work-orders/${doc.id}/complete`, { requestId: rid(), completedDate: "2026-12-01", pic1Id: "w1", lines: [{ lineNo: 1, qty }], ...more });
const orders = async (db, n) => {
  const pos = [];
  for (let i = 1; i <= n; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
  return pos;
};

// --- F1, F11: take pieces off -------------------------------------------------
t("a lower quantity: extras go first, then the latest delivery; twice is harmless", async (db, call) => {
  const pos = await orders(db, 3);
  const doc = await make(call, "WOOD_CUT", 5, { markSent: true });
  const cards = pos.map((p) => arms(db, p, "WOOD_CUT").id);
  const extras = cardIds(doc, true);
  ok(await patch(call, db, cards[0], "COMPLETED"));
  const to = (qty) => reduce(call, doc, { lines: [{ lineNo: 1, qty }] });
  const four = ok(await to(4));
  assert.deepEqual([four.qty, four.stockQty, extras.filter((x) => status(db, x) === "CANCELLED").length], [4, 1, 1]);
  const two = ok(await to(2));
  assert.deepEqual([two.qty, two.doneQty, two.stockQty, cardIds(two, false)], [2, 1, 0, [cards[0], cards[1]]]);
  assert.deepEqual(cards.map((c) => !!one(db, "SELECT distributed_at AS at FROM job_cards WHERE id = ?", c).at), [true, true, false]);
  assert.equal(ok(await to(2)).qty, 2);
  for (const [qty, code, text] of [[0, 409, /1 finished already/], [3, 409, /has 2 only/], [null, 400, /whole number/], ["", 400, /whole number/]]) {
    const r = await to(qty);
    assert.equal(r.status, code, `${qty}: ${JSON.stringify(r.body)}`);
    assert.match(r.body.error, text);
  }
  const last = ok(await to(1));
  assert.deepEqual([last.status, last.qty], ["DONE", 1], "only the finished piece is left");
  assert.equal((await need(call, "WOOD_CUT")).toMakeQty, 2, "the pieces are needed again");
  assert.deepEqual(await balance(db), []);
});

t("a line with nothing left is gone; an order with nothing left is cancelled, sending again too", async (db, call) => {
  await orders(db, 1);
  const rows = (await call("GET", "/api/work-orders/need?dept=WOOD_CUT")).body.data.slice(0, 2);
  assert.equal(rows.length, 2);
  const made = ok(await create(call, { dept: "WOOD_CUT", lines: rows.map((r) => ({ needKey: r.key, qty: 1 })) }));
  const doc = await get(call, made);
  assert.deepEqual(ok(await reduce(call, doc, { lines: [{ lineNo: 1, qty: 0 }] })).lines.map((l) => l.lineNo), [2]);
  punchIn(db, "w1", "WOOD_CUT");
  const phone = await call("GET", `/api/worker/work-order?code=${doc.lines[0].barcode}`, undefined, T1);
  assert.deepEqual([phone.status, /taken off/.test(phone.body.error)], [409, true]);
  for (let i = 0; i < 2; i++) assert.equal(ok(await reduce(call, doc, { lines: [{ lineNo: 2, qty: 0 }] })).status, "CANCELLED");
  assert.deepEqual((await get(call, doc)).lines.map((l) => l.lineNo), [2], "it shows what was on it when it was cancelled");
});

t("chosen cards: only those come off, a finished one is refused, a set is one card", async (db, call) => {
  const pos = await orders(db, 3);
  const doc = await make(call, "WEBBING", 3);
  const cards = pos.map((p) => arms(db, p, "WEBBING").id);
  const now = ok(await reduce(call, doc, { jobCardIds: [cards[0]] }));
  assert.deepEqual(cardIds(now, false), [cards[1], cards[2]]);
  assert.equal(ok(await reduce(call, doc, { jobCardIds: [cards[0]] })).qty, 2, "again changes nothing");
  await frames(call, db, now);
  ok(await patch(call, db, cards[1], "COMPLETED"));
  const no = await reduce(call, doc, { jobCardIds: [cards[1], cards[2]] });
  assert.deepEqual([no.status, /SO-o2-01 is finished/.test(no.body.error)], [409, true], JSON.stringify(no.body));
  assert.equal((await get(call, doc)).qty, 2, "nothing was taken off");
  assert.equal((await reduce(call, doc, { jobCardIds: ["nope"] })).status, 409);
  assert.equal((await reduce(call, doc, {})).status, 400);
});

t("a king divan pair is not split", async (db, call) => {
  await order(db, "k", "2027-01-01", [{ code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" }]);
  const row = (await call("GET", "/api/work-orders/need?dept=WOOD_CUT")).body.data.find((r) => r.needQty === 2);
  const doc = ok(await create(call, { dept: "WOOD_CUT", lines: [{ needKey: row.key, qty: 2 }] }));
  const r = await reduce(call, doc, { lines: [{ lineNo: 1, qty: 1 }] });
  assert.deepEqual([r.status, /has 2 together. Enter 2 or 0/.test(r.body.error)], [400, true]);
});

t("orders that need 2 beside orders that need 1: a smaller order further down is used", async (db, call) => {
  const pos = await orders(db, 4);
  const cards = pos.map((p) => arms(db, p, "WOOD_CUT").id);
  for (const c of [cards[1], cards[2]]) db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(c);
  const row = await need(call, "WOOD_CUT");
  assert.equal(row.needQty, 6);
  // 1 + 2, then the last one passes over the second order of 2.
  const doc = await make(call, "WOOD_CUT", 4);
  assert.deepEqual([doc.qty, doc.stockQty, cardIds(doc, false)], [4, 0, [cards[0], cards[1], cards[3]]]);
  // Two off: the latest is 1, the order of 2 is passed over, then the first.
  const three = ok(await reduce(call, doc, { lines: [{ lineNo: 1, qty: 2 }] }));
  assert.deepEqual(cardIds(three, false), [cards[1]]);
});

t("a count on the phone passes over an order that needs more than what is left", async (db, call) => {
  const pos = await orders(db, 3);
  const cards = pos.map((p) => arms(db, p, "WOOD_CUT").id);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(cards[1]);
  const doc = await make(call, "WOOD_CUT", 4, { markSent: true });
  punchIn(db, "w1", "WOOD_CUT");
  const two = ok(await report(call, doc, rid(), [{ lineNo: 1, qty: 2 }]));
  assert.deepEqual([two.completed, two.refused, cards.map((c) => status(db, c) === "COMPLETED")], [2, [], [true, false, true]]);
  const one = ok(await report(call, doc, rid(), [{ lineNo: 1, qty: 1 }]));
  assert.deepEqual([one.completed, /needs 2 together/.test(one.refused[0].reason)], [0, true]);
});

t("an order opens without its materials when asked", async (db, call) => {
  await orders(db, 1);
  const doc = await make(call, "WEBBING", 1);
  assert.ok(doc.materials.length > 0);
  assert.deepEqual(ok(await call("GET", `/api/work-orders/${doc.id}?materials=0`)), { ...doc, materials: [] });
});

t("a customer piece taken off can use stock at once", async (db, call) => {
  const [a] = await orders(db, 2);
  const doc = await make(call, "FRAMING", 2);
  await stockIn(call, "FRAMING", 1);
  assert.equal(spare(db), 1, "both are on the order, so nobody takes it");
  ok(await reduce(call, doc, { jobCardIds: [arms(db, a, "FRAMING").id] }));
  assert.deepEqual([arms(db, a, "FRAMING").status, spare(db)], ["COMPLETED", 0]);
  assert.deepEqual(await balance(db), []);
});

// --- F2: from the office --------------------------------------------------------
t("the office finishes pieces with a date and two people; the lock names what must wait", async (db, call) => {
  const pos = await orders(db, 3);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(arms(db, pos[0], "FRAMING").id);
  const body = { requestId: "same", pic2Id: "w2" };
  const out = ok(await office(call, doc, 2, body));
  assert.equal(out.completed, 2);
  assert.deepEqual(out.refused.map((r) => r.poNo), ["SO-o1-01"]);
  const done = { ...one(db, "SELECT completed_date AS d, pic1_name AS a, pic2_name AS b FROM job_cards WHERE id = ?", arms(db, pos[1], "WEBBING").id) };
  assert.deepEqual(done, { d: "2026-12-01", a: "Ali", b: "Siti" });
  assert.deepEqual(ok(await office(call, doc, 2, body)), out, "the same request is counted once");
  assert.equal((await office(call, doc, 1, body)).status, 409);
});

t("the office save refuses a wrong date, wrong people and no permission", async (db, call) => {
  await orders(db, 1);
  const doc = await make(call, "WOOD_CUT", 1);
  for (const more of [{ completedDate: "2099-01-01" }, { completedDate: "2026-02-31" }, { pic1Id: "" }, { pic1Id: "nobody" }, { pic2Id: "w1" }]) {
    assert.equal((await office(call, doc, 1, more)).status, 400, JSON.stringify(more));
  }
  db.raw.exec("UPDATE workers SET status = 'RESIGNED', resigned_at = '2026-12-10' WHERE id = 'w1'");
  assert.equal((await office(call, doc, 1, { completedDate: "2026-12-11" })).status, 400);
  assert.equal(ok(await office(call, doc, 1)).completed, 1, "a day they still worked");
  const { appFor } = await import("./_work-order-db.mjs");
  assert.equal((await office(appFor(db, { role: "NOBODY" }), doc, 1)).status, 403);
});

// --- F3: two people on the phone --------------------------------------------------
t("the phone offers the people at the department and saves the second one", async (db, call) => {
  const [a] = await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 2);
  punchIn(db, "w1", "WOOD_CUT");
  const open = async () => ok(await call("GET", `/api/worker/work-order?code=${doc.barcode}`, undefined, T1));
  const send = (pic2Id) => call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId: rid(), pic2Id, lines: [{ lineNo: 1, qty: 1 }] }, T1);
  assert.deepEqual((await open()).workers, []);
  const early = await send("w2");
  assert.deepEqual([early.status, early.body.code], [409, "PIC2_NOT_READY"]);
  assert.equal((await send("w1")).status, 400);
  punchIn(db, "w2", "WOOD_CUT");
  assert.deepEqual((await open()).workers, [{ id: "w2", name: "Siti" }]);
  assert.equal(ok(await send("w2")).completed, 1);
  const c = arms(db, a, "WOOD_CUT");
  assert.deepEqual([c.pic1_id, c.pic2_id], ["w1", "w2"]);
  // Gone home after working here today: still offered, as they could still scan it (owner 2026-12-26).
  db.raw.exec("UPDATE attendance_records SET clock_out = '17:00' WHERE employee_id = 'w2'");
  assert.deepEqual((await open()).workers, [{ id: "w2", name: "Siti" }]);
  db.raw.exec("UPDATE dept_scan_events SET departmentcode = 'WEBBING' WHERE workerid = 'w2'");
  assert.deepEqual((await open()).workers, [], "worked in another department today");
});

// --- F4: materials before the order is opened ----------------------------------------
t("the material check before opening says what the order says after it, and saves nothing", async (db, call) => {
  await orders(db, 2);
  const row = await need(call, "WEBBING");
  const lines = [{ needKey: row.key, qty: 5, stockQty: 3 }];
  const tables = ["work_orders", "work_order_cards", "production_orders", "job_cards", "sales_orders"];
  const before = tables.map((x) => count(db, x));
  const asked = ok(await call("POST", "/api/work-orders/materials", { dept: "WEBBING", lines }));
  assert.deepEqual(tables.map((x) => count(db, x)), before);
  assert.deepEqual(asked.notIncluded, []);
  assert.equal(asked.materials[0].needed, 10, "2 metres each, the 3 extras too");
  const doc = await get(call, ok(await create(call, { dept: "WEBBING", lines })));
  assert.deepEqual(asked.materials, doc.materials);
  const again = ok(await call("POST", "/api/work-orders/materials", { dept: "WEBBING", lines: [{ jobCardIds: cardIds(doc, false) }] }));
  assert.deepEqual(again, { materials: [], notIncluded: [{ line: 1, reason: `Already on ${doc.orderNo}.` }] });
  const bad = await call("POST", "/api/work-orders/materials", { dept: "WEBBING", lines: [{ needKey: row.key, qty: 0 }] });
  assert.deepEqual([bad.status, bad.body.errors[0].line], [400, 1]);
});

// --- F5: cards sent before there were production orders ----------------------------------
t("cards already marked Sent get an order in one go, and keep their own stamp when it is cancelled", async (db, call) => {
  const pos = await orders(db, 3);
  const cards = pos.map((p) => arms(db, p, "FAB_SEW").id);
  for (const c of cards.slice(0, 2)) db.raw.prepare("UPDATE job_cards SET distributed_at = 'EARLIER', distributed_by = 'Old' WHERE id = ?").run(c);
  const made = ok(await create(call, { dept: "FAB_SEW", source: "SCHEDULE", markSent: true, lines: [{ jobCardIds: cards }] }));
  const doc = await get(call, made);
  assert.deepEqual([doc.qty, doc.status, made.skipped], [3, "SENT", []]);
  ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {}));
  const stamps = cards.map((c) => one(db, "SELECT distributed_at AS at, distributed_by AS who FROM job_cards WHERE id = ?", c));
  assert.deepEqual(stamps.map((s) => [s.at, s.who]), [["EARLIER", "Old"], ["EARLIER", "Old"], [null, null]]);
});

// --- F7, F8: dates ------------------------------------------------------------------------
t("overdue: by the finish-by date, else the first delivery; the date is changed in bulk", async (db, call) => {
  await order(db, "a", "2026-01-05", [ARM]);
  await order(db, "b", "2099-01-01", [ARM]);
  const card = (id, dept) => arms(db, one(db, "SELECT id FROM production_orders WHERE sales_order_id = ?", id).id, dept).id;
  const open = async (id, dept, dueDate) => ok(await create(call, { dept, dueDate, lines: [{ jobCardIds: [card(id, dept)] }] }));
  const late = await open("a", "FRAMING"), late2 = await open("b", "FRAMING", "2026-01-01"), fine = await open("b", "WEBBING");
  const list = async (q) => (await call("GET", `/api/work-orders?${q}`)).body;
  const names = async () => (await list("status=overdue")).data.map((o) => o.orderNo).sort();
  assert.deepEqual(await names(), [late.orderNo, late2.orderNo]);
  const page = await list("status=done&dept=FRAMING");
  assert.deepEqual([page.total, page.counts], [0, { open: 2, overdue: 2 }], "the numbers do not follow the status tab");
  assert.deepEqual((await list("status=open")).counts, { open: 3, overdue: 2 });
  const dues = () => all(db, "SELECT due_date FROM job_cards ORDER BY id");
  const before = dues();
  const due = (ids, dueDate) => call("POST", "/api/work-orders/bulk", { action: "due", ids, dueDate });
  assert.deepEqual(ok(await due([late.id, late2.id, "nope"], "2099-05-05")).done, [late.id, late2.id]);
  assert.deepEqual(await names(), []);
  assert.deepEqual(dues(), before, "the job cards keep their dates");
  ok(await due([late.id, fine.id], null));
  assert.deepEqual(await names(), [late.orderNo], "without a date the first delivery counts again");
  for (const d of ["2026-02-31", "soon", undefined]) assert.equal((await due([late.id], d)).status, 400);
});

// --- F12: on hold, cancelled ------------------------------------------------------------------
t("an order says which pieces are on hold; a cancelled sales order's piece leaves it", async (db, call) => {
  const pos = await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 2);
  const hold = (so, po) => { db.raw.prepare("UPDATE sales_orders SET status = ? WHERE id = 'o2'").run(so); db.raw.prepare("UPDATE production_orders SET status = ? WHERE id = ?").run(po, pos[1]); };
  hold("ON_HOLD", "ON_HOLD");
  ok(await patch(call, db, arms(db, pos[0], "WOOD_CUT").id, "COMPLETED"));
  const held = await get(call, doc);
  assert.deepEqual([held.status, held.qty, held.doneQty, held.heldQty], ["IN_PROGRESS", 2, 1, 1]);
  assert.deepEqual(held.lines[0].cards.map((c) => c.blocked), ["", "ON_HOLD"]);
  assert.equal((await call("GET", "/api/work-orders")).body.data[0].heldQty, 1);
  hold("CONFIRMED", "PENDING");
  assert.equal((await get(call, doc)).heldQty, 0);
  ok(await call("PATCH", `/api/production-orders/${pos[1]}`, { status: "CANCELLED" }));
  db.raw.prepare("UPDATE job_cards SET status = 'CANCELLED' WHERE production_order_id = ? AND status = 'WAITING'").run(pos[1]);
  const left = await get(call, doc);
  assert.deepEqual([left.status, left.qty, left.doneQty, left.heldQty], ["DONE", 1, 1, 0]);
});

// --- F10: several people at the same moment -----------------------------------------------------
t("two offices create from the same line at once: every card is on one order only", async (db, call) => {
  await orders(db, 3);
  const key = (await need(call, "WOOD_CUT")).key;
  const go = () => create(call, { dept: "WOOD_CUT", lines: [{ needKey: key, qty: 3 }] });
  const two = await Promise.all([go(), go()]);
  assert.ok(two.some((r) => r.status === 200) && two.every((r) => [200, 409].includes(r.status)), JSON.stringify(two.map((r) => r.body)));
  assert.equal(count(db, "work_order_cards WHERE is_stock = 0 AND active = 1"), 3);
  assert.equal(count(db, "(SELECT job_card_id FROM work_order_cards WHERE active = 1 GROUP BY job_card_id HAVING COUNT(*) > 1)"), 0);
});

t("two phones and the office report one line at once: never more than the line, nobody twice", async (db, call) => {
  await orders(db, 4);
  const doc = await make(call, "WOOD_CUT", 4);
  punchIn(db, "w1", "WOOD_CUT");
  punchIn(db, "w2", "WOOD_CUT");
  const lines = [{ lineNo: 1, qty: 3 }];
  const outs = (await Promise.all([report(call, doc, "a", lines), report(call, doc, "b", lines, T2), office(call, doc, 3)])).map(ok);
  assert.equal(outs.reduce((n, o) => n + o.completed, 0), 4, JSON.stringify(outs));
  assert.deepEqual([count(db, "job_cards WHERE department_code = 'WOOD_CUT' AND status = 'COMPLETED'"), (await get(call, doc)).doneQty], [4, 4]);
  assert.equal(count(db, "(SELECT ref_id FROM cost_ledger WHERE type = 'LABOR_POSTED' GROUP BY ref_id HAVING COUNT(*) > 1)"), 0);
  assert.deepEqual(await balance(db), []);
});

/** Do `act` at the moment the report saves its pieces together. */
const whileSaving = (db, act) => {
  const batch = db.batch;
  let armed = true;
  db.batch = async (l) => {
    if (armed && l.some((s) => /UPDATE work_order_cards SET claim_id/i.test(s.text ?? ""))) { armed = false; await act(); }
    return batch(l);
  };
  return () => !armed;
};

t("cancelled while a phone is reporting: nothing is finished on the cancelled order", async (db, call) => {
  await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 3);
  punchIn(db, "w1", "WOOD_CUT");
  const hit = whileSaving(db, async () => ok(await call("POST", `/api/work-orders/${doc.id}/cancel`, {})));
  const out = ok(await report(call, doc, "r", [{ lineNo: 1, qty: 3 }]));
  assert.ok(hit());
  assert.deepEqual([out.completed, out.refused.length], [0, 1], JSON.stringify(out));
  assert.equal(count(db, "job_cards WHERE status = 'COMPLETED'"), 0);
  assert.equal((await get(call, doc)).status, "CANCELLED");
  assert.deepEqual(await balance(db), []);
});

t("a piece taken off while a phone is reporting is not finished; a piece being reported cannot be taken off", async (db, call) => {
  const pos = await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 2);
  punchIn(db, "w1", "WOOD_CUT");
  const cards = pos.map((p) => arms(db, p, "WOOD_CUT").id);
  const hit = whileSaving(db, async () => ok(await reduce(call, doc, { jobCardIds: [cards[1]] })));
  const out = ok(await report(call, doc, "r", [{ lineNo: 1, qty: 2 }]));
  assert.ok(hit());
  assert.deepEqual([out.completed, cards.map((c) => status(db, c))], [1, ["COMPLETED", "WAITING"]], JSON.stringify(out));

  const other = await make(call, "WOOD_CUT", 1);
  const now = new Date().toISOString();
  db.raw.prepare("INSERT INTO work_order_scans (org_id, request_id, payload, created_at) VALUES ('hookka', 'live', '', ?)").run(now);
  db.raw.prepare("UPDATE work_order_cards SET claim_id = 'live', claimed_at = ? WHERE work_order_id = ?").run(now, other.id);
  const no = await reduce(call, other, { jobCardIds: [cards[1]] });
  assert.deepEqual([no.status, /reported on a phone/.test(no.body.error)], [409, true]);
});

t("finished while it is being taken off: refused, the piece stays on the order", async (db, call) => {
  const pos = await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 2);
  const card = arms(db, pos[1], "WOOD_CUT").id;
  const batch = db.batch;
  db.batch = async (l) => {
    if (l.some((s) => /closed_reason = 'REMOVED'/.test(s.text ?? "") && /^\s*UPDATE/i.test(s.text))) {
      db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE id = ?").run(card);
    }
    return batch(l);
  };
  assert.equal((await reduce(call, doc, { jobCardIds: [card] })).status, 409);
  const now = await get(call, doc);
  assert.deepEqual([now.qty, now.doneQty], [2, 1]);
});

t("a card finished on the production sheet while the phone has the order open is not counted again", async (db, call) => {
  const pos = await orders(db, 2);
  const doc = await make(call, "WOOD_CUT", 2);
  punchIn(db, "w1", "WOOD_CUT");
  ok(await call("GET", `/api/worker/work-order?code=${doc.barcode}`, undefined, T1));
  const first = arms(db, pos[0], "WOOD_CUT").id;
  ok(await patch(call, db, first, "COMPLETED", { pic1Id: "w2" }));
  const out = ok(await report(call, doc, "r", [{ lineNo: 1, qty: 2 }]));
  assert.equal(out.completed, 1);
  assert.match(out.refused[0].reason, /1 more than what is still open/);
  assert.equal(one(db, "SELECT pic1_name AS n FROM job_cards WHERE id = ?", first).n, "Siti");
  assert.equal(poOf(db, first), pos[0]);
  assert.deepEqual(await balance(db), []);
});
