// Swap and Damaged: a finished piece goes to another order, or is written off.
import assert from "node:assert/strict";
import { all, ARM, appFor, arms, balance, count, create, frames, make, need, ok, one, order, patch, punchIn, report, rid, spare, status, stockIn, t, webbing } from "./_work-order-db.mjs";
import { postProductionOrderCompletion } from "../src/api/lib/fg-completion.ts";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const inDays = (n) => todayYmdMalaysia(new Date(Date.now() + n * 86400000));
const swap = (call, to, from, requestId = rid()) =>
  call("POST", "/api/order-pieces/swap", { requestId, pairs: [].concat(to).map((id, i) => ({ toJobCardId: id, fromJobCardId: [].concat(from)[i] })) });
const candidates = async (call, id) => ok(await call("POST", "/api/order-pieces/candidates", { toJobCardIds: [id] }))[0];
const damaged = (call, ids, requestId = rid()) =>
  call("POST", "/adj/wip-bulk", { requestId, lines: [].concat(ids).map((jobCardId) => ({ jobCardId, direction: "OUT", reason: "DAMAGED" })) });
const due = (db, id, d) => db.raw.prepare("UPDATE sales_orders SET customer_delivery_date = ? WHERE id = ?").run(d, id);
/** An order with one left arm sofa, due in `days`. */
const sofa = async (db, id, days, item = ARM) => {
  const [po] = await order(db, id, "2027-06-01", [item]);
  due(db, id, inDays(days));
  return po;
};
const STEPS = ["WOOD_CUT", "FRAMING", "WEBBING"];
/** Finish the left arm up to a step, by the real save. */
const finish = async (call, db, po, upTo, more = { pic1Id: "w1", pic2Id: "w2", completedDate: "2026-12-01" }) => {
  for (const d of STEPS.slice(0, STEPS.indexOf(upTo) + 1)) {
    const c = arms(db, po, d);
    if (c.status !== "COMPLETED") ok(await patch(call, db, c.id, "COMPLETED", more));
  }
  return arms(db, po, upTo).id;
};
const labour = (db) => ({ ...one(db, "SELECT COUNT(*) AS n, SUM(total_cost_sen) AS sen, SUM(qty) AS min FROM cost_ledger WHERE type = 'LABOR_POSTED'") });
const output = (db) => all(db, `SELECT pic1_id AS a, pic2_id AS b, completed_date AS d, department_code AS dept, SUM(production_time_minutes * wip_qty) AS min
  FROM job_cards WHERE status = 'COMPLETED' GROUP BY 1, 2, 3, 4 ORDER BY 4`).map((r) => ({ ...r }));
/** What the finished goods lot is written to. */
const lotTables = (db) => {
  db.raw.exec(`CREATE TABLE IF NOT EXISTS fg_batches (id TEXT, product_id TEXT, production_order_id TEXT, original_qty INTEGER, remaining_qty INTEGER, completed_date TEXT, unit_cost_sen INTEGER, material_cost_sen INTEGER, labor_cost_sen INTEGER, overhead_cost_sen INTEGER, created_at TEXT);
    CREATE TABLE IF NOT EXISTS delivery_hubs (id TEXT, customer_id TEXT, short_name TEXT);`);
  if (process.env.PG_TEST_URL) return;
  db.raw.exec(`DROP TABLE IF EXISTS fg_units;
    CREATE TABLE fg_units (id TEXT PRIMARY KEY, unit_serial TEXT, short_code TEXT, so_id TEXT, so_no TEXT, so_line_no INTEGER, po_id TEXT, po_no TEXT, product_code TEXT, product_name TEXT, unit_no INTEGER, total_units INTEGER, piece_no INTEGER, total_pieces INTEGER, piece_name TEXT, customer_name TEXT, customer_hub TEXT, mfd_date TEXT, status TEXT, batch_id TEXT);`);
  const has = (t, c) => all(db, `SELECT name FROM pragma_table_info('${t}')`).some((r) => r.name === c);
  for (const [t, c] of [["consignment_orders", "hub_name"], ["consignment_orders", "customer_id"], ["sales_orders", "hub_name"], ["sales_orders", "customer_id"], ["products", "pieces"]]) {
    if (!has(t, c)) db.raw.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT`);
  }
  const prepare = db.prepare;
  db.prepare = (sql) => prepare(sql.replace(" FOR UPDATE", "")); // SQLite has no row locks
};
const issues = (db, po) => one(db, "SELECT COALESCE(SUM(qty), 0) AS q FROM cost_ledger WHERE type = 'RM_ISSUE' AND ref_id = ?", po).q;

t("a finished piece goes to the other order with its steps, people, labour and material", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  const from = await finish(call, db, a, "WEBBING"), to = arms(db, z, "WEBBING").id;
  const before = { labour: labour(db), output: output(db), rm: webbing(db) };
  assert.equal(before.rm, 98);
  const got = await candidates(call, to);
  assert.deepEqual([got.to.reason, got.from.map((x) => [x.jobCardId, x.reason, x.madeOn, x.madeBy, x.deliveryDate])], ["", [[from, "", "2026-12-01", "Ali / Siti", inDays(60)]]]);
  const out = ok(await swap(call, to, from, "same"));
  assert.deepEqual([out.swapped[0].fromPoNo, out.swapped[0].toPoNo, out.swapped[0].productionOrderNo], ["SO-a-01", "SO-z-01", null]);

  for (const d of STEPS) {
    const mine = arms(db, a, d), other = arms(db, z, d);
    assert.deepEqual([mine.status, mine.pic1_id, mine.completed_date, mine.completed_at, mine.distributed_at], ["WAITING", null, null, null, null], d);
    assert.deepEqual([other.status, other.pic1_name, other.pic2_name, other.completed_date], ["COMPLETED", "Ali", "Siti", "2026-12-01"], d);
    assert.equal(count(db, "piece_pics WHERE job_card_id = ? AND pic1_id IS NOT NULL", mine.id), 0);
  }
  assert.deepEqual({ labour: labour(db), output: output(db), rm: webbing(db) }, before, "nothing lost, nothing twice");
  assert.equal(count(db, "cost_ledger WHERE type = 'LABOR_POSTED' AND item_id <> ?", z), 0);
  assert.deepEqual([issues(db, a), issues(db, z)], [0, 2], "the material cost went with the piece");
  assert.deepEqual(await balance(db), []);
  assert.equal((await need(call, "WEBBING")).toMakeQty, 1, "the first order needs one again");
  assert.deepEqual(all(db, "SELECT resource_id AS id, after_json AS j FROM audit_events WHERE action LIKE 'piece-%' ORDER BY 1").map((r) => [r.id, JSON.parse(r.j).note]),
    [["a", "Piece given to SO-z"], ["z", "Piece taken from SO-a"]]);

  assert.deepEqual(ok(await swap(call, to, from, "same")), out, "the same request changes nothing more");
  assert.equal((await swap(call, from, to, "same")).status, 409);

  // Made again: material, labour and WIP are booked again, once.
  await finish(call, db, a, "WEBBING", { pic1Id: "w2", completedDate: "2026-12-20" });
  assert.deepEqual([webbing(db), issues(db, a), issues(db, z)], [96, 2, 2]);
  assert.equal(labour(db).min, before.labour.min * 2);
  assert.deepEqual(await balance(db), []);
});

t("an order that is due within 5 days or late keeps its pieces; the latest delivery is offered first", async (db, call) => {
  const pos = {};
  for (const [id, days] of [["late", -1], ["d5", 5], ["d6", 6], ["far", 90]]) await finish(call, db, pos[id] = await sofa(db, id, days), "WOOD_CUT");
  const z = await sofa(db, "z", 0);
  const to = arms(db, z, "WOOD_CUT").id;
  const { from } = await candidates(call, to);
  assert.deepEqual(from.map((x) => [x.orderNo, x.reason === ""]), [["SO-far", true], ["SO-d6", true], ["SO-d5", false], ["SO-late", false]]);
  assert.match(from[2].reason, /^Delivers on \d+ \w+$/);
  assert.match(from[3].reason, /^Late, was due on/);
  const no = await swap(call, to, arms(db, pos.d5, "WOOD_CUT").id);
  assert.deepEqual([no.status, no.body.errors[0].line, /Delivers on/.test(no.body.errors[0].message)], [409, 1, true]);
  // The earlier of the two dates counts.
  db.raw.prepare("UPDATE sales_orders SET hookka_expected_dd = ? WHERE id = 'far'").run(inDays(2));
  assert.equal((await swap(call, to, arms(db, pos.far, "WOOD_CUT").id)).status, 409);
  ok(await swap(call, to, arms(db, pos.d6, "WOOD_CUT").id));
});

t("what cannot be swapped says why", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  const from = await finish(call, db, a, "FRAMING"), to = arms(db, z, "FRAMING").id;
  const why = async (x = to, y = from) => { const r = await swap(call, x, y); assert.equal(r.status, 409); return r.body.errors[0].message; };
  assert.match(await why(arms(db, z, "WOOD_CUT").id, arms(db, a, "WOOD_CUT").id), /Framing has already used this piece. Pick the Framing piece/);
  assert.match(await why(arms(db, z, "WEBBING").id), /Not the same department/);
  assert.match(await why(one(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'FRAMING' AND wip_label LIKE '%Right Arm%'", z).id), /Not the same kind/);
  assert.match(await why(arms(db, z, "FAB_SEW").id), /Only Wood Cut/);
  const set = (sql) => db.raw.exec(sql);
  set("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'z'");
  assert.match(await why(), /on hold/);
  set("UPDATE sales_orders SET status = 'IN_PRODUCTION' WHERE id = 'z'; UPDATE sales_orders SET status = 'CANCELLED' WHERE id = 'a'");
  assert.match(await why(), /is not open/);
  set(`UPDATE sales_orders SET status = 'IN_PRODUCTION' WHERE id = 'a'; INSERT INTO delivery_orders (id, status) VALUES ('d', 'DRAFT'); INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id) VALUES ('i', 'd', '${a}')`);
  assert.match(await why(), /delivery order/);
  set("UPDATE delivery_orders SET status = 'CANCELLED'");
  db.raw.prepare("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE id = ?").run(arms(db, z, "WEBBING").id);
  assert.match(await why(), /Webbing has started already/);
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(arms(db, z, "WEBBING").id);
  assert.equal((await swap(appFor(db, { role: "NOBODY" }), to, from)).status, 403);
  ok(await swap(call, to, from));
});

t("a piece finished ahead of its earlier step (an unlock) is not passed on", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  const from = await finish(call, db, a, "FRAMING"), to = arms(db, z, "FRAMING").id;
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(arms(db, a, "WOOD_CUT").id);
  assert.match((await candidates(call, to)).from[0].reason, /Wood Cut under this piece is not finished/);
  assert.equal((await swap(call, to, from)).status, 409);
  assert.equal(status(db, to), "WAITING");
});

t("a step the receiving order had finished goes back the other way", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  await finish(call, db, a, "WEBBING");
  await finish(call, db, z, "WOOD_CUT", { pic1Id: "w2", completedDate: "2026-12-05" });
  const before = [labour(db), output(db)];
  ok(await swap(call, arms(db, z, "WEBBING").id, arms(db, a, "WEBBING").id));
  assert.deepEqual(STEPS.map((d) => arms(db, a, d).status), ["COMPLETED", "WAITING", "WAITING"]);
  assert.deepEqual([arms(db, a, "WOOD_CUT").pic1_name, arms(db, z, "WOOD_CUT").pic1_name], ["Siti", "Ali"]);
  assert.deepEqual([labour(db), output(db)], before);
  assert.deepEqual(await balance(db), []);
});

t("two codes that are the same piece: WIP agrees on both, the minutes stay the maker's", async (db, call) => {
  const base = (po) => one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND wip_type = 'SOFA_BASE' AND department_code = 'WOOD_CUT'", po);
  const a = await sofa(db, "a", 60, { code: "5530-1A(LHF)", size: "28" }), z = await sofa(db, "z", 1, { code: "5531-1A(LHF)", size: "28" });
  assert.notEqual(base(a).wip_label, base(z).wip_label);
  db.raw.prepare("UPDATE job_cards SET production_time_minutes = 25, est_minutes = 25 WHERE id = ?").run(base(a).id);
  ok(await patch(call, db, base(a).id, "COMPLETED", { pic1Id: "w1" }));
  const before = output(db);
  ok(await swap(call, base(z).id, base(a).id));
  assert.deepEqual([output(db), base(z).production_time_minutes], [before, 25]);
  assert.deepEqual(await balance(db), []);
});

t("on production orders: the piece to make again takes the place, both orders keep their quantity", async (db, call) => {
  const a = await sofa(db, "a", 60);
  const first = await make(call, "WOOD_CUT", 1, { markSent: true });
  ok(await patch(call, db, arms(db, a, "WOOD_CUT").id, "COMPLETED", { pic1Id: "w1" }));
  const z = await sofa(db, "z", 1);
  const second = await make(call, "WOOD_CUT", 1, { markSent: true });
  const from = arms(db, a, "WOOD_CUT").id, to = arms(db, z, "WOOD_CUT").id;
  assert.equal(ok(await swap(call, to, from)).swapped[0].productionOrderNo, second.orderNo);
  const see = async (doc) => { const d = ok(await call("GET", `/api/work-orders/${doc.id}`)); return [d.status, d.qty, d.doneQty, d.lines[0].cards.map((c) => c.poNo).join()]; };
  assert.deepEqual([await see(first), await see(second)], [["DONE", 1, 1, "SO-z-01"], ["SENT", 1, 0, "SO-a-01"]]);
  assert.ok(arms(db, a, "WOOD_CUT").distributed_at, "it is on a sent order");
  punchIn(db, "w2", "WOOD_CUT");
  assert.equal(ok(await report(call, second, "r", [{ lineNo: 1, qty: 1 }], { "x-worker-token": "t2" })).completed, 1);
  assert.equal(arms(db, a, "WOOD_CUT").pic1_name, "Siti");
  assert.deepEqual(await balance(db), []);
});

t("on one production order: it stays the same size with the same number done", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  const doc = await make(call, "WOOD_CUT", 2);
  ok(await patch(call, db, arms(db, a, "WOOD_CUT").id, "COMPLETED"));
  ok(await swap(call, arms(db, z, "WOOD_CUT").id, arms(db, a, "WOOD_CUT").id));
  const now = ok(await call("GET", `/api/work-orders/${doc.id}`));
  assert.deepEqual([now.qty, now.doneQty, now.lines[0].cards.find((c) => c.status === "COMPLETED").poNo], [2, 1, "SO-z-01"]);
});

t("many at once are all or nothing, with a reason per line", async (db, call) => {
  const a = [], z = [];
  for (let i = 0; i < 3; i++) { a.push(await sofa(db, `a${i}`, 60)); z.push(await sofa(db, `z${i}`, 1)); }
  for (const po of a.slice(0, 2)) await finish(call, db, po, "WEBBING");
  const ids = (list) => list.map((po) => arms(db, po, "WEBBING").id);
  const no = await swap(call, ids(z), ids(a));
  assert.deepEqual([no.status, no.body.errors.map((e) => e.line)], [409, [3]]);
  assert.equal(arms(db, z[0], "WEBBING").status, "WAITING");
  const twice = await swap(call, ids(z).slice(0, 2), [ids(a)[0], ids(a)[0]]);
  assert.deepEqual([twice.status, twice.body.errors[0].line], [409, 2]);
  assert.equal(ok(await swap(call, ids(z).slice(0, 2), ids(a).slice(0, 2))).swapped.length, 2);
  assert.deepEqual(await balance(db), []);
});

t("two people take the same piece at once: one gets it", async (db, call) => {
  const a = await sofa(db, "a", 60), y = await sofa(db, "y", 1), z = await sofa(db, "z", 1);
  const from = await finish(call, db, a, "WEBBING");
  const two = await Promise.all([y, z].map((po) => swap(call, arms(db, po, "WEBBING").id, from)));
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 409], JSON.stringify(two.map((r) => r.body)));
  assert.equal(count(db, "job_cards WHERE department_code = 'WEBBING' AND status = 'COMPLETED'"), 1);
  assert.deepEqual(await balance(db), []);
});

t("a later step started, or an order opened, between the check and the save: refused", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  const from = await finish(call, db, a, "FRAMING"), to = arms(db, z, "FRAMING").id;
  const during = async (act) => {
    const batch = db.batch;
    let armed = true;
    db.batch = async (l) => {
      if (armed && l.some((s) => /INSERT INTO work_order_scans/.test(s.text ?? "") && !/WHERE/.test(s.text))) { armed = false; await act(); }
      return batch(l);
    };
    const r = await swap(call, to, from);
    db.batch = batch;
    assert.equal(armed, false, "the save was seen");
    return r;
  };
  const next = arms(db, a, "WEBBING").id;
  const r = await during(async () => db.raw.prepare("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE id = ?").run(next));
  assert.deepEqual([r.status, /just changed/.test(r.body.error)], [409, true]);
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(next);
  const r2 = await during(async () => ok(await create(call, { dept: "FRAMING", lines: [{ jobCardIds: [to] }] })));
  assert.equal(r2.status, 409);
  assert.deepEqual([status(db, from), status(db, to)], ["COMPLETED", "WAITING"]);
});

t("a piece from dead stock is not swapped, but it can be written off", async (db, call) => {
  await stockIn(call, "FRAMING", 1);
  const a = await sofa(db, "a", 60);
  const { offerStock } = await import("../src/api/lib/work-order-stock.ts");
  await offerStock(db, "hookka", { id: null, name: "x" });
  const from = arms(db, a, "FRAMING");
  assert.equal(from.status, "COMPLETED");
  const z = await sofa(db, "z", 1);
  assert.match((await swap(call, arms(db, z, "FRAMING").id, from.id)).body.errors[0].message, /came from dead stock/);
  assert.equal((await damaged(call, from.id)).status, 201);
  assert.equal(arms(db, a, "FRAMING").status, "WAITING");
  assert.deepEqual([await balance(db), spare(db)], [[], 0]);
});

// --- Damaged -------------------------------------------------------------------
t("a damaged piece leaves WIP, is needed again, and is made again with new material and labour", async (db, call) => {
  const a = await sofa(db, "a", 1);
  const doc = await make(call, "WOOD_CUT", 1, { markSent: true });
  const card = await finish(call, db, a, "WEBBING");
  const before = labour(db);
  assert.deepEqual([webbing(db), issues(db, a)], [98, 2]);
  const saved = await damaged(call, card, "same");
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual([saved.body.data[0].qty, saved.body.data[0].direction], [1, "OUT"]);
  for (const d of STEPS) assert.deepEqual([arms(db, a, d).status, arms(db, a, d).pic1_id, arms(db, a, d).distributed_at], ["WAITING", null, null], d);
  assert.deepEqual([await balance(db), spare(db), webbing(db)], [[], 0, 98]);
  assert.deepEqual(labour(db), before, "the worker's labour rows stay");
  const events = all(db, "SELECT payload FROM job_card_events WHERE event_type = 'COMPLETED_DATE_CLEARED'").map((e) => JSON.parse(e.payload));
  assert.deepEqual(events.map((e) => [e.reason, e.pic1_name, e.pic2_name, e.completed_date]), Array(3).fill(["DAMAGED", "Ali", "Siti", "2026-12-01"]));
  assert.ok(events.every((e) => !("from" in e)), "not offered as a date that was cleared by mistake");
  const adj = one(db, "SELECT reason, qty_delta AS q, item_name AS n FROM stock_adjustments");
  assert.deepEqual({ ...adj }, { reason: "DAMAGED", q: -1, n: "SO-a-01, Webbing done" });
  const done = ok(await call("GET", `/api/work-orders/${doc.id}`));
  assert.deepEqual([done.status, done.qty, done.doneQty], ["DONE", 1, 1], "its production order did make it");
  assert.deepEqual([done.lines[0].doneQty, done.lines[0].cards[0].status], [1, "DONE_BEFORE"], "BUG-885: the line says the same");
  assert.equal((await need(call, "WOOD_CUT")).toMakeQty, 1);
  assert.equal((await damaged(call, card, "same")).body.replayed, true);
  assert.equal(count(db, "stock_adjustments"), 1);

  await make(call, "WOOD_CUT", 1);
  await finish(call, db, a, "WEBBING", { pic1Id: "w2", completedDate: "2026-12-20" });
  assert.deepEqual([webbing(db), issues(db, a)], [96, 4], "material twice");
  assert.equal(labour(db).min, before.min * 2);
  assert.deepEqual(await balance(db), []);
  const both = labour(db).sen;
  assert.equal(both, before.sen * 2);
  // Another order's damaged piece is not this order's cost.
  db.raw.exec("INSERT INTO cost_ledger (id, date, type, item_type, item_id, qty, direction, unit_cost_sen, total_cost_sen, ref_type, ref_id) VALUES ('other', '2026-12-01', 'LABOR_POSTED', 'WIP', 'another-order', 1, 'IN', 999, 999, 'JOB_CARD', 'damaged:x:y')");
  lotTables(db);
  await postProductionOrderCompletion(db, a);
  await postProductionOrderCompletion(db, a);
  assert.deepEqual(all(db, "SELECT material_cost_sen AS m, labor_cost_sen AS l, unit_cost_sen AS u FROM fg_batches").map((r) => ({ ...r })),
    [{ m: 40, l: both, u: 40 + both }], "the finished goods lot carries both pieces");
  assert.equal(one(db, "SELECT total_cost_sen AS sen FROM cost_ledger WHERE type = 'FG_COMPLETED'").sen, 40 + both);
});

t("damaged: used pieces name the step to pick; lines are saved together or not at all", async (db, call) => {
  const a = await sofa(db, "a", 1), z = await sofa(db, "z", 1);
  await finish(call, db, a, "FRAMING");
  await finish(call, db, z, "WOOD_CUT");
  const id = (po, d) => arms(db, po, d).id;
  const no = await damaged(call, [id(z, "WOOD_CUT"), id(a, "WOOD_CUT"), id(a, "WEBBING")]);
  assert.deepEqual([no.status, no.body.errors.map((e) => e.line)], [400, [2, 3]]);
  assert.match(no.body.errors[0].message, /Framing has already used this piece. Pick the Framing piece/);
  assert.equal(status(db, id(z, "WOOD_CUT")), "COMPLETED");
  const line = { jobCardId: id(z, "WOOD_CUT"), direction: "OUT", reason: "DAMAGED" };
  for (const more of [{ direction: "IN" }, { reason: "NOPE" }, { qty: 2 }]) {
    assert.equal((await call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{ ...line, ...more }] })).status, 400);
  }
  const list = await call("GET", "/api/order-pieces/finished?q=so-a");
  assert.deepEqual([list.body.total, list.body.data[0].jobCardId, list.body.data[0].reason], [1, id(a, "FRAMING"), ""]);
  assert.deepEqual((await call("GET", "/api/order-pieces/finished?limit=1&page=2")).body.data.length, 1);
  assert.equal((await call("GET", "/api/order-pieces/finished?dept=WEBBING")).body.total, 0);
  assert.equal((await damaged(call, [id(z, "WOOD_CUT"), id(a, "FRAMING")])).status, 201);
  assert.deepEqual(await balance(db), []);
});

t("two people write off one piece at once: once", async (db, call) => {
  const a = await sofa(db, "a", 1);
  const card = await finish(call, db, a, "WEBBING");
  const two = await Promise.all([damaged(call, card), damaged(call, card)]);
  const codes = two.map((r) => r.status).sort();
  assert.ok(codes[0] === 201 && [400, 409].includes(codes[1]), JSON.stringify(two.map((r) => r.body)));
  assert.equal(count(db, "stock_adjustments"), 1);
  assert.deepEqual(await balance(db), []);
});

t("orders issued as a whole in the old way still take one piece's material per piece made", async (db, call) => {
  const a = await sofa(db, "a", 60), z = await sofa(db, "z", 1);
  await finish(call, db, a, "WEBBING");
  // The right arms use no webbing here, so the two metres are the whole issue.
  db.raw.exec("DELETE FROM rm_consume_marks");
  ok(await swap(call, arms(db, z, "WEBBING").id, arms(db, a, "WEBBING").id));
  assert.equal(count(db, "rm_consume_marks"), 0);
  await finish(call, db, a, "WEBBING");
  assert.equal(webbing(db), 98, "the order that was issued takes nothing more");
  const { consumeRawMaterialsForPO } = await import("../src/api/lib/po-cost-cascade.ts");
  await consumeRawMaterialsForPO(db, z);
  assert.equal(webbing(db), 96, "the other takes its own when it is finished");
  ok({ status: 200, body: (await damaged(call, arms(db, a, "WEBBING").id)).body });
  await finish(call, db, a, "WEBBING");
  assert.equal(webbing(db), 94, "a damaged piece takes material again");
});
