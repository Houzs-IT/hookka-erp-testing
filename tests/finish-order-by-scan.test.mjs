// A scan that finishes an order whose fabric is in stock (BUG-2026-12-27-060015).
// Live answers a stored 40.300000000000004 as 40.3, fifteen digits. The issue of raw
// material compares what it read with what is stored, so a batch with such a
// fraction refuses every issue. Real routes, as the phone calls them.
import assert from "node:assert/strict";
import test from "node:test";
import { all, count, one, order, T1, T2 } from "./_work-order-db.mjs";
import { onShift, openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import { postProductionOrdersCompletion } from "../src/api/lib/fg-completion.ts";
import { findOrdersLeft, finishOrdersLeft } from "../src/api/lib/finish-left-orders.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const FABRIC = { code: "", name: "Fabric (from order)", qty: 4, unit: "MTR", autoDetect: "FABRIC" };
const FRACTION = 40.1 + 0.2; // 40.300000000000004

const digits15 = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "number" ? Number(v.toPrecision(15)) : v]));
const asLive = (st) => ({
  ...st,
  bind: (...a) => asLive(st.bind(...a)),
  all: async () => ({ results: (await st.all()).results.map(digits15) }),
  first: async () => digits15(await st.first()),
  exec: () => { const r = st.exec(); return { ...r, results: r.results.map(digits15) }; },
});

/** The database as on live: numbers come back with fifteen digits, there is a
 *  Floor, and the bed's fabric is in stock in a batch of `metres`. */
function openLiveLike(metres = FRACTION) {
  const db = openPackDb();
  const prepare = db.prepare;
  db.prepare = (sql) => asLive(prepare(sql));
  db.raw.exec("INSERT INTO rack_locations (id, rack, position) VALUES ('floor', 'Floor', '1')");
  const bom = one(db, "SELECT id, wip_components AS w FROM bom_templates WHERE product_code = ?", BED.code);
  const tree = JSON.parse(bom.w);
  tree[0].materials = [FABRIC];
  db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(tree), bom.id);
  if (metres) db.raw.prepare("INSERT INTO rm_batches (id, rm_id, source, received_date, original_qty, remaining_qty, unit_cost_sen) VALUES ('b2', 'rm2', 'OPENING', '2026-01-01', 100, ?, 500)").run(metres);
  return db;
}

/** An order with everything done but its Upholstery card. */
async function lastCard(db, id = "o1", bed = BED) {
  const [po] = await order(db, id, "2027-01-01", [bed]);
  const card = one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = 'UPHOLSTERY'", po);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND id <> ?").run(today(), po, card.id);
  return { po, card };
}
/** A finished order nobody put in stock. */
async function leftOrder(db, id = "o1") {
  const [po] = await order(db, id, "2027-01-01", [BED]);
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ?").run(today(), po);
  db.raw.prepare("UPDATE production_orders SET status = 'COMPLETED', completed_date = ? WHERE id = ?").run(today(), po);
  return po;
}
const scan = (db, { po, card }, workerId, token) =>
  packApp(db)("POST", `/api/production-orders/${po}/scan-complete`, { workerId, jobCardId: card.id }, token);
const goods = (db, po) => ({
  boxes: count(db, "fg_units WHERE po_id = ?", po),
  lots: count(db, "fg_batches WHERE production_order_id = ?", po),
  posted: count(db, "cost_ledger WHERE type = 'FG_COMPLETED' AND ref_id = ?", po),
  wip: count(db, "cost_ledger WHERE type = 'WIP_COMPLETED' AND ref_id = ?", po),
  place: one(db, "SELECT racking_number AS r FROM production_orders WHERE id = ?", po).r,
});
const IN_STOCK = { boxes: 3, lots: 1, posted: 1, wip: 1, place: "Floor" };
const NOTHING = { boxes: 0, lots: 0, posted: 0, wip: 0, place: "" };
const statusOf = (db, table, id) => one(db, `SELECT status FROM ${table} WHERE id = ?`, id).status;
const issued = (db) => all(db, "SELECT ref_id, qty FROM cost_ledger WHERE type = 'RM_ISSUE'").map((r) => ({ ...r }));

test("the scan that finishes an order answers, and its goods are in stock on the Floor", async () => {
  const db = openLiveLike();
  const last = await lastCard(db);
  onShift(db, "w1", "UPHOLSTERY");
  onShift(db, "w2", "UPHOLSTERY");
  const res = await scan(db, last, "w1", T1);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 600));
  assert.equal(statusOf(db, "production_orders", last.po), "COMPLETED");
  assert.equal(statusOf(db, "sales_orders", "o1"), "READY_TO_SHIP");
  assert.deepEqual(goods(db, last.po), IN_STOCK);
  // As before: this fabric stays on the books (owner 2026-12-24).
  assert.deepEqual(issued(db), []);
  assert.equal(one(db, "SELECT remaining_qty AS q FROM rm_batches WHERE id = 'b2'").q, FRACTION);

  // The second person of the card posts the goods again, and finds them there.
  db.raw.exec("UPDATE piece_pics SET last_scan_at = '2026-01-01T00:00:00Z'"); // not the same scan twice
  const second = await scan(db, last, "w2", T2);
  assert.equal(second.status, 200, JSON.stringify(second.body).slice(0, 600));
  assert.deepEqual(goods(db, last.po), IN_STOCK);
});

test("a batch without such a fraction is issued as before", async () => {
  const db = openLiveLike(40);
  const last = await lastCard(db);
  onShift(db, "w1", "UPHOLSTERY");
  assert.equal((await scan(db, last, "w1", T1)).status, 200);
  assert.deepEqual(goods(db, last.po), IN_STOCK);
  assert.deepEqual(issued(db), [{ ref_id: last.po, qty: 8 }]);
});

test("of two orders finished in one save, only the one at fault goes without its material", async () => {
  const db = openLiveLike();
  db.raw.exec("INSERT INTO raw_materials (id, item_code, description, balance_qty, is_active) VALUES ('rm3', 'BF-2', 'Other fabric', 100, 1)");
  db.raw.exec("INSERT INTO rm_batches (id, rm_id, source, received_date, original_qty, remaining_qty, unit_cost_sen) VALUES ('b3', 'rm3', 'OPENING', '2026-01-01', 100, 100, 500)");
  const stuck = await leftOrder(db);
  const fine = (await lastCard(db, "o2", { ...BED, fabric: "BF-2" })).po;
  const { failed, notTaken } = await postProductionOrdersCompletion(db, [stuck, fine]);
  assert.equal(failed.size, 0);
  assert.deepEqual([...notTaken.keys()], [stuck]);
  assert.deepEqual([goods(db, stuck), goods(db, fine)], [IN_STOCK, IN_STOCK]);
  assert.deepEqual(issued(db), [{ ref_id: fine, qty: 8 }]);
});

test("the office is told once, in words, that the material was not taken", async () => {
  const db = openLiveLike();
  const [po] = await order(db, "o1", "2027-01-01", [BED]);
  const cards = all(db, "SELECT id, department_code AS d FROM job_cards WHERE production_order_id = ?", po);
  const cut = cards.find((c) => c.d === "FAB_CUT");
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ? WHERE production_order_id = ? AND id <> ?").run(today(), po, cut.id);
  const res = await packApp(db)("PATCH", `/api/production-orders/${po}`, { jobCardId: cut.id, status: "COMPLETED", completedDate: today() });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 600));
  assert.deepEqual(res.body.movementErrors, ["Raw material was not taken from stock, so this job is under-costed."]);
  assert.deepEqual(goods(db, po), IN_STOCK);
});

test("a connection lost while the goods are posted does not fail the scan; the five-minute job posts them", async () => {
  const db = openLiveLike(0);
  const last = await lastCard(db);
  onShift(db, "w1", "UPHOLSTERY");
  const batch = db.batch;
  const lost = Object.assign(new Error("write CONNECTION_CLOSED db:5432"), { code: "CONNECTION_CLOSED" });
  db.batch = async (st) => { if (st.some((s) => /INTO fg_(units|batches)/.test(s.text))) throw lost; return batch(st); };
  const res = await scan(db, last, "w1", T1);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 600));
  assert.equal(statusOf(db, "job_cards", last.card.id), "COMPLETED");
  assert.deepEqual(goods(db, last.po), NOTHING);

  assert.deepEqual(await finishOrdersLeft(db), { left: 1, done: 0, failed: 1 });
  db.batch = batch;
  assert.deepEqual(await finishOrdersLeft(db), { left: 1, done: 1, failed: 0 });
  assert.deepEqual(goods(db, last.po), IN_STOCK);
  assert.equal(statusOf(db, "sales_orders", "o1"), "READY_TO_SHIP");
  assert.deepEqual(await finishOrdersLeft(db), { left: 0, done: 0, failed: 0 });
});

const onDelivery = (status) => (db, po) => db.raw.exec(`INSERT INTO delivery_orders (id, status) VALUES ('d1', '${status}');
  INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id) VALUES ('di1', 'd1', '${po}')`);
const onNote = (status) => (db, po) => db.raw.exec(`INSERT INTO consignment_notes (id, status) VALUES ('n1', '${status}');
  INSERT INTO consignment_items (id, consignment_note_id, production_order_id) VALUES ('ci1', 'n1', '${po}')`);
const LEFT_ALONE = {
  "it left on a delivery order": onDelivery("DISPATCHED"),
  "it was invoiced": onDelivery("INVOICED"),
  "it left on a consignment note": onNote("PARTIALLY_SOLD"),
  "a box is on the lorry": (db, po) => db.raw.exec(`INSERT INTO fg_units (id, po_id, status) VALUES ('u1', '${po}', 'LOADED')`),
  "it was finished more than a week ago": (db, po) => db.raw.exec(`UPDATE production_orders SET completed_date = '2026-01-05' WHERE id = '${po}'`),
  "it is dead stock": (db, po) => db.raw.exec(`INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_adjustment_id, created_at) VALUES ('${po}', 'hookka', 'P', 'a1', '2026-12-26')`),
  "it is a part made for stock": (db, po) => db.raw.exec(`INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, is_stock, qty, added_status) VALUES ('w', 'x', 1, '${po}', 1, 1, 'WAITING')`),
};
const PICKED_UP = {
  "its delivery order is a draft": onDelivery("DRAFT"),
  "its delivery order was cancelled": onDelivery("CANCELLED"),
  "its consignment note has not left": onNote("ACTIVE"),
};
test("the five-minute job leaves goods alone that are not in the factory, and takes those that are", async () => {
  for (const [why, mark] of Object.entries(LEFT_ALONE)) {
    const db = openLiveLike(0);
    mark(db, await leftOrder(db));
    assert.deepEqual(await findOrdersLeft(db), [], why);
  }
  for (const [why, mark] of Object.entries(PICKED_UP)) {
    const db = openLiveLike(0);
    const po = await leftOrder(db);
    mark(db, po);
    assert.deepEqual((await findOrdersLeft(db)).map((o) => o.id), [po], why);
  }
});
