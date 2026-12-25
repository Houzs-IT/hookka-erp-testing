// The dead stock routes over one in-memory database, with the columns the live
// tables have (tests that miss one only prove the gap). See _spare-wip-db.mjs.
import test from "node:test";
import { Hono } from "hono";
import { hasSqlite, openDb, seed } from "./_spare-wip-db.mjs";
import adjustments from "../src/api/routes/stock-adjustments.ts";
import allocations from "../src/api/routes/stock-allocations.ts";
import inventory from "../src/api/routes/inventory.ts";
import inventoryWip from "../src/api/routes/inventory-wip.ts";
import stockCount from "../src/api/routes/stock-count.ts";
import salesOrders from "../src/api/routes/sales-orders.ts";
import { applyPoStatusChange, applyPoUpdate } from "../src/api/routes/production-orders/_helpers.ts";

const EXTRA = `
DROP TABLE sales_orders; DROP TABLE fg_units;
CREATE TABLE sales_orders (id TEXT PRIMARY KEY, org_id TEXT DEFAULT 'hookka', customer_po TEXT, customer_po_id TEXT, customer_po_date TEXT, customer_so TEXT, customer_so_id TEXT, reference TEXT, customer_id TEXT NOT NULL, customer_name TEXT NOT NULL, customer_state TEXT, hub_id TEXT, hub_name TEXT, company_so TEXT, company_so_id TEXT, company_so_date TEXT, customer_delivery_date TEXT, hookka_expected_dd TEXT, hookka_delivery_order TEXT, subtotal_sen INTEGER NOT NULL DEFAULT 0, total_sen INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, overdue TEXT, is_stock INTEGER NOT NULL DEFAULT 0, is_service_order INTEGER, notes TEXT, sales_org_code TEXT, hold_reason TEXT, held_by TEXT, held_at TEXT, pre_hold_status TEXT, pre_cancel_status TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE sales_order_items (id TEXT PRIMARY KEY, org_id TEXT DEFAULT 'hookka', sales_order_id TEXT NOT NULL, line_no INTEGER NOT NULL, line_suffix TEXT, product_id TEXT, product_code TEXT, product_name TEXT, item_category TEXT, size_code TEXT, size_label TEXT, fabric_id TEXT, fabric_code TEXT, quantity INTEGER NOT NULL, gap_inches REAL, divan_height_inches REAL, divan_price_sen INTEGER DEFAULT 0, leg_height_inches REAL, leg_price_sen INTEGER DEFAULT 0, special_order TEXT, special_order_price_sen INTEGER DEFAULT 0, base_price_sen INTEGER DEFAULT 0, unit_price_sen INTEGER DEFAULT 0, line_total_sen INTEGER DEFAULT 0, total_height_price_sen INTEGER DEFAULT 0, custom_specials TEXT, discount_sen INTEGER DEFAULT 0, notes TEXT, repairscope TEXT);
CREATE TABLE fg_units (id TEXT PRIMARY KEY, unit_serial TEXT, short_code TEXT, so_id TEXT, so_no TEXT, so_line_no INTEGER, po_id TEXT, po_no TEXT, product_code TEXT, product_name TEXT, unit_no INTEGER, total_units INTEGER, piece_no INTEGER, total_pieces INTEGER, piece_name TEXT, customer_name TEXT, customer_hub TEXT, mfd_date TEXT, status TEXT, batch_id TEXT, do_id TEXT, cn_id TEXT);
CREATE TABLE fg_batches (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, production_order_id TEXT, completed_date TEXT NOT NULL, original_qty INTEGER NOT NULL, remaining_qty INTEGER NOT NULL, unit_cost_sen INTEGER NOT NULL, material_cost_sen INTEGER, labor_cost_sen INTEGER, overhead_cost_sen INTEGER, created_at TEXT);
CREATE TABLE fg_stock_events (id TEXT PRIMARY KEY, org_id TEXT DEFAULT 'hookka', fg_unit_id TEXT, event_type TEXT, direction INTEGER, from_status TEXT, to_status TEXT, doc_type TEXT, doc_id TEXT, doc_no TEXT, product_code TEXT, batch_id TEXT, unit_cost_sen INTEGER, occurred_at TEXT, actor_type TEXT, actor_id TEXT, actor_name TEXT, reverses_doc_type TEXT, reverses_doc_id TEXT, note TEXT, created_at TEXT);
CREATE TABLE stock_allocations (id TEXT PRIMARY KEY, org_id TEXT, action TEXT, direction INTEGER, quantity INTEGER, product_code TEXT, sales_order_id TEXT, sales_order_no TEXT, so_item_id TEXT, so_line_no INTEGER, source_po_id TEXT, actor_type TEXT, actor_id TEXT, actor_name TEXT, occurred_at TEXT, reverses_id TEXT, reason TEXT, created_at TEXT);
CREATE TABLE raw_materials (id TEXT, org_id TEXT DEFAULT 'hookka', item_code TEXT, item_group TEXT);
INSERT INTO raw_materials (id, item_code, item_group) VALUES ('f1','BF-1','B.M-FABR'),('f2','BF-2','B.M-FABR'),('x','SCREW','HARDWARE');
CREATE TABLE rack_locations (id TEXT, rack TEXT);
CREATE TABLE rack_items (id INTEGER PRIMARY KEY, rack_location_id TEXT, production_order_id TEXT);
CREATE TABLE piece_pics (id TEXT, org_id TEXT DEFAULT 'hookka', job_card_id TEXT, piece_no INTEGER, pic1_id TEXT, pic1_name TEXT, pic2_id TEXT, pic2_name TEXT, completed_at TEXT, updated_at TEXT, last_scan_at TEXT);
CREATE TABLE delivery_orders (id TEXT, do_no TEXT, sales_order_id TEXT, driver_name TEXT, hookka_expected_dd TEXT, status TEXT, dispatched_at TEXT, delivered_at TEXT);
CREATE TABLE delivery_order_items (org_id TEXT DEFAULT 'hookka', production_order_id TEXT, delivery_order_id TEXT, sales_order_no TEXT);
CREATE TABLE consignment_notes (id TEXT, status TEXT, dispatched_at TEXT, in_transit_at TEXT, delivered_at TEXT);
CREATE TABLE consignment_order_items (consignment_order_id TEXT, line_no INTEGER, product_code TEXT, unit_price_sen INTEGER);
CREATE TABLE consignment_items (org_id TEXT DEFAULT 'hookka', production_order_id TEXT, consignment_note_id TEXT);
CREATE TABLE price_overrides (id TEXT, so_id TEXT, so_number TEXT, line_index INTEGER, original_price INTEGER, override_price INTEGER, reason TEXT, approved_by TEXT, timestamp TEXT);
CREATE TABLE invoices (id TEXT, invoice_no TEXT, sales_order_id TEXT, company_so_id TEXT, delivery_order_id TEXT, status TEXT, total_sen INTEGER, paid_amount INTEGER, payment_date TEXT);
CREATE TABLE delivery_hubs (id TEXT, short_name TEXT, customer_id TEXT, state TEXT);
CREATE TABLE users (id TEXT, display_name TEXT, email TEXT);
INSERT INTO users VALUES ('u1', 'Office', NULL);
CREATE TABLE so_status_changes (id TEXT, so_id TEXT, from_status TEXT, to_status TEXT, changed_by TEXT, timestamp TEXT, notes TEXT, auto_actions TEXT);
CREATE TABLE cost_ledger (id TEXT, date TEXT, type TEXT, item_type TEXT, item_id TEXT, batch_id TEXT, qty REAL, direction TEXT, unit_cost_sen INTEGER, total_cost_sen INTEGER, ref_type TEXT, ref_id TEXT, notes TEXT, org_id TEXT DEFAULT 'hookka');
CREATE TABLE audit_events (id TEXT, org_id TEXT, actor_user_id TEXT, actor_user_name TEXT, actor_role TEXT, resource TEXT, resource_id TEXT, action TEXT, before_json TEXT, after_json TEXT, source TEXT, ts TEXT, ip_address TEXT, user_agent TEXT);
CREATE TABLE inventory_fg_stock_snapshot (org_id TEXT, cache_key TEXT NOT NULL DEFAULT '', data TEXT, built_at TEXT, refresh_count INTEGER DEFAULT 0, built_from TEXT, source_rows INTEGER, updated_at TEXT, PRIMARY KEY (org_id, cache_key));
CREATE TABLE IF NOT EXISTS workers (id TEXT, name TEXT, status TEXT);
ALTER TABLE products ADD COLUMN pieces TEXT;
ALTER TABLE products ADD COLUMN unit_m3 REAL;
ALTER TABLE production_orders ADD COLUMN org_id TEXT DEFAULT 'hookka';
ALTER TABLE production_orders ADD COLUMN is_stock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE production_orders ADD COLUMN stock_origin_so_id TEXT;
ALTER TABLE production_orders ADD COLUMN pre_cancel_status TEXT;
`;

export function deadStockDb() {
  const db = openDb();
  seed(db);
  db.raw.exec(EXTRA);
  const cfg = JSON.parse(db.raw.prepare("SELECT value FROM kv_config").get().value);
  Object.assign(cfg, { gaps: ['12"', '14"'], legHeights: [{ value: '2"' }, { value: '4"' }], sofaLegHeights: [{ value: '4"' }] });
  db.raw.prepare("UPDATE kv_config SET value = ?").run(JSON.stringify(cfg));
  return db;
}
export function deadStockApp(db) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/adj", adjustments);
  app.route("/so", salesOrders);
  app.route("/alloc", allocations);
  app.route("/inv", inventory);
  app.route("/wip", inventoryWip);
  app.route("/count", stockCount);
  app.patch("/po/:id", (c) => applyPoUpdate(c, c.req.param("id")));
  app.post("/po/:id/:next", (c) => applyPoStatusChange(c, c.req.param("id"), c.req.param("next")));
  return async (method, path, body) => {
    const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) }, {}, { waitUntil() {}, passThroughOnException() {} });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
}
export const t = (name, fn) =>
  test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
    const db = deadStockDb();
    await fn(db, deadStockApp(db));
  });

export const BED = { direction: "IN", productCode: "1003-(K)", fabricCode: "BF-1", divanHeightInches: 8, gapInches: 12, legHeightInches: 2, specials: ["Front Drawer"], qty: 1, reason: "FOUND" };
export const SOFA = { direction: "IN", productCode: "5531-1A(LHF)", fabricCode: "BF-1", seatSize: "28", legHeightInches: 4, qty: 1, reason: "FOUND" };
let n = 0;
export const save = (call, lines, requestId = `r${++n}`) => call("POST", "/adj/fg-bulk", { requestId, lines });
export const one = (db, sql, ...a) => db.raw.prepare(sql).get(...a);
export const all = (db, sql, ...a) => db.raw.prepare(sql).all(...a);

/** A customer order saved the way the form saves it. */
export function order(db, id, line = {}, so = {}) {
  const l = { code: "1003-(K)", cat: "BEDFRAME", size: "K", label: "6FT", fabric: "BF-1", qty: 1, gap: 12, divan: 8, leg: 2, special: "Front Drawer", scope: null, ...line };
  db.raw.prepare("INSERT INTO sales_orders (id, customer_id, customer_name, company_so_id, company_so_date, status, is_service_order) VALUES (?,'c1','Cust',?,'2026-12-24','DRAFT',?)").run(id, `SO-${id}`, so.service ? 1 : 0);
  db.raw.prepare("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, size_code, size_label, fabric_code, quantity, gap_inches, divan_height_inches, leg_height_inches, special_order, unit_price_sen, repairscope) VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,100000,?)")
    .run(`i-${id}`, id, `p-${l.code}`, l.code, l.code, l.cat, l.size, l.label, l.fabric, l.qty, l.gap, l.divan, l.leg, l.special, l.scope);
}
export const confirm = (call, id, body = {}) => call("POST", `/so/${id}/confirm`, body);
export const heldBy = (db, id) => all(db, "SELECT id FROM production_orders WHERE sales_order_id = ? AND is_stock = 1", id).map((r) => r.id);

