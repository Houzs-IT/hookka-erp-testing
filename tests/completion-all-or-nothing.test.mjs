// A completed job card: its WIP stock is written completely or not at all, what
// fails is said, and a repeated scan finishes what an interrupted one left out.
import assert from "node:assert/strict";
import { all, ARM, arms, balance, count, ok, order, patch, poOf, punchIn, status, t, T1, T2 } from "./_work-order-db.mjs";

/** `fail(table, times, only)`: the next writes to the table fail. */
function faults(db) {
  const left = {};
  db.raw.function("fault", (table, key) => {
    const f = left[table];
    if (f && f.times > 0 && (!f.only || f.only === key)) {
      f.times--;
      throw new Error(`${table} is down`);
    }
    return 0;
  });
  const watch = (table, event, key) =>
    db.raw.exec(`CREATE TRIGGER fault_${table}_${event} BEFORE ${event} ON ${table} BEGIN SELECT fault('${table}', NEW.${key}); END`);
  watch("wip_items", "INSERT", "code");
  watch("wip_items", "UPDATE", "code");
  watch("wip_cascade_log", "INSERT", "job_card_id");
  watch("labor_post_marks", "INSERT", "job_card_id");
  watch("job_cards", "UPDATE", "id");
  watch("production_orders", "UPDATE", "id");
  return { fail: (table, times = 1e9, only) => { left[table] = { times, only }; }, heal: () => { for (const k in left) delete left[k]; } };
}
const logged = (db, id) => all(db, "SELECT from_status || '>' || to_status AS m FROM wip_cascade_log WHERE job_card_id = ? ORDER BY seq", id).map((r) => r.m);
const labour = (db, id) => count(db, "cost_ledger WHERE type = 'LABOR_POSTED' AND ref_id = ?", id);
const progress = (db, id) => all(db, "SELECT progress AS p FROM production_orders WHERE id = ?", poOf(db, id))[0].p;
/** The scan of the first piece's sticker, more than 3 seconds after the last one. */
const scan = (call, db, id, h = T1, more = {}) => {
  db.raw.exec("UPDATE piece_pics SET last_scan_at = '2026-01-01T00:00:00Z'");
  return call("POST", `/api/production-orders/${poOf(db, id)}/scan-complete`, { jobCardId: id, workerId: h === T1 ? "w1" : "w2", pieceNo: 1, ...more }, h);
};
/** One order with an open wood cut card, two workers punched in. */
async function woodCut(db) {
  const [po] = await order(db, "o1", "2027-01-01", [ARM]);
  punchIn(db, "w1", "WOOD_CUT");
  punchIn(db, "w2", "WOOD_CUT");
  return arms(db, po, "WOOD_CUT").id;
}

t("WIP stock that cannot be written leaves no ticket behind, and the save says so", async (db, call) => {
  const id = await woodCut(db);
  const f = faults(db);
  f.fail("wip_items");
  const r = await patch(call, db, id, "COMPLETED");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(status(db, id), "COMPLETED");
  assert.deepEqual(logged(db, id), [], "no ticket without its stock");
  assert.match(r.body.movementErrors.join(), /WIP stock was not updated for .* The job card itself is saved/);
});

t("a brief fault while writing WIP stock is made good in the same save", async (db, call) => {
  const id = await woodCut(db);
  const f = faults(db);
  f.fail("wip_items", 1);
  const r = await patch(call, db, id, "COMPLETED");
  assert.equal(r.status, 200);
  assert.equal(r.body.movementErrors, undefined);
  assert.deepEqual(logged(db, id), ["WAITING>COMPLETED"]);
  assert.deepEqual(await balance(db), []);
});

t("complete, undo, complete again, and the same status sent twice: stock counts once", async (db, call) => {
  const id = await woodCut(db);
  for (const s of ["COMPLETED", "COMPLETED", "WAITING", "COMPLETED", "COMPLETED"]) ok(await patch(call, db, id, s));
  assert.deepEqual(logged(db, id), ["WAITING>COMPLETED", "COMPLETED>WAITING", "WAITING>COMPLETED"]);
  assert.deepEqual(await balance(db), []);
});

t("one bad card in a bulk save does not undo the others", async (db, call) => {
  const ids = [];
  for (const n of [1, 2, 3]) ids.push(arms(db, (await order(db, `o${n}`, "2027-01-01", [ARM]))[0], "WOOD_CUT").id);
  const f = faults(db);
  f.fail("wip_cascade_log", 1e9, ids[1]);
  const { body } = await call("POST", "/api/production-orders/bulk-patch", {
    patches: ids.map((id) => ({ poId: poOf(db, id), jobCardId: id, status: "COMPLETED", completedDate: "2026-12-24" })),
  });
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.deepEqual(ids.map((id) => logged(db, id).length), [1, 0, 1]);
  assert.equal(body.movementErrors.length, 1);
  assert.match(body.results[1].movementErrors.join(), /WIP stock was not updated/);
  const code = arms(db, poOf(db, ids[0]), "WOOD_CUT").wip_label;
  assert.equal(all(db, "SELECT stock_qty AS q FROM wip_items WHERE code = ?", code)[0].q, 2);
});

t("labour and order status that fail are named, and saving again books them", async (db, call) => {
  const id = await woodCut(db);
  const f = faults(db);
  f.fail("labor_post_marks");
  f.fail("production_orders");
  const r = await patch(call, db, id, "COMPLETED", { pic1Id: "w1" });
  assert.equal(r.status, 200, "the card is saved, so this is no error");
  assert.match(r.body.movementErrors.join("\n"), /Labour cost was not recorded for .*Press save again/);
  assert.match(r.body.movementErrors.join("\n"), /The order status was not updated for .*Press save again/);
  f.heal();
  const again = await patch(call, db, id, "COMPLETED", { pic1Id: "w1" });
  assert.equal(again.body.movementErrors, undefined);
  assert.equal(labour(db, id), 1);
  assert.ok(progress(db, id) > 0, "the order counts the finished step");
  assert.deepEqual(await balance(db), []);
});

for (const [name, more] of [["a sticker", {}], ["the whole card", { completeWholeCard: true }]]) {
  t(`scan of ${name}: breaks after each step, the next scan finishes it, nothing twice`, async (db, call) => {
    const id = await woodCut(db);
    const f = faults(db);
    // The piece is taken, the card is not closed.
    f.fail("job_cards");
    assert.equal((await scan(call, db, id, T1, more)).status, 500);
    assert.equal(count(db, "piece_pics WHERE job_card_id = ? AND pic1_id = 'w1'", id), 1);
    assert.notEqual(status(db, id), "COMPLETED");
    f.heal();
    // The card closes; labour and the order status do not get through.
    f.fail("labor_post_marks");
    f.fail("production_orders");
    const second = await scan(call, db, id, T1, more);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(status(db, id), "COMPLETED");
    assert.match(second.body.movementErrors.join("\n"), /Labour cost was not recorded[\s\S]*order status was not updated/);
    assert.equal(labour(db, id), 0);
    f.heal();
    for (let i = 0; i < 2; i++) await scan(call, db, id, T1, more);
    assert.equal(labour(db, id), 1);
    assert.ok(progress(db, id) > 0, "the order counts the finished step");
    assert.equal(logged(db, id).length, 1);
    assert.deepEqual(await balance(db), []);
    assert.equal(count(db, "piece_pics WHERE job_card_id = ? AND COALESCE(pic2_id, '') <> ''", id), 0);
  });
}

t("WIP stock that fails in a scan does not stop labour and the order", async (db, call) => {
  const id = await woodCut(db);
  const f = faults(db);
  f.fail("wip_items");
  const r = await scan(call, db, id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.movementErrors.join(), /WIP stock was not updated/);
  assert.deepEqual(logged(db, id), []);
  assert.equal(labour(db, id), 1);
});

t("two workers at the same moment: one completion, stock and labour once", async (db, call) => {
  const id = await woodCut(db);
  const replies = await Promise.all([scan(call, db, id, T1), scan(call, db, id, T2)]);
  assert.deepEqual(replies.map((r) => r.status), [200, 200], JSON.stringify(replies.map((r) => r.body.error)));
  assert.equal(logged(db, id).length, 1);
  assert.equal(count(db, "labor_post_marks WHERE job_card_id = ?", id), 1);
  assert.deepEqual(await balance(db), []);
});

t("a step filled from stock gets no labour from a repeated scan", async (db, call) => {
  const id = await woodCut(db);
  const f = faults(db);
  f.fail("labor_post_marks");
  ok(await scan(call, db, id));
  f.heal();
  db.raw.prepare("INSERT INTO spare_wip_use_cards (use_id, job_card_id, active, prior_status) VALUES ('u', ?, 1, 'WAITING')").run(id);
  await scan(call, db, id);
  assert.equal(labour(db, id), 0);
});
