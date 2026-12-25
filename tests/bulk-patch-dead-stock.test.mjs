// Bulk save (production sheet, many cards ticked) keeps the dead stock rules a
// single save keeps. Bulk and single run the same code (`applyPoUpdates`); these
// cases are the ones only several rows in one request can break.
import assert from "node:assert/strict";
import { all, ARM, arms, balance, cardIds, count, make, ok, one, order, spare, status, stockIn, t, poOf } from "./_work-order-db.mjs";

const bulk = async (call, patches) => {
  const r = await call("POST", "/api/production-orders/bulk-patch", { patches });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 1500));
  return r.body.results;
};
const row = (db, id, status) => ({ poId: poOf(db, id), jobCardId: id, status, completedDate: status === "COMPLETED" ? "2026-12-24" : "" });

/** Two orders whose left arm is filled up to webbing from stock. */
async function filled(db, call) {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const [b] = await order(db, "b", "2027-01-02", [ARM]);
  await stockIn(call, "WEBBING", 2);
  assert.equal(count(db, "spare_wip_uses WHERE active = 1"), 2);
  assert.equal(spare(db), 0);
  return [a, b];
}

t("undoing steps filled from stock in bulk returns every piece once", async (db, call) => {
  const pos = await filled(db, call);
  const patches = pos.map((p) => row(db, arms(db, p, "WEBBING").id, "WAITING"));
  assert.deepEqual((await bulk(call, patches)).map((r) => r.success), [true, true]);
  for (const p of pos) for (const d of ["WOOD_CUT", "FRAMING", "WEBBING"]) assert.equal(arms(db, p, d).status, "WAITING", d);
  assert.equal(count(db, "spare_wip_moves WHERE kind = 'RETURN'"), 2);
  assert.equal(count(db, "spare_wip_uses WHERE active = 1"), 0, "a piece just undone is not offered straight back");
  assert.equal(spare(db), 2);
  assert.deepEqual(await balance(db), []);
});

t("two steps of the same piece undone in one save return it once", async (db, call) => {
  const [a] = await filled(db, call);
  await bulk(call, ["WEBBING", "FRAMING"].map((d) => row(db, arms(db, a, d).id, "WAITING")));
  assert.equal(count(db, "spare_wip_moves WHERE kind = 'RETURN'"), 1);
  assert.equal(spare(db), 1);
  assert.deepEqual(await balance(db), []);
});

t("a step a later step already used is refused, the other rows still save", async (db, call) => {
  const [a, b] = await filled(db, call);
  const later = all(db, "SELECT id, department_code AS d FROM job_cards WHERE production_order_id = ? AND wip_label LIKE '%Left Arm%'", a).find((c) => c.d === "FOAM");
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-24' WHERE id = ?").run(later.id);
  const r = await bulk(call, [row(db, arms(db, a, "WEBBING").id, "WAITING"), row(db, arms(db, b, "WEBBING").id, "WAITING")]);
  assert.deepEqual(r.map((x) => x.success), [false, true], JSON.stringify(r));
  assert.match(JSON.stringify(r[0]), /later step/);
  assert.equal(arms(db, a, "WEBBING").status, "COMPLETED");
  assert.equal(spare(db), 1);
});

t("finished dead stock refuses a date or a worker in bulk, the other rows still save", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const [b] = await order(db, "b", "2027-01-02", [ARM]);
  db.raw.prepare("INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_use, in_adjustment_id, created_at) VALUES (?, 'hookka', 'x', 1, 'adj', '2026-12-24')").run(a);
  const [ca, cb] = [a, b].map((p) => arms(db, p, "WOOD_CUT").id);
  const r = await bulk(call, [{ ...row(db, ca, "COMPLETED"), pic1Id: "w1" }, { ...row(db, cb, "COMPLETED"), pic1Id: "w1" }]);
  assert.deepEqual(r.map((x) => x.success), [false, true], JSON.stringify(r));
  assert.deepEqual([status(db, ca), status(db, cb)], ["WAITING", "COMPLETED"]);
  assert.equal(count(db, "cost_ledger WHERE ref_id = ? AND type = 'LABOR_POSTED'", ca), 0);
});

t("extra pieces finished in bulk each go into stock once, and undoing takes them out", async (db, call) => {
  const [a] = await order(db, "a", "2027-01-01", [ARM]);
  const doc = await make(call, "WOOD_CUT", 4);
  const own = arms(db, a, "WOOD_CUT").id;
  // The order's own card first, so no extra piece is given to it.
  const extras = cardIds(doc, true);
  assert.equal(extras.length, 3);
  const r = await bulk(call, [own, ...extras].map((id) => row(db, id, "COMPLETED")));
  assert.ok(r.every((x) => x.success), JSON.stringify(r));
  // One wood cut fits both arms: the order's right arm takes one of the three.
  assert.equal(count(db, "spare_wip_moves WHERE kind = 'IN'"), 3);
  assert.equal(spare(db), 2);
  assert.deepEqual(await balance(db), []);
  const inStock = all(db, "SELECT job_card_id AS id FROM work_order_cards WHERE is_stock = 1 AND in_spare = 1").map((x) => x.id);
  await bulk(call, inStock.map((id) => row(db, id, "WAITING")));
  assert.ok(spare(db) >= 0);
  assert.deepEqual(await balance(db), []);
  assert.equal(one(db, "SELECT MIN(qty) AS q FROM spare_wip").q >= 0, true);
});
