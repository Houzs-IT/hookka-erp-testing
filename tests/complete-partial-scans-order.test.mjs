// The half-scanned cards of before 26 Dec are completed for the office (owner,
// 2026-12-27: "complete them all"). The card alone is not enough: nearly all of
// them are the last card of their order, so the order, its sales order and the
// finished goods have to follow, as after a scan. Real SQL, real cascade.
import assert from "node:assert/strict";
import test from "node:test";
import { all, count, one, order } from "./_work-order-db.mjs";
import { openPackDb, packApp, onShift, packVer } from "./_worker-pack-db.mjs";
import { T1 } from "./_work-order-db.mjs";
import { completePartialScans } from "../src/api/lib/complete-partial-scans.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const SCANNED = "2026-12-20T00:36:38.789Z"; // 08:36 on 20 Dec in Malaysia
const DAY_OF_SCAN = "2026-12-20";

function openWithFloor() {
  const db = openPackDb();
  db.raw.exec("INSERT INTO rack_locations (id, rack, position) VALUES ('floor', 'Floor', '1')");
  return db;
}
/** An order on which every card before `dept` is done, and one of two pieces of its `dept` card is scanned. */
async function halfScanned(db, dept, { id = "o1", rest = "COMPLETED" } = {}) {
  const [po] = await order(db, id, "2027-01-01", [BED]);
  const cards = all(db, "SELECT id, department_code AS dept, wip_qty AS qty FROM job_cards WHERE production_order_id = ? ORDER BY sequence, id", po);
  const card = cards.find((c) => c.dept === dept && c.qty > 1) ?? cards.find((c) => c.dept === dept);
  db.raw.prepare("UPDATE job_cards SET status = ?, completed_date = CASE WHEN ? = 'COMPLETED' THEN '2026-12-19' END WHERE production_order_id = ? AND id <> ?").run(rest, rest, po, card.id);
  db.raw.prepare("DELETE FROM piece_pics WHERE job_card_id = ?").run(card.id);
  const piece = db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, completed_at, last_scan_at) VALUES (?, ?, ?, ?, ?, ?)");
  piece.run(card.id, 1, "w1", "First", SCANNED, SCANNED);
  piece.run(card.id, 2, null, null, null, null);
  return { po, card };
}
const cardOf = (db, id) => ({ ...one(db, "SELECT status, completed_date AS day, pic1_name AS who FROM job_cards WHERE id = ?", id) });
const orderOf = (db, id) => ({ ...one(db, "SELECT status, progress, completed_date AS day, racking_number AS place FROM production_orders WHERE id = ?", id) });
const soStatus = (db, id = "o1") => one(db, "SELECT status FROM sales_orders WHERE id = ?", id).status;
const goods = (db, po) => ({
  boxes: count(db, "fg_units WHERE po_id = ?", po),
  lots: count(db, "fg_batches WHERE production_order_id = ?", po),
  posted: count(db, "cost_ledger WHERE type = 'FG_COMPLETED' AND ref_id = ?", po),
  onFloor: count(db, "rack_items WHERE rack_location_id = 'floor' AND production_order_id = ?", po),
});
const NONE = { boxes: 0, lots: 0, posted: 0, onFloor: 0 };

test("the last card completes the order, and its goods are in stock on the Floor", async () => {
  const db = openWithFloor();
  const { po, card } = await halfScanned(db, "UPHOLSTERY");
  const ver = packVer(db, "w1");
  const out = await completePartialScans(db, "hookka", true);
  assert.deepEqual([out.completed, out.finishedOrders, out.goodsPosted, out.skipped], [[card.id], [po], 1, []]);
  // Dated by the scan, in the name of who scanned.
  assert.deepEqual(cardOf(db, card.id), { status: "COMPLETED", day: DAY_OF_SCAN, who: "First" });
  assert.deepEqual(orderOf(db, po), { status: "COMPLETED", progress: 100, day: DAY_OF_SCAN, place: "Floor" });
  assert.equal(soStatus(db), "READY_TO_SHIP");
  const { onFloor, ...stock } = goods(db, po);
  assert.deepEqual(stock, { boxes: 3, lots: 1, posted: 1 });
  assert.ok(onFloor > 0);
  // The piece nobody scanned stays blank; the worker's own pages are renewed.
  assert.deepEqual(all(db, "SELECT pic1_name AS who FROM piece_pics WHERE job_card_id = ? ORDER BY piece_no", card.id).map((r) => r.who), ["First", null]);
  assert.ok(packVer(db, "w1") > ver);
  // A second run finds nothing.
  assert.equal((await completePartialScans(db, "hookka", true)).count, 0);
});

test("a run that was cut off: its open order is finished, and what there is no time for waits", async () => {
  const db = openWithFloor();
  const cutOff = await halfScanned(db, "PACKING", { id: "o1" });
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-20' WHERE production_order_id = ?").run(cutOff.po);
  const next = await halfScanned(db, "UPHOLSTERY", { id: "o2" });
  const dry = await completePartialScans(db, "hookka", false);
  assert.deepEqual([dry.count, dry.unsettledCount, dry.remaining, dry.finishedOrders], [1, 1, 0, []]);
  assert.notEqual(orderOf(db, cutOff.po).status, "COMPLETED");

  let asked = 0;
  const first = await completePartialScans(db, "hookka", true, () => asked++ === 0);
  assert.deepEqual([first.finishedOrders, first.completed, first.goodsPosted, first.remaining], [[cutOff.po], [], 1, 1]);
  assert.equal(goods(db, cutOff.po).lots, 1);
  assert.notEqual(cardOf(db, next.card.id).status, "COMPLETED");

  const second = await completePartialScans(db, "hookka", true);
  assert.deepEqual([second.finishedOrders, second.completed, second.remaining, second.unsettledCount], [[next.po], [next.card.id], 0, 0]);
  assert.equal(goods(db, cutOff.po).lots, 1, "not posted twice");
});

test("goods that already left are not put in stock again, and the invoiced order stays invoiced", async () => {
  const db = openWithFloor();
  const { po } = await halfScanned(db, "UPHOLSTERY");
  db.raw.exec(`INSERT INTO delivery_orders (id, status) VALUES ('d1', 'INVOICED');
    INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id) VALUES ('di1', 'd1', '${po}');
    UPDATE sales_orders SET status = 'INVOICED' WHERE id = 'o1'`);
  const out = await completePartialScans(db, "hookka", true);
  assert.deepEqual([out.finishedOrders, out.goodsPosted], [[po], 0]);
  assert.equal(orderOf(db, po).status, "COMPLETED");
  assert.deepEqual(goods(db, po), NONE);
  assert.equal(soStatus(db), "INVOICED");
});

test("a card in the middle completes and moves the order on, without finishing it", async () => {
  const db = openWithFloor();
  const { po, card } = await halfScanned(db, "WEBBING", { rest: "WAITING" });
  const out = await completePartialScans(db, "hookka", true);
  assert.deepEqual([out.completed, out.finishedOrders, out.goodsPosted], [[card.id], [], 0]);
  assert.equal(cardOf(db, card.id).status, "COMPLETED");
  const after = orderOf(db, po);
  assert.notEqual(after.status, "COMPLETED");
  assert.ok(after.progress > 0);
  assert.deepEqual(goods(db, po), NONE);
});

test("a try-run changes nothing; a held or cancelled order is left alone", async () => {
  for (const [apply, status, why] of [[false, "IN_PROGRESS", null], [true, "ON_HOLD", "order on hold"], [true, "CANCELLED", "order cancelled"]]) {
    const db = openWithFloor();
    const { po, card } = await halfScanned(db, "UPHOLSTERY");
    db.raw.prepare("UPDATE production_orders SET status = ? WHERE id = ?").run(status, po);
    const before = cardOf(db, card.id);
    const out = await completePartialScans(db, "hookka", apply);
    assert.deepEqual([out.count, out.completed, out.skipped.map((s) => s.why)], [1, [], why ? [why] : []]);
    assert.deepEqual(cardOf(db, card.id), before);
    assert.equal(orderOf(db, po).status, status);
    assert.deepEqual(goods(db, po), NONE);
  }
});

test("a scan that finishes an order after its goods went out does not put them back on the Floor", async () => {
  for (const [status, onFloor] of [["DELIVERED", false], ["DRAFT", true]]) {
    const db = openWithFloor();
    const [po] = await order(db, "o1", "2027-01-01", [BED]);
    const last = one(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'UPHOLSTERY'", po).id;
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-19' WHERE production_order_id = ? AND id <> ?").run(po, last);
    db.raw.exec(`INSERT INTO delivery_orders (id, status) VALUES ('d1', '${status}');
      INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id) VALUES ('di1', 'd1', '${po}')`);
    onShift(db, "w1", "UPHOLSTERY");
    const res = await packApp(db)("POST", `/api/production-orders/${po}/scan-complete`, { workerId: "w1", jobCardId: last }, T1);
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 600));
    assert.equal(orderOf(db, po).status, "COMPLETED");
    assert.equal(goods(db, po).onFloor > 0, onFloor, status);
  }
});
