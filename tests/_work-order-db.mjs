// The spare WIP test database plus what the production order routes and the real
// scan completion touch, and an app with both mounted.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { confirmOrder, hasSqlite, openDb, seed } from "./_spare-wip-db.mjs";
import { workOrdersAdmin, workOrdersWorker } from "../src/api/routes/work-orders.ts";
import productionOrders from "../src/api/routes/production-orders.ts";
import orderPieces from "../src/api/routes/order-pieces.ts";
import adjustments from "../src/api/routes/stock-adjustments.ts";
import sheetsSync from "../src/api/routes/sheets-sync.ts";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";
import { reconcileWip } from "../src/api/lib/wip-expected.ts";
import { loadSpareRows, spareByCode } from "../src/api/lib/spare-wip-store.ts";

const EXTRA = `
CREATE TABLE users (id TEXT, display_name TEXT, email TEXT);
INSERT INTO users VALUES ('u1', 'Office', NULL);
CREATE TABLE workers (id TEXT, emp_no TEXT, name TEXT, is_outsource INTEGER, status TEXT, resigned_at TEXT, department_code TEXT, department_codes TEXT, basic_salary_sen INTEGER, working_days_per_month INTEGER, working_hours_per_day REAL);
INSERT INTO workers (id, emp_no, name, is_outsource, status, resigned_at, department_code, basic_salary_sen, working_days_per_month, working_hours_per_day) VALUES ('w1', 'E1', 'Ali', 0, 'ACTIVE', NULL, 'WEBBING', 205000, 26, 9), ('w2', 'E2', 'Siti', 0, 'ACTIVE', NULL, 'WEBBING', 205000, 26, 9);
CREATE TABLE public_holidays (id TEXT, date TEXT, name TEXT);
CREATE TABLE worker_tokens (token TEXT, worker_id TEXT, issued_at INTEGER);
INSERT INTO worker_tokens VALUES ('t1', 'w1', NULL), ('t2', 'w2', NULL);
CREATE TABLE piece_pics (id INTEGER PRIMARY KEY AUTOINCREMENT, job_card_id TEXT, piece_no INTEGER, pic1_id TEXT, pic1_name TEXT, pic2_id TEXT, pic2_name TEXT, completed_at TEXT, last_scan_at TEXT, bound_sticker_key TEXT, UNIQUE (job_card_id, piece_no));
CREATE TABLE sales_order_items (id TEXT PRIMARY KEY, sales_order_id TEXT, line_no INTEGER, line_suffix TEXT, product_id TEXT, product_code TEXT, product_name TEXT, item_category TEXT, size_code TEXT, size_label TEXT, fabric_code TEXT, quantity INTEGER, gap_inches REAL, divan_height_inches REAL, leg_height_inches REAL, special_order TEXT, notes TEXT, base_price_sen INTEGER, unit_price_sen INTEGER, line_total_sen INTEGER, divan_price_sen INTEGER, leg_price_sen INTEGER, special_order_price_sen INTEGER, fabric_id TEXT);
CREATE TABLE wip_cascade_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT DEFAULT (lower(hex(randomblob(16)))), org_id TEXT NOT NULL, job_card_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL, source TEXT NOT NULL, applied_at TEXT DEFAULT (STRFTIME('%Y-%m-%d %H:%M:%f','now')), attempt INTEGER NOT NULL DEFAULT 1);
CREATE TABLE raw_materials (id TEXT PRIMARY KEY, item_code TEXT, description TEXT, item_group TEXT, base_uom TEXT, balance_qty REAL, status TEXT, is_active INTEGER);
INSERT INTO raw_materials VALUES ('rm1', 'WEB', 'Elastic webbing', 'S.WEBB', 'MTR', 100, 'ACTIVE', 1), ('rm2', 'BF-1', 'Fabric', 'S.M-FABR', 'MTR', 100, 'ACTIVE', 1);
CREATE TABLE rm_batches (id TEXT PRIMARY KEY, rm_id TEXT, source TEXT, source_ref_id TEXT, received_date TEXT, original_qty REAL, remaining_qty REAL NOT NULL, unit_cost_sen INTEGER, created_at TEXT, notes TEXT);
INSERT INTO rm_batches VALUES ('b1', 'rm1', 'OPENING', NULL, '2026-01-01', 100, 100, 10, '', NULL);
CREATE TABLE cost_ledger (id TEXT PRIMARY KEY, date TEXT, type TEXT, item_type TEXT, item_id TEXT, batch_id TEXT, qty REAL, direction TEXT, unit_cost_sen INTEGER, total_cost_sen INTEGER, ref_type TEXT, ref_id TEXT, notes TEXT, created_at TEXT, worker_id TEXT);
CREATE TABLE bom_versions (id TEXT, product_id TEXT, product_code TEXT, status TEXT, tree TEXT);
CREATE TABLE bom_components (id TEXT, product_id TEXT, material_category TEXT, material_name TEXT, qty_per_unit REAL, unit TEXT, waste_pct REAL);
CREATE TABLE component_bom_lines (id TEXT, org_id TEXT, parent_code TEXT, child_code TEXT, child_name TEXT, qty_per REAL, waste_pct REAL);
CREATE TABLE purchase_orders (id TEXT, po_no TEXT, expected_date TEXT, supplier_name TEXT, status TEXT);
INSERT INTO purchase_orders VALUES ('pu1', 'PO-1', '2027-01-01', 'Sup', 'SUBMITTED');
CREATE TABLE purchase_order_items (id TEXT, purchase_order_id TEXT, material_code TEXT, material_name TEXT, quantity REAL, received_qty REAL, unit TEXT);
INSERT INTO purchase_order_items VALUES ('pi1', 'pu1', 'WEB', 'WEB - Elastic webbing', 7, 0, 'MTR');
CREATE TABLE supplier_material_bindings (supplier_id TEXT, material_code TEXT, is_main_supplier INTEGER, unit_price REAL, lead_time_days INTEGER, moq REAL);
CREATE TABLE suppliers (id TEXT, name TEXT);
CREATE TABLE job_card_events (id TEXT, job_card_id TEXT, production_order_id TEXT, event_type TEXT, payload TEXT, actor_user_id TEXT, actor_name TEXT, source TEXT, ts TEXT);
CREATE TABLE outsource_issue_cards (issue_id TEXT, job_card_id TEXT, piece_no INTEGER, org_id TEXT);
CREATE TABLE audit_events (id TEXT, actor_user_id TEXT, actor_user_name TEXT, actor_role TEXT, resource TEXT, resource_id TEXT, action TEXT, before_json TEXT, after_json TEXT, source TEXT, ip_address TEXT, user_agent TEXT);
CREATE TABLE attendance_records (employee_id TEXT, date TEXT, clock_in TEXT, clock_out TEXT, department_code TEXT);
CREATE TABLE dept_scan_events (workerid TEXT, date TEXT, departmentcode TEXT, atmin INTEGER, createdat TEXT);
CREATE TABLE consignment_orders (id TEXT, status TEXT, company_co_id TEXT, customer_delivery_date TEXT, hookka_expected_dd TEXT);
CREATE TABLE delivery_orders (id TEXT, status TEXT);
CREATE TABLE delivery_order_items (id TEXT, delivery_order_id TEXT, production_order_id TEXT);
CREATE TABLE production_orders_list_snapshot (org_id TEXT, cache_key TEXT);
ALTER TABLE production_orders ADD COLUMN pre_cancel_status TEXT;
ALTER TABLE production_orders ADD COLUMN is_stock INTEGER;
ALTER TABLE production_orders ADD COLUMN stock_origin_so_id TEXT;
ALTER TABLE production_orders ADD COLUMN org_id TEXT DEFAULT 'hookka';
`;
const SO_COLUMNS = `customer_po TEXT, customer_po_id TEXT, customer_po_date TEXT, customer_so TEXT, customer_so_id TEXT, reference TEXT, customer_id TEXT, customer_name TEXT, customer_state TEXT, hub_id TEXT, hub_name TEXT, company_so TEXT, company_so_date TEXT, customer_delivery_date TEXT, hookka_expected_dd TEXT, hookka_delivery_order TEXT, subtotal_sen INTEGER, total_sen INTEGER, overdue TEXT, notes TEXT, created_at TEXT, updated_at TEXT, org_id TEXT, is_stock INTEGER, hold_reason TEXT, held_by TEXT, held_at TEXT`;

export function openWorkOrderDb() {
  const db = openDb();
  seed(db);
  db.raw.exec(EXTRA);
  for (const c of SO_COLUMNS.split(", ")) db.raw.exec(`ALTER TABLE sales_orders ADD COLUMN ${c}`);
  db.raw.function("GREATEST", { varargs: true }, (...a) => Math.max(...a.map(Number)));
  db.raw.function("SPLIT_PART", (s, sep, k) => String(s ?? "").split(sep)[k - 1] ?? "");
  // Every webbed left arm uses 2 metres of webbing.
  for (const b of db.raw.prepare("SELECT id, wip_components AS w FROM bom_templates WHERE product_code LIKE '5531-%'").all()) {
    const bom = JSON.parse(b.w);
    const walk = (x) => {
      if (/Left Arm \(Webbing\)/.test(x.wipCode)) x.materials = [{ code: "WEB", name: "Elastic webbing", inventoryCode: "WEB", qty: 2 }];
      (x.children ?? []).forEach(walk);
    };
    bom.forEach(walk);
    db.raw.prepare("UPDATE bom_templates SET wip_components = ? WHERE id = ?").run(JSON.stringify(bom), b.id);
  }
  // Postgres-only table definitions: the tables are made above.
  const prepare = db.prepare;
  db.prepare = (sql) => prepare(/^\s*CREATE TABLE[^(]*\([\s\S]*(gen_random_uuid|TIMESTAMPTZ|JSONB)/i.test(sql) ? "SELECT 1" : sql);
  return db;
}

export function appFor(db, { role = "SUPER_ADMIN" } = {}) {
  const app = new Hono();
  app.onError((e, c) => c.json({ success: false, error: String(e?.stack ?? e) }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", db);
    if (!c.req.path.startsWith("/api/worker/")) {
      c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", role);
    }
    await next();
  });
  app.route("/api/worker/work-order", workOrdersWorker);
  app.route("/api/work-orders", workOrdersAdmin);
  app.route("/api/production-orders", productionOrders);
  app.route("/api/order-pieces", orderPieces);
  app.route("/adj", adjustments);
  app.route("/sheets", sheetsSync);
  return async (method, path, body, headers = {}) => {
    const res = await app.request(
      path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) },
      { SHEETS_SYNC_SECRET: "k" }, { waitUntil(p) { p?.catch?.(() => {}); }, passThroughOnException() {} },
    );
    return { status: res.status, body: await res.json() };
  };
}

export const all = (db, sql, ...a) => db.raw.prepare(sql).all(...a);
export const one = (db, sql, ...a) => db.raw.prepare(sql).get(...a);

/** Punch a worker in today and scan a department's QR. */
export function punchIn(db, worker, dept) {
  const today = todayYmdMalaysia(new Date());
  db.raw.prepare("INSERT INTO attendance_records (employee_id, date, clock_in, clock_out) VALUES (?, ?, '08:00', '')").run(worker, today);
  db.raw.prepare("INSERT INTO dept_scan_events VALUES (?, ?, ?, 480, ?)").run(worker, today, dept, new Date().toISOString());
}

/** A customer order with its delivery date. */
export async function order(db, id, due, items, opts) {
  const pos = await confirmOrder(db, id, items, opts);
  db.raw.prepare("UPDATE production_orders SET target_end_date = ?, customer_name = ? WHERE sales_order_id = ?").run(due, `Cust ${id}`, id);
  return pos;
}

/** WIP stock = completions + spare, for every code. */
export async function balance(db) {
  const camel = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v])));
  return reconcileWip(
    camel(all(db, "SELECT * FROM production_orders WHERE status <> 'CANCELLED'")), camel(all(db, "SELECT * FROM job_cards")),
    camel(all(db, "SELECT id, code, stock_qty FROM wip_items")), spareByCode(await loadSpareRows(db, "hookka")),
  ).rows;
}

// --- shortcuts the tests share ----------------------------------------------
export const ARM = { code: "5531-1A(LHF)", size: "28" };
export const T1 = { "x-worker-token": "t1" };
export const T2 = { "x-worker-token": "t2" };
let n = 0;
export const rid = () => `req-${++n}`;

export const t = (name, fn) =>
  test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
    const db = openWorkOrderDb();
    await fn(db, appFor(db));
  });

export const ok = (r) => { assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 1500)); return r.body.data; };
export const need = async (call, dept, part = "Left Arm") =>
  (await call("GET", `/api/work-orders/need?dept=${dept}`)).body.data.find((r) => r.partName === part);
export const create = (call, body) => call("POST", "/api/work-orders", { requestId: rid(), source: "MRP", ...body });
/** Order `qty` of a part by its line on the need list. */
export const make = async (call, dept, qty, more = {}) => {
  const row = await need(call, dept, more.part);
  const d = ok(await create(call, { dept, lines: [{ needKey: row.key, qty }], markSent: more.markSent, dueDate: more.dueDate }));
  return ok(await call("GET", `/api/work-orders/${d.id}`));
};
export const arms = (db, poId, dept) =>
  one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND wip_type = 'SOFA_ARMREST' AND wip_label LIKE '%Left Arm%' AND department_code = ?", poId, dept);
export const poOf = (db, cardId) => one(db, "SELECT production_order_id AS p FROM job_cards WHERE id = ?", cardId).p;
export const patch = (call, db, cardId, status, more = {}) =>
  call("PATCH", `/api/production-orders/${poOf(db, cardId)}`, { jobCardId: cardId, status, completedDate: status === "COMPLETED" ? "2026-12-24" : "", ...more });
/** Finish the wood and frame steps under every webbing card of an order. */
export async function frames(call, db, doc) {
  for (const card of doc.lines.flatMap((l) => l.cards)) {
    for (const d of ["WOOD_CUT", "FRAMING"]) {
      const c = arms(db, poOf(db, card.jobCardId), d);
      if (c.status !== "COMPLETED") ok(await patch(call, db, c.id, "COMPLETED"));
    }
  }
}
export const status = (db, id) => one(db, "SELECT status FROM job_cards WHERE id = ?", id).status;
export const webbing = (db) => one(db, "SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm1'").q;
export const spare = (db) => one(db, "SELECT COALESCE(SUM(qty), 0) AS q FROM spare_wip").q;
export const count = (db, sql, ...a) => one(db, `SELECT COUNT(*) AS n FROM ${sql}`, ...a).n;
export const cardIds = (doc, stock) => doc.lines.flatMap((l) => l.cards).filter((c) => c.isStock === stock).map((c) => c.jobCardId);
/** Put pieces of the left arm into WIP stock by hand. */
export async function stockIn(call, deptCode, qty) {
  const o = (await call("GET", "/adj/spare-options?category=SOFA&model=5531")).body.data;
  const r = await call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{
    category: "SOFA", model: "5531", partId: o.parts.find((p) => p.partName === "Left Arm").id, direction: "IN", reason: "FOUND", qty, deptCode,
  }] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}
export const report = (call, doc, requestId, lines, h = T1) =>
  call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId, lines }, h);
