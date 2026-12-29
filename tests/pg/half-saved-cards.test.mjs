// The health check "half-saved cards": names a scanned card whose stock, labour or material
// never followed, and no other card. Made-up records.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const { getSql } = await import("../../src/api/lib/db-pg.ts");
const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
const { halfSavedCards } = await import("../../src/api/lib/half-saved-cards.ts");
const d1 = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
run("CREATE TABLE IF NOT EXISTS rm_consume_marks (po_id TEXT, wip_key TEXT, dept_code TEXT)");
run("CREATE TABLE IF NOT EXISTS dead_stock_orders (po_id TEXT)");

let n = 0;
function card({ dept = "WEBBING", day = "2026-12-10", by = "scan", minutes = 12, stock = true, labour = true, material = null, code = "STOOL-A" } = {}) {
  const id = `c${++n}`;
  run("INSERT INTO production_orders (id, po_no, product_code, product_name, quantity, status) VALUES (?, ?, ?, 'Stool', 1, 'IN_PROGRESS')", `po-${id}`, `PO-${id}`, code);
  run("INSERT INTO job_cards (id, production_order_id, department_code, wip_key, status, completed_date, est_minutes) VALUES (?, ?, ?, 'BASE', 'COMPLETED', ?, ?)", id, `po-${id}`, dept, day, minutes);
  run("INSERT INTO job_card_events (id, job_card_id, production_order_id, event_type, payload, source, ts) VALUES (?, ?, ?, 'STATUS_CHANGED', ?, ?, ?)", `e-${id}`, id, `po-${id}`, JSON.stringify({ from: "WAITING", to: "COMPLETED" }), by, `${day}T02:00:00.000Z`);
  if (stock) run("INSERT INTO wip_cascade_log (id, job_card_id, from_status, to_status, applied_at) VALUES (?, ?, 'WAITING', 'COMPLETED', ?)", crypto.randomUUID(), id, `${day}T02:00:00.000Z`);
  if (labour) run("INSERT INTO cost_ledger (id, date, type, item_type, item_id, qty, direction, unit_cost_sen, total_cost_sen, ref_type, ref_id) VALUES (?, ?, 'LABOR_POSTED', 'WIP', 'x', 1, 'IN', 1, 1, 'JOB_CARD', ?)", `l-${id}`, day, id);
  if (material) run("INSERT INTO rm_consume_marks (po_id, wip_key, dept_code) VALUES (?, 'BASE', ?)", `po-${id}`, dept);
  return `PO-${id}`;
}

test("only the scanned cards with something missing are named, with what is missing", async () => {
  card();
  const noStock = card({ stock: false });
  const noLabour = card({ labour: false });
  card({ labour: false, minutes: 0 }); // no minutes, nothing to post
  card({ stock: false, by: "ui" }); // not a scan
  card({ stock: false, day: "2026-11-30" }); // another month
  card({ dept: "PACKING", stock: false, labour: false }); // Packing posts goods with the order
  card({ code: "SOFA-B", material: true });
  const noMaterial = card({ code: "SOFA-B", stock: false });
  const r = await halfSavedCards(d1, "2026-12");
  assert.equal(r.scanned, 7, JSON.stringify(r));
  assert.equal(r.found, 3);
  assert.deepEqual(Object.fromEntries(r.cards.map((c) => [c.order, c.missing])), { [noStock]: ["stock"], [noLabour]: ["labour"], [noMaterial]: ["stock", "material"] });
  assert.deepEqual(r.byDept, [{ dept: "WEBBING", cards: 3, stock: 2, labour: 1, material: 1 }]);
  assert.equal((await halfSavedCards(d1, "2026-11")).found, 1);
});
