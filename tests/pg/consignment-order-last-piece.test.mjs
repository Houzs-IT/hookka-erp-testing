// A consignment order is DELIVERED only when its last piece is on a note that is sold or
// closed: the sales orders' rule (owner 29 Dec 2026). Before, the first finished note was
// enough while other pieces were still in the factory. Made-up records.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const { getSql } = await import("../../src/api/lib/db-pg.ts");
const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
const { cascadeCNCompletionToCO, cascadeCNReversalToCO } = await import("../../src/api/routes/production-orders.ts");
const d1 = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const status = (co) => db.raw.prepare("SELECT status AS s FROM consignment_orders WHERE id = ?").get(co).s;

let n = 0;
/** An order of `pieces` pieces; `notes` = [status, [piece index or null = a line that names no piece]]. */
function order(pieces, notes, orderStatus = "READY_TO_SHIP") {
  const co = `co${++n}`;
  run("INSERT INTO consignment_orders (id, company_co_id, customer_id, customer_name, status) VALUES (?, ?, 'c1', 'Shop One', ?)", co, co.toUpperCase(), orderStatus);
  for (let i = 0; i < pieces; i++) {
    run("INSERT INTO production_orders (id, po_no, consignment_order_id, product_code, product_name, quantity, status) VALUES (?, ?, ?, 'STOOL-A', 'Stool', 1, 'COMPLETED')", `${co}-p${i}`, `${co}-0${i + 1}`, co);
  }
  notes.forEach(([st, lines], i) => {
    run("INSERT INTO consignment_notes (id, note_number, type, customer_id, customer_name, consignment_order_id, status) VALUES (?, ?, 'OUT', 'c1', 'Shop One', ?, ?)", `${co}-n${i}`, `${co}-CN${i}`, co, st);
    lines.forEach((piece, k) => run("INSERT INTO consignment_items (id, consignment_note_id, product_code, product_name, quantity, production_order_id) VALUES (?, ?, 'STOOL-A', 'Stool', 1, ?)", `${co}-i${i}${k}`, `${co}-n${i}`, piece === null ? null : `${co}-p${piece}`));
  });
  return co;
}
async function sold(co) { await cascadeCNCompletionToCO(d1, co); return status(co); }

test("a piece that is on no note yet keeps the order open", async () => {
  const co = order(3, [["FULLY_SOLD", [0, 1]]]);
  assert.equal(await sold(co), "READY_TO_SHIP");
  run("UPDATE production_orders SET status = 'CANCELLED' WHERE id = ?", `${co}-p2`);
  assert.equal(await sold(co), "DELIVERED", "a cancelled piece is not waited for");
});

test("every piece on a sold or closed note: DELIVERED; one note still open: not", async () => {
  assert.equal(await sold(order(2, [["FULLY_SOLD", [0]], ["CLOSED", [1]]])), "DELIVERED");
  assert.equal(await sold(order(2, [["FULLY_SOLD", [0]], ["ACTIVE", [1]]])), "READY_TO_SHIP");
  assert.equal(await sold(order(1, [["RETURNED", [0]]])), "READY_TO_SHIP");
  assert.equal(await sold(order(1, [])), "READY_TO_SHIP");
});

test("notes that name no piece finish the order as before", async () => {
  assert.equal(await sold(order(2, [["FULLY_SOLD", [null]]])), "DELIVERED");
});

test("going back: an order that owes a piece again reopens, a finished one stays", async () => {
  const owes = order(2, [["ACTIVE", [0, 1]]], "DELIVERED");
  await cascadeCNReversalToCO(d1, owes);
  assert.equal(status(owes), "READY_TO_SHIP");
  const done = order(1, [["FULLY_SOLD", [0]]], "DELIVERED");
  await cascadeCNReversalToCO(d1, done);
  assert.equal(status(done), "DELIVERED");
});
