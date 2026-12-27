// In-memory SQLite read through the app's own SQL translator, with rows under
// the names the live adapter gives them. Used by older-lists.test.mjs.
import { readFileSync } from "node:fs";
import { translateSql } from "../src/api/lib/supabase-compat.ts";

const renameMap = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
const ORIGINAL = Object.fromEntries(Object.entries(renameMap).map(([camel, snake]) => [snake, camel]));

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node < 22: the tests skip */
}
export const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const SCHEMA = `
CREATE TABLE service_cases (id TEXT PRIMARY KEY, case_no TEXT, source_type TEXT, source_id TEXT, source_no TEXT, customer_id TEXT, customer_name TEXT, customer_state TEXT, issue_description TEXT, issue_photos TEXT, action_log TEXT, root_cause_category TEXT, root_cause_notes TEXT, root_cause_details TEXT, responsibleunit TEXT, investigatingat TEXT, rootcauses TEXT, affected_product_ids TEXT, prevention_action TEXT, prevention_status TEXT, prevention_owner TEXT, status TEXT, pre_cancel_status TEXT, external_ref TEXT, created_by TEXT, created_by_name TEXT, created_at TEXT, closed_at TEXT, notes TEXT);
CREATE TABLE service_orders (id TEXT PRIMARY KEY, service_order_no TEXT, case_id TEXT, source_type TEXT, source_id TEXT, source_no TEXT, customer_id TEXT, customer_name TEXT, mode TEXT, status TEXT, pre_cancel_status TEXT, created_by TEXT, created_by_name TEXT, created_at TEXT, closed_at TEXT, notes TEXT);
CREATE TABLE service_order_lines (id TEXT PRIMARY KEY, service_order_id TEXT, source_line_id TEXT, product_id TEXT, product_code TEXT, product_name TEXT, qty REAL, issue_summary TEXT, resolution_production_order_id TEXT, resolution_fg_batch_id TEXT);
CREATE TABLE service_order_returns (id TEXT PRIMARY KEY, service_order_id TEXT, service_order_line_id TEXT, product_id TEXT, product_code TEXT, received_at TEXT, received_by TEXT, received_by_name TEXT, condition TEXT, repair_notes TEXT, repaired_at TEXT, repaired_by TEXT, repaired_by_name TEXT, scrapped_via_adjustment_id TEXT, notes TEXT, created_at TEXT);
CREATE TABLE sales_orders (id TEXT PRIMARY KEY, company_so_id TEXT, status TEXT, caseid TEXT, created_at TEXT, customer_po_id TEXT, customer_id TEXT);
CREATE TABLE consignment_orders (id TEXT PRIMARY KEY, customer_co_id TEXT, customer_id TEXT);
CREATE TABLE customers (id TEXT PRIMARY KEY, name TEXT, salesperson_user_id TEXT);
CREATE TABLE delivery_returns (id TEXT PRIMARY KEY, return_no TEXT, delivery_order_id TEXT, do_no TEXT, sales_order_id TEXT, company_so_id TEXT, customer_id TEXT, customer_name TEXT, customer_po_id TEXT, return_type TEXT, status TEXT, service_case_id TEXT, service_order_id TEXT, credit_note_id TEXT, reason TEXT, notes TEXT, returned_at TEXT, created_at TEXT, updated_at TEXT, org_id TEXT DEFAULT 'hookka');
CREATE TABLE delivery_return_items (id TEXT PRIMARY KEY, delivery_return_id TEXT, production_order_id TEXT, po_no TEXT, product_code TEXT, product_name TEXT, wip_label TEXT, quantity REAL, problem TEXT, disposition TEXT, fg_unit_id TEXT, was_invoiced INTEGER, fabric_code TEXT, size_label TEXT, special_order TEXT, sales_order_no TEXT, customer_po TEXT, customer_so TEXT, reference TEXT, item_category TEXT, divan_height_inches REAL, leg_height_inches REAL, gap_inches REAL);
CREATE TABLE credit_notes (id TEXT PRIMARY KEY, status TEXT);
CREATE TABLE stock_adjustments (id TEXT PRIMARY KEY, org_id TEXT DEFAULT 'hookka', adj_no TEXT, type TEXT, item_id TEXT, item_code TEXT, item_name TEXT, qty_delta REAL, unit_cost_sen INTEGER, total_cost_sen INTEGER, direction TEXT, reason TEXT, notes TEXT, adjusted_by TEXT, adjusted_by_name TEXT, adjusted_at TEXT, created_at TEXT, caseid TEXT);
`;

export function openDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SCHEMA);
  const camel = (row) =>
    row && Object.fromEntries(Object.entries(row).flatMap(([k, v]) => [[k, v], [ORIGINAL[k] ?? k, v]]));
  const log = [];
  const prepare = (sql) => {
    const skip = /ADD COLUMN IF NOT EXISTS|information_schema|pg_indexes|^\s*(CREATE|ALTER)/i.test(sql);
    const text = translateSql(sql).replace(/\$(\d+)/g, "?$1");
    let vals = [];
    const stmt = {
      bind: (...args) => ((vals = args), stmt),
      all: async () => {
        if (skip) return { results: [] };
        log.push({ sql, binds: vals.length });
        return { results: raw.prepare(text).all(...vals).map(camel) };
      },
      first: async () => (skip ? null : camel(raw.prepare(text).get(...vals)) ?? null),
      run: async () => ({ success: true, meta: { changes: skip ? 0 : Number(raw.prepare(text).run(...vals).changes) } }),
    };
    return stmt;
  };
  const insert = (table, row) => {
    const cols = Object.keys(row);
    raw.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => row[c]));
  };
  return { DB: { prepare, batch: async (list) => Promise.all(list.map((s) => s.run())) }, insert, log };
}
