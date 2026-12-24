// Stock going OUT mirrors stock going IN: what an order owns is taken from the
// latest delivery, its steps go back, and nothing returns to dead stock.
import assert from "node:assert/strict";
import { all, ARM, appFor, arms, balance, count, ok, one, order, patch, rid, spare, stockIn, t } from "./_work-order-db.mjs";

import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const inDays = (n) => todayYmdMalaysia(new Date(Date.now() + n * 86400000));
const sofa = async (db, id, days) => {
  const [po] = await order(db, id, "2027-06-01", [ARM]);
  db.raw.prepare("UPDATE sales_orders SET customer_delivery_date = ? WHERE id = ?").run(inDays(days), id);
  db.raw.prepare("UPDATE production_orders SET target_end_date = ? WHERE id = ?").run(inDays(days), po);
  return po;
};
const lineOf = async (call, deptCode, qty, more = {}) => {
  const o = (await call("GET", "/adj/spare-options?category=SOFA&model=5531")).body.data;
  return { category: "SOFA", model: "5531", partId: o.parts.find((p) => p.partName === "Left Arm").id, direction: "OUT", reason: "COUNT_CORRECTION", qty, deptCode, ...more };
};
const look = async (call, lines) => ok(await call("POST", "/adj/wip-out-orders", { lines }));
const post = (call, lines, requestId = rid()) => call("POST", "/adj/wip-bulk", { requestId, lines });
const take = (id, reason = "COUNT_CORRECTION") => ({ jobCardId: id, direction: "OUT", reason });
const STEPS = ["WOOD_CUT", "FRAMING", "WEBBING"];

t("in gives to the earliest delivery, out takes from the latest; the steps go back and it is recorded", async (db, call) => {
  const pos = {};
  for (const [id, days] of [["a", 10], ["b", 20], ["c", 30]]) pos[id] = await sofa(db, id, days);
  await stockIn(call, "WEBBING", 2);
  assert.deepEqual(["a", "b", "c"].map((k) => arms(db, pos[k], "WEBBING").status), ["COMPLETED", "COMPLETED", "WAITING"]);
  assert.equal(spare(db), 0);

  const [got] = await look(call, [await lineOf(call, "WEBBING", 1)]);
  assert.deepEqual([got.have, got.need, got.orders.map((o) => [o.orderNo, o.madeBy, o.reason])], [0, 1, [["SO-b", "Dead stock", ""], ["SO-a", "Dead stock", ""]]]);
  assert.deepEqual(got.picked, [arms(db, pos.b, "WEBBING").id]);

  const saved = await post(call, got.picked.map((id) => take(id)), "same");
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(STEPS.map((d) => arms(db, pos.b, d).status), ["WAITING", "WAITING", "WAITING"]);
  assert.deepEqual(STEPS.map((d) => arms(db, pos.a, d).status), ["COMPLETED", "COMPLETED", "COMPLETED"]);
  assert.equal(spare(db), 0, "it does not come back to the shelf");
  assert.equal(arms(db, pos.c, "WEBBING").status, "WAITING", "and goes to nobody else");
  assert.deepEqual(await balance(db), []);
  assert.equal((await post(call, got.picked.map((id) => take(id)), "same")).body.replayed, true);

  const { adjNo } = saved.body.data[0];
  assert.equal(one(db, "SELECT reason FROM spare_wip_moves WHERE kind = 'NOT_RETURNED'").reason, `Taken out by ${adjNo}`);
  assert.equal(count(db, "spare_wip_uses WHERE active = 1"), 1);
  const note = JSON.parse(one(db, "SELECT after_json AS j FROM audit_events WHERE action = 'piece-out' AND resource_id = 'b'").j).note;
  assert.match(note, new RegExp(`${adjNo}\\. To make again: Wood Cut, Framing, Webbing`));

  // Made for real afterwards: material and WIP are booked like any other piece.
  for (const d of STEPS) ok(await patch(call, db, arms(db, pos.b, d).id, "COMPLETED", { pic1Id: "w1", completedDate: "2026-12-20" }));
  assert.ok(one(db, "SELECT COALESCE(SUM(qty), 0) AS q FROM cost_ledger WHERE type = 'RM_ISSUE' AND ref_id = ?", pos.b).q > 0);
  assert.deepEqual(await balance(db), []);
});

t("a worker's piece can go for any reason, with who made it kept; used pieces cannot", async (db, call) => {
  const a = await sofa(db, "a", 10);
  for (const d of ["WOOD_CUT", "FRAMING"]) ok(await patch(call, db, arms(db, a, d).id, "COMPLETED", { pic1Id: "w1", completedDate: "2026-12-01" }));
  assert.deepEqual((await look(call, [await lineOf(call, "WOOD_CUT", 1)]))[0].orders, [], "Framing has used the Wood Cut piece");
  assert.match((await post(call, [take(arms(db, a, "WOOD_CUT").id)])).body.errors[0].message, /Framing has already used/);
  const r = await post(call, [take(arms(db, a, "FRAMING").id, "WRITE_OFF")]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(["WOOD_CUT", "FRAMING"].map((d) => arms(db, a, d).status), ["WAITING", "WAITING"]);
  const events = all(db, "SELECT payload FROM job_card_events WHERE event_type = 'COMPLETED_DATE_CLEARED'").map((e) => JSON.parse(e.payload));
  assert.deepEqual(events.map((e) => [e.reason, e.pic1_name]), [["TAKEN_OUT", "Ali"], ["TAKEN_OUT", "Ali"]]);
  assert.deepEqual(await balance(db), []);
});

t("dead stock goes first; two lines never pick the same piece; looking saves nothing", async (db, call) => {
  const a = await sofa(db, "a", 10), b = await sofa(db, "b", 20);
  await stockIn(call, "FRAMING", 3);
  assert.equal(spare(db), 1);
  const before = count(db, "stock_adjustments");
  const got = await look(call, [await lineOf(call, "FRAMING", 2), await lineOf(call, "FRAMING", 1)]);
  assert.deepEqual(got.map((g) => [g.line, g.have, g.need]), [[1, 1, 1], [2, 0, 1]]);
  assert.deepEqual(got.map((g) => g.picked), [[arms(db, b, "FRAMING").id], [arms(db, a, "FRAMING").id]]);
  assert.deepEqual([count(db, "stock_adjustments"), count(db, "spare_wip_posts"), spare(db)], [before, 1, 1]);
  assert.deepEqual(await look(call, [await lineOf(call, "FRAMING", 1)]), [], "enough without an order: nothing to ask");
  assert.match((await post(call, [await lineOf(call, "FRAMING", 2)])).body.errors[0].message, /pick which orders they come from/);
  // The rest of a pair: out and back in, in one save.
  const both = await post(call, [take(arms(db, b, "FRAMING").id), await lineOf(call, "FRAMING", 1, { direction: "IN" })]);
  assert.equal(both.status, 201, JSON.stringify(both.body));
  assert.deepEqual(await balance(db), []);
});

t("two people take the same piece out: one wins", async (db, call) => {
  const a = await sofa(db, "a", 10);
  await stockIn(call, "FRAMING", 1);
  const id = arms(db, a, "FRAMING").id;
  const r = await Promise.all([post(call, [take(id)]), post(call, [take(id)])]);
  assert.equal(r.filter((x) => x.status === 201).length, 1);
  assert.deepEqual(await balance(db), []);
});

t("nobody without the right may take an order's piece", async (db, call) => {
  const a = await sofa(db, "a", 10);
  await stockIn(call, "FRAMING", 1);
  assert.equal((await post(appFor(db, { role: "NOBODY" }), [take(arms(db, a, "FRAMING").id)])).status, 403);
  assert.equal(arms(db, a, "FRAMING").status, "COMPLETED");

});

// BUG-2026-12-24-905: a typed note on an order cannot be picked as a special.
t("a piece made with another special is listed with it, never picked, and can be taken by hand", async (db, call) => {
  const po = await sofa(db, "noted", 10);
  await stockIn(call, "WEBBING", 1);
  db.raw.prepare("UPDATE production_orders SET special_order = 'OTHER: ALTAY LEG' WHERE id = ?").run(po);
  const [got] = await look(call, [await lineOf(call, "WEBBING", 1)]);
  assert.deepEqual(got.picked, []);
  assert.deepEqual(got.orders.map((o) => [o.reason, o.otherSpecial]), [["", "OTHER: ALTAY LEG"]]);
  const res = await post(call, [take(got.orders[0].jobCardId)]);
  assert.equal(res.status, 201);
  assert.equal(arms(db, po, "WEBBING").status, "WAITING");
});
