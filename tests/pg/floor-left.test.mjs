// Goods that already left must not stand on the Floor for ever. Made-up records.
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";
import { takeLeftGoodsOffFloor } from "../../src/api/lib/floor-left.ts";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const live = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
run("INSERT INTO rack_locations (id, rack, position, status, reserved) VALUES ('floor', 'Floor', '1', 'OCCUPIED', 0), ('a1', 'A1', '1', 'OCCUPIED', 0)");

/** An order with a box on `rack`, on a delivery order in `status`, and maybe a return. */
function box(id, { status, rack = "floor", quantity = 1, sent = 1, returned } = {}) {
  run("INSERT INTO production_orders (id, po_no, product_code, product_name, quantity, status) VALUES (?, ?, 'P-1', 'Bed', ?, 'COMPLETED')", id, id, quantity);
  run("INSERT INTO rack_items (rack_location_id, production_order_id, product_name, qty, notes) VALUES (?, ?, 'Bed 6FT', 1, '')", rack, id);
  if (!status) return;
  run("INSERT INTO delivery_orders (id, do_no, status, customer_id, customer_name) VALUES (?, ?, ?, 'c1', 'Shop One')", `d-${id}`, `DO-${id}`, status);
  run("INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id, product_code, quantity) VALUES (?, ?, ?, 'P-1', ?)", `i-${id}`, `d-${id}`, id, sent);
  if (!returned) return;
  run("INSERT INTO delivery_returns (id, return_no, delivery_order_id, status) VALUES (?, ?, ?, ?)", `r-${id}`, `DR-${id}`, `d-${id}`, returned);
  run("INSERT INTO delivery_return_items (id, delivery_return_id, production_order_id, product_code, quantity) VALUES (?, ?, ?, 'P-1', 1)", `ri-${id}`, `r-${id}`, id);
}
const standing = () => db.raw.prepare("SELECT production_order_id AS o FROM rack_items ORDER BY production_order_id").all().map((r) => r.o);
const slot = (id) => db.raw.prepare("SELECT status AS s FROM rack_locations WHERE id = ?").get(id).s;

test("only boxes whose whole order left and never came back leave the Floor", async () => {
  box("gone-1", { status: "LOADED" });
  box("gone-2", { status: "INVOICED" });
  box("gone-3", { status: "DELIVERED", returned: "CANCELLED" });
  box("here-1");
  box("here-2", { status: "DRAFT" });
  box("here-3", { status: "CANCELLED" });
  box("here-4", { status: "DELIVERED", returned: "RECEIVED" });
  box("here-5", { status: "DELIVERED", quantity: 2 });
  box("here-6", { status: "DELIVERED", rack: "a1" });
  assert.equal(await takeLeftGoodsOffFloor(live), 3);
  assert.deepEqual(standing(), ["here-1", "here-2", "here-3", "here-4", "here-5", "here-6"]);
  assert.deepEqual([slot("floor"), slot("a1")], ["OCCUPIED", "OCCUPIED"]);
  assert.equal(await takeLeftGoodsOffFloor(live), 0);
});

test("a Floor that is empty afterwards says so", async () => {
  run("DELETE FROM rack_items WHERE rack_location_id = 'floor'");
  box("last", { status: "DELIVERED" });
  assert.equal(await takeLeftGoodsOffFloor(live), 1);
  assert.equal(slot("floor"), "EMPTY");
});
