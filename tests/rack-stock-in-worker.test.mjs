// The worker's Scan page stocks in exactly as the public rack page does: the box
// leaves the rack it stood on and its Packing card shows the new one. Before, the
// box stayed on both racks and the card kept its old number.
import test from "node:test";
import assert from "node:assert/strict";
import { needsSqlite } from "./_sqlite-d1.mjs";
import { all, one } from "./_work-order-db.mjs";
import { openPackDb, packApp } from "./_worker-pack-db.mjs";

const PATH = "/api/worker/rack-bulk-stock-in";
const as = (token) => ({ "x-worker-token": token });

function yard() {
  const db = openPackDb();
  db.raw.exec(`
    INSERT INTO rack_locations (id, rack, status, reserved) VALUES ('r1', 'A1', 'OCCUPIED', 0), ('r2', 'A2', 'EMPTY', 0);
    INSERT INTO production_orders (id, po_no, product_name, product_code, sales_order_no, status) VALUES ('rk1', 'SO-7-01', 'Frame', 'F1', 'SO-7', 'IN_PROGRESS');
    INSERT INTO job_cards (id, production_order_id, department_code, wip_label, status) VALUES ('rkc', 'rk1', 'PACKING', 'Divan', 'COMPLETED');
    INSERT INTO rack_items (id, rack_location_id, production_order_id, product_name, qty, notes) VALUES (1, 'r1', 'rk1', 'Divan', 1, 'SO SO-7');
  `);
  return { db, app: packApp(db) };
}
const places = (db) => all(db, "SELECT rack_location_id AS r, product_name AS n FROM rack_items ORDER BY id").map((x) => `${x.r}|${x.n}`);

test("a box scanned for another rack moves there, card and movement included", needsSqlite, async () => {
  const { db, app } = yard();
  const res = await app("POST", PATH, { rackLocationId: "r2", items: [{ productionOrderId: "rk1", jobCardId: "rkc" }] }, as("t1"));
  assert.deepEqual([res.status, res.body], [200, { ok: true, count: 1 }]);
  assert.deepEqual(places(db), ["r2|Divan"]);
  assert.equal(one(db, "SELECT racking_number AS r FROM job_cards WHERE id = 'rkc'").r, "A2");
  const move = one(db, "SELECT rack_label AS l, performed_by AS w FROM stock_movements");
  assert.equal(move.l, "A2");
  assert.equal(move.w, one(db, "SELECT name FROM workers WHERE id = 'w1'").name, "the worker's own name");
});

test("a phone that still has the previous page open sends counts, and they arrive", needsSqlite, async () => {
  const { db, app } = yard();
  const res = await app("POST", PATH, { rackLocationId: "r2", items: [{ productCode: "C9", productName: "Cushion", qty: 3 }] }, as("t1"));
  assert.deepEqual([res.status, res.body.count], [200, 3]);
  assert.deepEqual(places(db).filter((x) => x.startsWith("r2")), ["r2|Cushion", "r2|Cushion", "r2|Cushion"]);
});

test("the worker's page is told which box is gone", needsSqlite, async () => {
  const { db, app } = yard();
  const res = await app("POST", PATH, { rackLocationId: "r2", items: [{ productionOrderId: "rk1", jobCardId: "rkc" }, { productionOrderId: "nope" }] }, as("t1"));
  assert.deepEqual([res.status, res.body.code, res.body.gone], [400, "BOX_GONE", [1]]);
  assert.deepEqual(places(db), ["r1|Divan"]);
});

test("a rack that is gone, or a phone that is not signed in, writes nothing", needsSqlite, async () => {
  const { db, app } = yard();
  const gone = await app("POST", PATH, { rackLocationId: "r9", items: [{ productName: "x" }] }, as("t1"));
  assert.deepEqual([gone.status, gone.body.code], [404, "RACK_GONE"]);
  assert.equal((await app("POST", PATH, { rackLocationId: "r2", items: [{ productName: "x" }] })).status, 401);
  assert.deepEqual(places(db), ["r1|Divan"]);
});
