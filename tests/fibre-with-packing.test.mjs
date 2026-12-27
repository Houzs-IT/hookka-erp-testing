// Owner 2026-12-27: when Packing is finished, Fibre is finished too, with nobody's
// name on it; the Fibre worker who scans the sticker later signs that step.
// Real routes, real SQL, as the phone and the office call them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { all, balance, count, one, order, T1, T2 } from "./_work-order-db.mjs";
import { onShift, openPackDb, packApp, packVer, today } from "./_worker-pack-db.mjs";
import { finishFibreLeft, finishFibreWithPacking } from "../src/api/lib/fibre-with-packing.ts";
import { completePartialScans } from "../src/api/lib/complete-partial-scans.ts";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { nothingLeft } = await import("../src/pages/worker/scan-notices.ts");

const SOFA = { code: "5531-2A(LHF)", size: "28" }; // its Fibre card is two cushions
const PILLOW = { code: "5543-LONG PILLOW" };
const YESTERDAY = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);

function open() {
  const db = openPackDb();
  db.raw.exec("INSERT INTO rack_locations (id, rack, position) VALUES ('floor', 'Floor', '1')");
  // The Fibre step takes a material of its own.
  db.raw.exec("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm9', 'FIB', 'Fibre fill', 'S.FIBRE', 'KG', 100, 'ACTIVE', 1)");
  db.raw.exec("INSERT INTO rm_batches (id, rm_id, source, received_date, original_qty, remaining_qty, unit_cost_sen, created_at) VALUES ('b9', 'rm9', 'OPENING', '2026-01-01', 100, 100, 50, '')");
  const bom = one(db, "SELECT id, wip_components AS w FROM bom_templates WHERE product_code = ?", SOFA.code);
  const tree = JSON.parse(bom.w);
  const walk = (n) => {
    if (n.processes.some((p) => p.deptCode === "FIBRE")) n.materials = [{ code: "FIB", name: "Fibre fill", inventoryCode: "FIB", qty: 1 }];
    n.children.forEach(walk);
  };
  tree.forEach(walk);
  db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(tree), bom.id);
  return db;
}
const cardOf = (db, po, dept) => one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = ? ORDER BY id LIMIT 1", po, dept);
/** An order on which everything is done (yesterday) but the cards of `open`. */
async function packedBut(db, { id = "o1", item = SOFA, open = ["FIBRE", "PACKING"] } = {}) {
  const [po] = await order(db, id, "2027-01-01", [item]);
  db.raw.prepare(`UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code NOT IN (${open.map(() => "?").join(", ")})`).run(YESTERDAY, po, ...open);
  return { po, fibre: cardOf(db, po, "FIBRE"), packing: cardOf(db, po, "PACKING") };
}
/** A second box on the order. */
function secondBox(db, packing) {
  const row = { ...packing, id: `${packing.id}-2`, wip_key: "BOX2" };
  const cols = Object.keys(row);
  db.raw.prepare(`INSERT INTO job_cards (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...Object.values(row));
  return row;
}
const scan = (db, po, card, workerId, token, more = {}) =>
  packApp(db)("POST", `/api/production-orders/${po}/scan-complete`, { workerId, jobCardId: card.id, ...more }, token);
const office = (db, po, card, body) => packApp(db)("PATCH", `/api/production-orders/${po}`, { jobCardId: card.id, ...body });
const okay = (res) => assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 900));
const state = (db, id) => ({ ...one(db, "SELECT status, completed_date AS day, completed_at AS at, pic1_id AS who FROM job_cards WHERE id = ?", id) });
const names = (db, id) => all(db, "SELECT pic1_id AS a, pic2_id AS b FROM piece_pics WHERE job_card_id = ? ORDER BY piece_no", id).map((r) => [r.a || null, r.b || null]);
const poOf = (db, po) => ({ ...one(db, "SELECT status, progress, completed_date AS day, racking_number AS place FROM production_orders WHERE id = ?", po) });
const moves = (db, id) => count(db, "wip_cascade_log WHERE job_card_id = ? AND to_status = 'COMPLETED'", id);
const labour = (db, id) => all(db, "SELECT worker_id AS who, qty, total_cost_sen AS sen, date FROM cost_ledger WHERE type = 'LABOR_POSTED' AND ref_id = ?", id).map((r) => ({ ...r, date: String(r.date).slice(0, 10) }));
const issued = (db) => all(db, "SELECT ref_id AS po, qty FROM cost_ledger WHERE type = 'RM_ISSUE' AND item_id = 'rm9' ORDER BY ref_id").map((r) => ({ ...r }));
const events = (db, id) => all(db, "SELECT event_type AS what, actor_name AS who, source FROM job_card_events WHERE job_card_id = ? ORDER BY ts, event_type DESC", id).map((r) => ({ ...r }));
const boxes = (db, po) => count(db, "fg_batches WHERE production_order_id = ?", po);
const pastDebounce = (db) => db.raw.exec("UPDATE piece_pics SET last_scan_at = '2026-01-01T00:00:00Z'");

test("the Packing scan finishes the open Fibre card without a name, and with it the order", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  onShift(db, "w1", "PACKING");
  okay(await scan(db, po, packing, "w1", T1));
  const pack = state(db, packing.id);
  assert.equal(pack.who, "w1");
  assert.deepEqual(state(db, fibre.id), { status: "COMPLETED", day: today(), at: pack.at, who: null });
  assert.ok(pack.at);
  assert.deepEqual(names(db, fibre.id), [[null, null], [null, null]]);
  assert.deepEqual(poOf(db, po), { status: "COMPLETED", progress: 100, day: today(), place: "Floor" });
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'o1'").status, "READY_TO_SHIP");
  assert.equal(boxes(db, po), 1);
  // Posted once, like any finished card.
  assert.equal(moves(db, fibre.id), 1);
  assert.equal(labour(db, fibre.id).length, 1);
  assert.equal(issued(db).length, 1);
  assert.deepEqual(events(db, fibre.id), [
    { what: "STATUS_CHANGED", who: "System: finished with Packing", source: "system" },
    { what: "COMPLETED_DATE_SET", who: "System: finished with Packing", source: "system" },
  ]);
  // Again: nothing left to do.
  assert.deepEqual(await finishFibreWithPacking(db, [po]), []);
  assert.deepEqual(await finishFibreLeft(db), { orders: 0, older: 0, cards: [] });
  assert.equal(moves(db, fibre.id), 1);
});

test("it books what the office books when it dates the Fibre card without a name", async () => {
  const booked = async (finish) => {
    const db = open();
    const o = await packedBut(db);
    await finish(db, o);
    assert.equal(poOf(db, o.po).status, "COMPLETED");
    return {
      labour: labour(db, o.fibre.id), material: issued(db).map((r) => r.qty),
      wip: all(db, "SELECT code, stock_qty AS q FROM wip_items ORDER BY code").map((r) => ({ ...r })),
      goods: all(db, "SELECT type, qty, total_cost_sen AS sen FROM cost_ledger WHERE ref_id = ? AND type IN ('FG_COMPLETED', 'WIP_COMPLETED') ORDER BY type", o.po).map((r) => ({ ...r })),
      off: (await balance(db)).length,
    };
  };
  const done = { status: "COMPLETED", completedDate: today() };
  const byRule = await booked(async (db, o) => okay(await office(db, o.po, o.packing, done)));
  const byOffice = await booked(async (db, o) => {
    okay(await office(db, o.po, o.fibre, done));
    okay(await office(db, o.po, o.packing, done));
  });
  assert.deepEqual(byRule, byOffice);
  assert.equal(byRule.labour.length, 1);
  assert.equal(byRule.material.length, 1);
});

test("the office finishes Packing, one card or many: Fibre gets the date of Packing", async () => {
  const db = open();
  const a = await packedBut(db, { id: "o1" });
  const b = await packedBut(db, { id: "o2" });
  const c = await packedBut(db, { id: "o3" });
  const res = await office(db, a.po, a.packing, { status: "COMPLETED", completedDate: YESTERDAY });
  okay(res);
  assert.deepEqual(state(db, a.fibre.id), { status: "COMPLETED", day: YESTERDAY, at: null, who: null });
  assert.equal(poOf(db, a.po).status, "COMPLETED");
  const bulk = await packApp(db)("POST", "/api/production-orders/bulk-patch", {
    patches: [b, c].map((o) => ({ poId: o.po, jobCardId: o.packing.id, status: "COMPLETED", completedDate: today() })),
  });
  okay(bulk);
  for (const o of [b, c]) {
    assert.equal(state(db, o.fibre.id).status, "COMPLETED");
    assert.deepEqual([poOf(db, o.po).status, boxes(db, o.po), moves(db, o.fibre.id)], ["COMPLETED", 1, 1]);
  }
  assert.equal(issued(db).length, 3);
});

test("not before the last box, and another open step stays open", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db, { open: ["FIBRE", "PACKING", "WEBBING"] });
  const second = secondBox(db, packing);
  onShift(db, "w1", "PACKING");
  // The lock on the unfinished webbing is not what this is about.
  const done = { status: "COMPLETED", completedDate: today(), unlock: { reason: "Work was done, not recorded" } };
  okay(await office(db, po, packing, done));
  assert.equal(state(db, fibre.id).status, "WAITING");
  okay(await office(db, po, second, done));
  assert.equal(state(db, fibre.id).status, "COMPLETED");
  assert.equal(count(db, "job_cards WHERE production_order_id = ? AND department_code = 'WEBBING' AND status <> 'COMPLETED'", po), 4);
  assert.notEqual(poOf(db, po).status, "COMPLETED");
  assert.equal(boxes(db, po), 0);
});

test("two boxes scanned in the same second finish Fibre once", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  const second = secondBox(db, packing);
  onShift(db, "w1", "PACKING");
  onShift(db, "w2", "PACKING");
  const both = await Promise.all([scan(db, po, packing, "w1", T1), scan(db, po, second, "w2", T2)]);
  both.forEach(okay);
  assert.equal(state(db, fibre.id).status, "COMPLETED");
  assert.deepEqual([moves(db, fibre.id), labour(db, fibre.id).length, issued(db).length, boxes(db, po)], [1, 1, 1, 1]);
  assert.equal(count(db, "job_card_events WHERE job_card_id = ? AND event_type = 'STATUS_CHANGED'", fibre.id), 1);
  assert.equal(poOf(db, po).status, "COMPLETED");
});

test("the Fibre worker's later scan puts their name on the whole line, and changes nothing else", async () => {
  for (const more of [{ pieceNo: 2 }, { completeWholeCard: true }]) {
    const db = open();
    const { po, fibre, packing } = await packedBut(db);
    okay(await office(db, po, packing, { status: "COMPLETED", completedDate: YESTERDAY }));
    const before = { card: state(db, fibre.id), money: count(db, "cost_ledger"), moves: moves(db, fibre.id), order: poOf(db, po) };
    onShift(db, "w1", "FIBRE");
    onShift(db, "w2", "FIBRE");
    const ver = packVer(db, "w1");
    // The phone offers Complete for it.
    assert.equal(nothingLeft((k) => k, { departmentCode: "FIBRE", status: "COMPLETED", piecePics: [{}, {}] }, {}, { workerId: "w1", piece: { pieceNo: 2, totalPieces: 2 } }), null);
    okay(await scan(db, po, fibre, "w1", T1, more));
    assert.deepEqual(state(db, fibre.id), { ...before.card, who: "w1" });
    assert.deepEqual(names(db, fibre.id), [["w1", null], ["w1", null]]);
    assert.deepEqual([count(db, "cost_ledger"), moves(db, fibre.id), poOf(db, po)], [before.money, before.moves, before.order]);
    assert.ok(packVer(db, "w1") > ver, "their own pages are renewed");
    assert.deepEqual(events(db, fibre.id).filter((e) => e.source === "scan").map((e) => e.what), ["PIC_ASSIGNED"]);
    // A second Fibre worker helped: they come second, as on any card.
    pastDebounce(db);
    okay(await scan(db, po, fibre, "w2", T2, { pieceNo: 1 }));
    assert.deepEqual(names(db, fibre.id)[0], ["w1", "w2"]);
  }
});

test("Scan many signs it too", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  okay(await office(db, po, packing, { status: "COMPLETED", completedDate: YESTERDAY }));
  onShift(db, "w1", "FIBRE");
  const res = await packApp(db)("POST", "http://erp.hookka.com/api/worker/work-order/complete", {
    stickers: [{ key: "k", poId: po, route: "scan-complete", body: { jobCardId: fibre.id, pieceNo: 1 } }],
  }, T1);
  okay(res);
  assert.equal(res.body.data[0].ok, true, JSON.stringify(res.body));
  assert.deepEqual(names(db, fibre.id), [["w1", null], ["w1", null]]);
  assert.equal(state(db, fibre.id).day, YESTERDAY);
});

test("a Fibre card the office finished itself is signed piece by piece, as before", async () => {
  const db = open();
  const { po, fibre } = await packedBut(db);
  okay(await office(db, po, fibre, { status: "COMPLETED", completedDate: YESTERDAY }));
  onShift(db, "w1", "FIBRE");
  okay(await scan(db, po, fibre, "w1", T1, { pieceNo: 2 }));
  assert.deepEqual(names(db, fibre.id), [[null, null], ["w1", null]]);
});

test("a name picked in the office for the waiting card does not stay on it", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  db.raw.prepare("UPDATE job_cards SET pic1_id = 'w3', pic1_name = 'Third' WHERE id = ?").run(fibre.id);
  okay(await office(db, po, packing, { status: "COMPLETED", completedDate: today() }));
  assert.equal(state(db, fibre.id).who, null);
  assert.deepEqual(labour(db, fibre.id).map((l) => l.who), [null]);
});

test("the pillows of one carton take their Fibre with them", async () => {
  const db = open();
  const pos = await order(db, "o1", "2027-01-01", [PILLOW, PILLOW]);
  for (const po of pos) db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND department_code NOT IN ('FIBRE', 'PACKING')").run(YESTERDAY, po);
  onShift(db, "w1", "PACKING");
  okay(await scan(db, pos[0], cardOf(db, pos[0], "PACKING"), "w1", T1));
  for (const po of pos) {
    assert.deepEqual([state(db, cardOf(db, po, "FIBRE").id).status, state(db, cardOf(db, po, "FIBRE").id).who, poOf(db, po).status], ["COMPLETED", null, "COMPLETED"]);
  }
});

test("a half-scanned Packing card completed for the office takes Fibre with it", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, completed_at) VALUES (?, 1, 'w1', 'First', ?)").run(packing.id, `${YESTERDAY}T04:00:00.000Z`);
  const out = await completePartialScans(db, "hookka", true);
  assert.deepEqual([out.finishedOrders, state(db, fibre.id).day], [[po], YESTERDAY]);
});

test("the job finishes packed orders before it posts goods that are left", () => {
  const src = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const step = src.slice(src.indexOf('steps.push(["finishedGoods"'), src.indexOf('steps.push(["deptCompleted"'));
  assert.ok(step.indexOf("await finishFibreLeft(") > 0 && step.indexOf("await finishFibreLeft(") < step.indexOf("await finishOrdersLeft("));
});

/** Packed some other way: the rule was never asked. */
const left = (db, o = {}) => packedBut(db, { ...o, open: ["FIBRE", ...(o.open ?? [])] });
test("the five-minute job finishes packed orders with only Fibre open, a few at a time", async () => {
  const db = open();
  const orders = [];
  for (let i = 1; i <= 6; i++) orders.push(await left(db, { id: `o${i}` }));
  const other = await left(db, { id: "o7", open: ["UPHOLSTERY"] });
  assert.equal((await finishFibreLeft(db, () => false)).orders, 0);
  const first = await finishFibreLeft(db);
  assert.equal(first.orders, 5);
  assert.equal((await finishFibreLeft(db)).orders, 1);
  assert.equal((await finishFibreLeft(db)).orders, 0);
  for (const o of orders) {
    assert.deepEqual(state(db, o.fibre.id), { status: "COMPLETED", day: YESTERDAY, at: null, who: null });
    assert.deepEqual(poOf(db, o.po), { status: "COMPLETED", progress: 100, day: YESTERDAY, place: "Floor" });
    assert.deepEqual([boxes(db, o.po), moves(db, o.fibre.id)], [1, 1]);
  }
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'o1'").status, "READY_TO_SHIP");
  assert.equal(state(db, other.fibre.id).status, "WAITING");
});

test("an order packed in an earlier month is only counted: its goods would change a closed month", async () => {
  const db = open();
  const old = await left(db, { id: "o1" });
  const fresh = await left(db, { id: "o2" });
  const packedOn = (po, day) => db.raw.prepare("UPDATE job_cards SET completed_date = ? WHERE production_order_id = ? AND department_code = 'PACKING'").run(day, po);
  const daysAgo = (n) => new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86400e3).toISOString().slice(0, 10);
  packedOn(old.po, daysAgo(40));
  packedOn(fresh.po, daysAgo(6)); // in the week before, also over a change of month
  const { orders, older } = await finishFibreLeft(db);
  assert.deepEqual([orders, older], [1, 1]);
  assert.deepEqual([state(db, old.fibre.id).status, state(db, fresh.fibre.id).day, boxes(db, old.po)], ["WAITING", daysAgo(6), 0]);
});

test("asked twice at the same moment, over two connections, one of them finishes the card", async () => {
  const db = open();
  const { po, fibre } = await left(db);
  const answers = await Promise.all([db, db.another?.() ?? db].map((handle) => finishFibreWithPacking(handle, [po])));
  assert.equal(answers.flat().length, 1);
  assert.deepEqual([moves(db, fibre.id), labour(db, fibre.id).length, issued(db).length], [1, 1, 1]);
  assert.equal(count(db, "job_card_events WHERE job_card_id = ?", fibre.id), 2);
});

test("goods that already left only get their status", async () => {
  const db = open();
  const { po } = await left(db);
  db.raw.exec(`INSERT INTO delivery_orders (id, status) VALUES ('d1', 'INVOICED');
    INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id) VALUES ('di1', 'd1', '${po}');
    UPDATE sales_orders SET status = 'INVOICED' WHERE id = 'o1'`);
  assert.equal((await finishFibreLeft(db)).orders, 1);
  assert.deepEqual([poOf(db, po).status, boxes(db, po), one(db, "SELECT status FROM sales_orders WHERE id = 'o1'").status], ["COMPLETED", 0, "INVOICED"]);
});

const ISSUES = "CREATE TABLE IF NOT EXISTS outsource_issues (id TEXT, org_id TEXT, worker_id TEXT, item_key TEXT, qr_raw TEXT, production_order_id TEXT, po_no TEXT, status TEXT)";
const outside = (status) => (db, { fibre }) => {
  db.raw.exec(ISSUES);
  db.raw.exec(`INSERT INTO outsource_issue_cards (issue_id, job_card_id, org_id) VALUES ('i1', '${fibre.id}', 'hookka');
    INSERT INTO outsource_issues (id, org_id, worker_id, item_key, qr_raw, production_order_id, po_no, status) VALUES ('i1', 'hookka', 'w3', 'k', 'q', '${fibre.production_order_id}', 'P', '${status}')`);
};
const LEFT_ALONE = {
  "the order is on hold": (db, { po }) => db.raw.exec(`UPDATE production_orders SET status = 'ON_HOLD' WHERE id = '${po}'`),
  "the order is cancelled": (db, { po }) => db.raw.exec(`UPDATE production_orders SET status = 'CANCELLED' WHERE id = '${po}'`),
  "it is dead stock": (db, { po }) => db.raw.exec(`INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_adjustment_id, created_at) VALUES ('${po}', 'hookka', 'P', 'a1', '2026-12-26')`),
  "the Fibre is at an outsource worker": outside("INCOMPLETE"),
  "QC sent the Fibre back": (db, { fibre }) => db.raw.exec(`UPDATE job_cards SET status = 'BLOCKED' WHERE id = '${fibre.id}'`),
};
test("orders on hold, cancelled, dead stock, outsourced and blocked Fibre are left alone", async () => {
  for (const [why, mark] of Object.entries(LEFT_ALONE)) {
    const db = open();
    const o = await left(db);
    mark(db, o);
    const before = state(db, o.fibre.id);
    assert.deepEqual(await finishFibreWithPacking(db, [o.po]), [], why);
    assert.equal((await finishFibreLeft(db)).orders, 0, why);
    assert.deepEqual(state(db, o.fibre.id), before, why);
  }
  const db = open();
  const o = await left(db);
  outside("COMPLETED")(db, o); // it came back
  assert.equal((await finishFibreWithPacking(db, [o.po])).length, 1);
});

test("taking Packing back leaves Fibre finished", async () => {
  const db = open();
  const { po, fibre, packing } = await packedBut(db);
  okay(await office(db, po, packing, { status: "COMPLETED", completedDate: today() }));
  okay(await office(db, po, packing, { status: "WAITING", completedDate: "" }));
  assert.equal(state(db, packing.id).status, "WAITING");
  assert.equal(state(db, fibre.id).status, "COMPLETED");
  // Packed again: Fibre is not booked a second time.
  okay(await office(db, po, packing, { status: "COMPLETED", completedDate: today() }));
  assert.deepEqual([moves(db, fibre.id), labour(db, fibre.id).length], [1, 1]);
});

test("a headboard-only bed: the divan cards nobody works on hold nothing back and stay as they are", async () => {
  for (const way of ["scan", "job"]) {
    const db = open();
    const { po, fibre, packing } = way === "scan" ? await packedBut(db) : await left(db);
    db.raw.prepare("UPDATE production_orders SET item_category = 'BEDFRAME', special_order = 'Headboard Only' WHERE id = ?").run(po);
    const divan = [fibre, packing].map((card) => secondBox(db, { ...card, status: "WAITING", completed_date: null, wip_type: "DIVAN" }));
    onShift(db, "w1", "PACKING");
    if (way === "scan") okay(await scan(db, po, packing, "w1", T1));
    else assert.equal((await finishFibreLeft(db)).orders, 1);
    assert.equal(state(db, fibre.id).status, "COMPLETED", way);
    assert.deepEqual(divan.map((card) => state(db, card.id).status), ["WAITING", "WAITING"], way);
    assert.deepEqual([poOf(db, po).status, boxes(db, po)], ["COMPLETED", 1], way);
  }
});

test("a complete bed whose divan is not packed yet is not read card by card by the job", async () => {
  const db = open();
  const { po, fibre, packing } = await left(db);
  db.raw.prepare("UPDATE production_orders SET item_category = 'BEDFRAME' WHERE id = ?").run(po);
  secondBox(db, { ...packing, status: "WAITING", completed_date: null, wip_type: "DIVAN" });
  const asked = [];
  const prepare = db.prepare;
  db.prepare = (sql) => (asked.push(sql), prepare(sql));
  assert.equal((await finishFibreLeft(db)).orders, 0);
  assert.equal(asked.length, 1);
  assert.equal(state(db, fibre.id).status, "WAITING");
});

test("Packing and Fibre dated in one save: the name given for Fibre stays, in either order", async () => {
  for (const turn of [0, 1]) {
    const db = open();
    const { po, fibre, packing } = await packedBut(db);
    const patches = [
      { poId: po, jobCardId: packing.id, status: "COMPLETED", completedDate: today() },
      { poId: po, jobCardId: fibre.id, status: "COMPLETED", completedDate: YESTERDAY, pic1Id: "w2" },
    ];
    okay(await packApp(db)("POST", "/api/production-orders/bulk-patch", { patches: turn ? patches.reverse() : patches }));
    const card = state(db, fibre.id);
    assert.deepEqual([card.status, card.day, card.who], ["COMPLETED", YESTERDAY, "w2"]);
    assert.deepEqual([poOf(db, po).status, moves(db, fibre.id), labour(db, fibre.id).length], ["COMPLETED", 1, 1]);
  }
});
