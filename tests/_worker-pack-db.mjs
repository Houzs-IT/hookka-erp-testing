// The work order test factory (real SQL, real scan routes) plus the worker phone
// pages and the tables that keep their stored copies.
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { one, openWorkOrderDb } from "./_work-order-db.mjs";
import worker from "../src/api/routes/worker.ts";
import { workOrdersAdmin, workOrdersWorker } from "../src/api/routes/work-orders.ts";
import productionOrders from "../src/api/routes/production-orders.ts";
import orderPieces from "../src/api/routes/order-pieces.ts";
import adjustments from "../src/api/routes/stock-adjustments.ts";
import attendance from "../src/api/routes/attendance.ts";
import workingHours from "../src/api/routes/working-hour-entries.ts";
import qcPending from "../src/api/routes/qc-pending.ts";
import workers from "../src/api/routes/workers.ts";
import departments from "../src/api/routes/departments.ts";
import payRules from "../src/api/routes/pay-rules.ts";
import payslips from "../src/api/routes/payslips.ts";
import advances from "../src/api/routes/employee-advances.ts";
import docks from "../src/api/routes/payroll-hour-deductions.ts";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const LIVE = JSON.parse(readFileSync(new URL("./db-schema.json", import.meta.url), "utf8"));
const EXTRA = `
DROP TABLE attendance_records;
ALTER TABLE departments ADD COLUMN is_production INTEGER DEFAULT 1;
CREATE UNIQUE INDEX ux_fg_units ON fg_units (id);
CREATE TABLE worker_pack_version (org_id TEXT NOT NULL, worker_id TEXT NOT NULL, ver INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (org_id, worker_id));
INSERT INTO workers (id, emp_no, name, is_outsource, status, department_code, basic_salary_sen, working_days_per_month, working_hours_per_day) VALUES ('w3', 'E3', 'Third', 0, 'ACTIVE', 'WEBBING', 205000, 26, 9);
INSERT INTO worker_tokens VALUES ('t3', 'w3', NULL);
`;
/** Every table and column of the live database the smaller factories left out. */
function completeSchema(raw) {
  const column = (c) => (c === "org_id" ? "org_id TEXT DEFAULT 'hookka'" : c === "refresh_count" ? "refresh_count INTEGER DEFAULT 0" : `"${c}"`);
  for (const [table, live] of Object.entries(LIVE)) {
    const have = new Set(raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map((r) => r.name));
    // Added at run time, so the list of the live database may not have it yet.
    const cols = live.includes("cache_key") ? [...new Set([...live, "source_rows", "pack_ver", "made_for"])]
      : table === "attendance_records" ? [...new Set([...live, "after_punch_open"])] : live;
    if (have.size > 0) {
      for (const c of cols) if (!have.has(c)) raw.exec(`ALTER TABLE "${table}" ADD COLUMN ${column(c)}`);
      continue;
    }
    const key = cols.includes("cache_key") && cols.includes("org_id") ? ", PRIMARY KEY (org_id, cache_key)" : cols.includes("id") ? ", PRIMARY KEY (id)" : "";
    raw.exec(`CREATE TABLE "${table}" (${cols.map(column).join(", ")}${key})`);
  }
}

/**
 * Tables that exist only through a module's own CREATE TABLE at run time. The
 * modules run it once per process and these tests open many databases, so each
 * database gets them here, from the same text.
 */
function runtimeTables(raw) {
  for (const file of ["employee-advances", "outsource-piece", "ensure-kpi-tables", "worker-penalties", "fg-stock-events"]) {
    const src = readFileSync(new URL(`../src/api/lib/${file}.ts`, import.meta.url), "utf8");
    for (const [, sql] of src.matchAll(/`((?:CREATE TABLE|ALTER TABLE \w+ ADD COLUMN) IF NOT EXISTS [^`]+)`/g)) {
      const text = sql.replace(/DEFAULT now\(\)/gi, "DEFAULT CURRENT_TIMESTAMP");
      if (text.startsWith("CREATE")) { raw.exec(text); continue; }
      const [, table, column] = /^ALTER TABLE (\w+) ADD COLUMN IF NOT EXISTS (\w+)/.exec(text);
      if (raw.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) continue;
      raw.exec(text.replace("IF NOT EXISTS ", ""));
    }
  }
}

export const today = () => todayYmdMalaysia(new Date());

export function openPackDb() {
  const db = openWorkOrderDb();
  db.raw.exec(EXTRA);
  completeSchema(db.raw);
  runtimeTables(db.raw);
  db.raw.exec("ALTER TABLE workers ADD COLUMN is_helper INTEGER; ALTER TABLE workers ADD COLUMN hrms_employee_no TEXT");
  db.raw.exec("UPDATE workers SET ot_multiplier = 1.5, join_date = '2020-01-01', categories = '[\"SOFA\"]'");
  if (!LIVE.worker_team_snapshot) db.raw.exec("CREATE TABLE worker_team_snapshot AS SELECT * FROM worker_history_snapshot; CREATE UNIQUE INDEX ux_team ON worker_team_snapshot (org_id, cache_key)");
  // SQLite's default text order is Postgres's "C" order.
  const prepare = db.prepare;
  db.prepare = (sql) => prepare(
    // Which date column a table has (snapshot-freshness.ts), asked of SQLite.
    sql.includes('table_name AS "tableName"') ? sql.replace(/^[\s\S]*?table_name IN/, `SELECT m.name AS "tableName", p.name AS "columnName" FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.name IN`)
      .replace(/AND column_name IN[\s\S]*$/, "AND p.name IN ('updated_at', 'created_at')")
    : sql.replaceAll(' COLLATE "C"', "").replace(/(datetime\(|strftime\('[^']*',)\s*'now'\s*\)/gi, "NOW()").replaceAll("::text", "").replaceAll("::bigint", "").replace(/^(\s*UPDATE \w+) a\b/, "$1 AS a").replace(/\s+FOR UPDATE\b/g, ""),
  );
  return db;
}

/** `wait` false: do not wait for the work an answer leaves behind it (waitUntil). */
/** `workerOnly`: a call with a worker token and no office sign-in, as from their phone. */
export function packApp(db, { wait = true, workerOnly = false } = {}) {
  const app = new Hono();
  app.onError((e, c) => c.json({ success: false, error: String(e?.stack ?? e) }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", db);
    if (!c.req.path.startsWith("/api/worker/") && !(workerOnly && c.req.header("x-worker-token"))) {
      c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
    }
    await next();
  });
  app.route("/api/worker/work-order", workOrdersWorker);
  app.route("/api/worker", worker);
  app.route("/api/work-orders", workOrdersAdmin);
  app.route("/api/production-orders", productionOrders);
  app.route("/api/attendance", attendance);
  app.route("/api/working-hour-entries", workingHours);
  app.route("/api/qc-pending", qcPending);
  app.route("/api/order-pieces", orderPieces);
  app.route("/adj", adjustments);
  app.route("/api/workers", workers);
  app.route("/api/departments", departments);
  app.route("/api/pay-rules", payRules);
  app.route("/api/payslips", payslips);
  app.route("/api/payroll-hour-deductions", docks);
  app.route("/api/employee-advances", advances);
  return async (method, path, body, headers = {}) => {
    const later = [];
    const res = await app.request(
      path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) },
      {}, { waitUntil(p) { later.push(p); }, passThroughOnException() {} },
    );
    const answer = await res.json();
    if (wait) await Promise.allSettled(later);
    else later.forEach((p) => p?.catch?.(() => {}));
    return { status: res.status, body: answer };
  };
}

/** Put a worker on shift in a department from 08:00. */
export function onShift(db, worker, dept) {
  db.raw.prepare("INSERT INTO attendance_records (id, employee_id, department_code, date, clock_in, clock_out, status, working_minutes) VALUES (?, ?, ?, ?, '08:00', '', 'PRESENT', 0)")
    .run(`att-${worker}`, worker, dept, today());
  db.raw.prepare("INSERT INTO dept_scan_events (workerid, date, departmentcode, atmin, createdat) VALUES (?, ?, ?, 480, ?)").run(worker, today(), dept, new Date().toISOString());
}

export const packVer = (db, worker) => one(db, "SELECT ver FROM worker_pack_version WHERE org_id = 'hookka' AND worker_id = ?", worker)?.ver ?? 0;
