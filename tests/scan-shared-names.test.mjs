// The shared Sew / Upholstery sticker of a bed (owner 2026-12-26).
//
// One scan finishes the card and the piece nobody scanned stays blank. The
// person who made that other piece must still be able to put their name on it,
// and after punch-out the sticker finishes only a department of that day.
import assert from "node:assert/strict";
import { Hono } from "hono";
import { all, one, order, punchIn, t, T1, T2 } from "./_work-order-db.mjs";
import productionOrders from "../src/api/routes/production-orders.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const ALI = { id: "w1", h: T1 };
const SITI = { id: "w2", h: T2 };

/** A divan of two pieces, everything before `dept` done, both workers there today. */
async function divan(db, dept, home = dept) {
  const [po] = await order(db, "o1", "2027-01-01", [BED]);
  db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT"); // live has it
  db.raw.prepare("UPDATE workers SET department_code = ?").run(home);
  const before = dept === "UPHOLSTERY" ? "('UPHOLSTERY', 'PACKING')" : "('FAB_SEW', 'UPHOLSTERY', 'PACKING')";
  db.raw.exec(`UPDATE job_cards SET status = 'COMPLETED' WHERE department_code NOT IN ${before}`);
  const card = one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = ? AND wip_type = 'DIVAN'", po, dept);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(card.id);
  for (const w of [ALI, SITI]) punchIn(db, w.id, home);
  return card;
}

/** One sticker, as the phone posts it (no office session). */
function phone(db, card) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); await next(); });
  app.route("/api/production-orders", productionOrders);
  return async (who, pieceNo) => {
    const res = await app.request(
      `/api/production-orders/${card.production_order_id}/scan-complete-shared`,
      { method: "POST", headers: { "Content-Type": "application/json", ...who.h }, body: JSON.stringify({ workerId: who.id, wipKey: card.wip_key, pieceNo }) },
      {}, { waitUntil(p) { p?.catch?.(() => {}); }, passThroughOnException() {} },
    );
    return { status: res.status, body: await res.json() };
  };
}
const cardOf = (db, card) => one(db, "SELECT * FROM job_cards WHERE id = ?", card.id);
const pieces = (db, card) =>
  all(db, "SELECT piece_no, pic1_id, pic2_id FROM piece_pics WHERE job_card_id = ? ORDER BY piece_no", card.id)
    .map((p) => [p.piece_no, p.pic1_id ?? "", p.pic2_id ?? ""]);
const money = (db) => JSON.stringify([
  all(db, "SELECT * FROM cost_ledger ORDER BY id"), all(db, "SELECT code, stock_qty FROM wip_items ORDER BY code"),
  all(db, "SELECT job_card_id, from_status, to_status FROM wip_cascade_log ORDER BY seq"),
]);

for (const dept of ["UPHOLSTERY", "FAB_SEW"]) {
  t(`${dept}: the second person signs the blank piece of a finished card`, async (db) => {
    const card = await divan(db, dept);
    const scan = phone(db, card);

    const first = await scan(ALI, 1);
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 400));
    const done = cardOf(db, card);
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual(pieces(db, card), [[1, "w1", ""], [2, "", ""]], "one scan finishes the card, the other piece stays blank");
    const posted = money(db);

    const second = await scan(SITI, 2);
    assert.equal(second.status, 200, JSON.stringify(second.body).slice(0, 400));
    assert.ok(!second.body.data.alreadyComplete, "this scan did something");
    assert.deepEqual(second.body.data.completedBy, ["Ali", "Siti"]);
    assert.deepEqual(pieces(db, card), [[1, "w1", ""], [2, "w2", ""]]);
    const after = cardOf(db, card);
    assert.deepEqual([after.pic1_name, after.pic2_name], ["Ali", "Siti"], "both are on the card");
    // Only the name moved: not the date, not the stock, not the cost.
    assert.deepEqual([after.status, after.completed_date, after.completed_at], [done.status, done.completed_date, done.completed_at]);
    assert.equal(money(db), posted);

    // Now every piece has a name: the row is closed and says who made it.
    const third = await scan(ALI, 2);
    assert.equal(third.body.data.alreadyComplete, true);
    assert.deepEqual(third.body.data.completedBy, ["Ali", "Siti"]);
    assert.deepEqual(pieces(db, card), [[1, "w1", ""], [2, "w2", ""]]);
  });
}

t("while a piece is blank a second person can also share the scanned one", async (db) => {
  const card = await divan(db, "UPHOLSTERY");
  const scan = phone(db, card);
  await scan(ALI, 1);
  const again = await scan(ALI, 1);
  assert.equal(again.body.data.alreadyComplete, true, "the same scan twice changes nothing");
  assert.ok(!(await scan(SITI, 1)).body.data.alreadyComplete);
  assert.deepEqual(pieces(db, card), [[1, "w1", "w2"], [2, "", ""]]);
});

t("a card the office finished takes no name from a scan", async (db) => {
  const card = await divan(db, "UPHOLSTERY");
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-20' WHERE id = ?").run(card.id);
  const r = await phone(db, card)(SITI, 2);
  assert.equal(r.status, 200);
  assert.equal(r.body.data.alreadyComplete, true);
  assert.ok(pieces(db, card).every(([, p1, p2]) => !p1 && !p2));
  assert.ok(!cardOf(db, card).pic1_id);
});

t("punched out: only a sticker of a department scanned that day", async (db, call) => {
  const card = await divan(db, "UPHOLSTERY");
  db.raw.exec("UPDATE dept_scan_events SET departmentcode = 'WEBBING' WHERE workerid = 'w1'");
  const scan = phone(db, card);
  db.raw.exec("UPDATE attendance_records SET clock_out = '20:00'");

  const refused = await scan(ALI, 1);
  assert.equal(refused.status, 409);
  assert.deepEqual([refused.body.code, refused.body.okDepts], ["PUNCHED_OUT", ["WEBBING"]]);
  // "Scan many" answers the same.
  const [line] = (await call("POST", "/api/worker/work-order/complete", {
    stickers: [{ key: "k1", poId: card.production_order_id, route: "scan-complete-shared", body: { wipKey: card.wip_key, pieceNo: 1 } }],
  }, T1)).body.data;
  assert.deepEqual([line.ok, line.code, line.okDepts], [false, "PUNCHED_OUT", ["WEBBING"]]);
  assert.equal(cardOf(db, card).status, "WAITING");

  // Siti scanned Upholstery today: her late scan counts.
  assert.equal((await scan(SITI, 1)).status, 200);
  assert.equal(cardOf(db, card).status, "COMPLETED");
});

t("at work any department scan of the day will do for the shared sticker, as before", async (db) => {
  const card = await divan(db, "UPHOLSTERY");
  db.raw.exec("UPDATE dept_scan_events SET departmentcode = 'WEBBING'");
  assert.equal((await phone(db, card)(ALI, 1)).status, 200);
  assert.equal(cardOf(db, card).status, "COMPLETED");
});
