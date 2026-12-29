// A step whose data the database will never take must not keep a worker from finishing
// the card: it is finished without that step, once, and the step is kept for us.
import test from "node:test";
import assert from "node:assert/strict";
import { all, one } from "../_work-order-db.mjs";
import { openFactory, WAYS } from "./_scan-whole.mjs";

/** Refuses every new row of `table`, as a missing value would (23502). */
function refuse(db, table) {
  db.raw.prepare(`CREATE FUNCTION never_${table}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'bad row' USING ERRCODE = '23502'; END $$`).run();
  db.raw.prepare(`CREATE TRIGGER never BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION never_${table}()`).run();
}

for (const [table, step, kept] of [["labor_post_marks", "labour", "wip_cascade_log"], ["wip_items", "WIP stock", "labor_post_marks"]]) {
  test(`${step} that is always refused: the card is finished, the rest is posted, and it is noted once`, async () => {
    const db = openFactory();
    const { cards: [id], go } = await WAYS["a schedule barcode"](db);
    refuse(db, table);
    const answer = await go();
    assert.equal(answer.status, 200, JSON.stringify(answer.body)?.slice(0, 500));
    assert.equal(one(db, "SELECT status FROM job_cards WHERE id = ?", id).status, "COMPLETED");
    assert.ok(all(db, `SELECT 1 AS x FROM ${kept} WHERE job_card_id = ?`, id).length > 0, kept);
    const notes = all(db, "SELECT error_kind, original_payload AS p FROM audit_dlq");
    assert.deepEqual(notes.map((n) => [n.error_kind, JSON.parse(n.p).jobCardId, JSON.parse(n.p).step]), [["job_card.step_failed", id, step]]);
  });
}
