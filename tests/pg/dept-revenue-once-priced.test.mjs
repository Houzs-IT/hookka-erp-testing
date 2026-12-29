// Department revenue on a real Postgres: every department an order went through gets its whole value.
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";
import { loadDeptRevenue } from "../../src/api/lib/dept-revenue.ts";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const live = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);

function order(id, { category = "BEDFRAME", quantity = 1, price, invoiced, cards }) {
  run("INSERT INTO sales_orders (id, company_so_id, customer_id, customer_name, status) VALUES (?, ?, 'c1', 'Shop One', 'CONFIRMED')", `so-${id}`, `SO-${id}`);
  run("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_code, quantity, unit_price_sen) VALUES (?, ?, 1, 'P-1', ?, ?)", `l-${id}`, `so-${id}`, quantity, price);
  run("INSERT INTO production_orders (id, po_no, sales_order_id, line_no, product_code, product_name, item_category, quantity, status, org_id) VALUES (?, ?, ?, 1, 'P-1', 'Item', ?, ?, 'IN_PROGRESS', 'hookka')", id, `SO-${id}-01`, `so-${id}`, category, quantity);
  if (invoiced) {
    run("INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status) VALUES (?, ?, 'c1', 'Shop One', 'SENT')", `inv-${id}`, `INV-${id}`);
    run("INSERT INTO invoice_items (id, invoice_id, production_order_id, product_code, quantity, unit_price_sen) VALUES (?, ?, ?, 'P-1', ?, ?)", `ii-${id}`, `inv-${id}`, id, quantity, invoiced);
  }
  cards.forEach(([dept, day, wip = "HEADBOARD"], i) =>
    run("INSERT INTO job_cards (id, production_order_id, department_code, status, completed_date, wip_type, wip_qty, sequence) VALUES (?, ?, ?, ?, ?, ?, 1, ?)", `${id}-${i}`, id, dept, day ? "COMPLETED" : "WAITING", day ?? null, wip, i));
}

test("each finished department has the order's value once; the invoice price wins; other days and open cards are out", async () => {
  order("a", { price: 50000, quantity: 2, cards: [["FAB_CUT", "2026-12-02"], ["FRAMING", "2026-12-03"], ["FRAMING", "2026-12-05", "DIVAN"], ["PACKING", null]] });
  order("b", { price: 30000, invoiced: 28000, cards: [["FAB_CUT", "2026-12-02"], ["WEBBING", "2026-11-30"]] });
  const rows = await loadDeptRevenue(live, "hookka", "2026-12-01", "2026-12-31");
  assert.deepEqual(rows.map((r) => [r.orderKey, r.deptCode, r.date, r.totalSen, r.qty, r.bedPiece]).sort(), [
    ["so-a", "FAB_CUT", "2026-12-02", 100000, 2, "SET"],
    ["so-a", "FRAMING", "2026-12-05", 100000, 2, "SET"],
    ["so-b", "FAB_CUT", "2026-12-02", 28000, 1, "HB"],
  ]);
});
