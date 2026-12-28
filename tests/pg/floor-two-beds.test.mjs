// Packed goods nobody racked go to the Floor. Two equal beds of one sales order are two
// boxes: packing the second must not take the first off its rack (BUG-2026-12-27-170452).
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";
import { rackPackingCardsOnFloor } from "../../src/api/lib/packing-rack-write.ts";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const live = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
db.raw.exec("INSERT INTO rack_locations (id, rack, position, status, reserved) VALUES ('floor', 'Floor', '1', 'EMPTY', 0), ('a1', 'A1', '1', 'EMPTY', 0)");
const bed = (id, so) =>
  db.raw.exec(`
    INSERT INTO production_orders (id, po_no, product_code, product_name, size_label, sales_order_no, quantity, status) VALUES ('${id}', '${id}', 'P-1', 'Bed', '6FT', '${so}', 1, 'COMPLETED');
    INSERT INTO job_cards (id, production_order_id, department_code, status, wip_qty) VALUES ('${id}-pack', '${id}', 'PACKING', 'COMPLETED', 1);`);
const stand = (rack, order, notes) =>
  db.raw.prepare("INSERT INTO rack_items (rack_location_id, production_order_id, product_name, qty, notes) VALUES (?, ?, 'Bed 6FT', 1, ?)").run(rack, order, notes);
const rows = (so) =>
  db.raw.prepare("SELECT rack_location_id AS r, production_order_id AS o FROM rack_items WHERE notes = ? ORDER BY production_order_id, id").all(`SO ${so}`).map((x) => `${x.o} ${x.r}`);
const slot = (id) => db.raw.prepare("SELECT status FROM rack_locations WHERE id = ?").get(id).status;

test("the second of two equal beds goes to the Floor, the first stays on its rack", async () => {
  bed("t1", "SO-1");
  bed("t2", "SO-1");
  db.raw.exec("UPDATE job_cards SET racking_number = 'A1' WHERE id = 't1-pack'; UPDATE rack_locations SET status = 'OCCUPIED' WHERE id = 'a1'");
  stand("a1", "t1", "SO SO-1");
  await rackPackingCardsOnFloor(live, ["t2"]);
  assert.deepEqual(rows("SO-1"), ["t1 a1", "t2 floor"]);
  assert.deepEqual([slot("a1"), slot("floor")], ["OCCUPIED", "OCCUPIED"]);
});

test("two equal beds packed together are two boxes on the Floor, and asking again adds none", async () => {
  bed("u1", "SO-2");
  bed("u2", "SO-2");
  await rackPackingCardsOnFloor(live, ["u1", "u2"]);
  db.raw.exec("UPDATE job_cards SET racking_number = NULL WHERE id IN ('u1-pack', 'u2-pack')");
  await rackPackingCardsOnFloor(live, ["u1", "u2"]);
  assert.deepEqual(rows("SO-2"), ["u1 floor", "u2 floor"]);
});

test("a row without an order, or of an order that is gone, still is this box and leaves its old rack", async () => {
  for (const [id, so, owner] of [["v1", "SO-3", null], ["w1", "SO-4", "made-again"]]) {
    bed(id, so);
    stand("a1", owner, `SO ${so}`);
    await rackPackingCardsOnFloor(live, [id]);
    assert.deepEqual(rows(so), [`${id} floor`]);
  }
});
