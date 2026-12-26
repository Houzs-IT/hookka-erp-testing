// Identity numbers, pay and bank details of a worker: who is sent them. The real
// handlers over SQLite. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: workers } = await imp("src/api/routes/workers.ts");
const { default: auditEvents } = await imp("src/api/routes/audit-events.ts");

const DDL = `
CREATE TABLE workers (id TEXT PRIMARY KEY, empNo TEXT, name TEXT, departmentCode TEXT, departmentId TEXT, departmentCodes TEXT, categories TEXT, position TEXT, phone TEXT, status TEXT, basicSalarySen INTEGER, icNumber TEXT, passportNumber TEXT, bankName TEXT, bankAccount TEXT, resignedAt TEXT, paymentMethod TEXT, orgId TEXT);
CREATE TABLE worker_salary_history (id TEXT, workerId TEXT, basicSalarySen INTEGER, effectiveFrom TEXT, note TEXT, createdAt TEXT);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
CREATE TABLE roles (id TEXT, name TEXT);
CREATE TABLE permissions (id TEXT, resource TEXT, action TEXT);
CREATE TABLE role_permissions (roleId TEXT, permissionId TEXT);
`;
const SECRET = ["ZZ-IC-1", "ZZ-PP-1", "ZZ-ACC-1", "123400"];
const db = () => {
  const d = sqliteD1(DDL, {
    workers: [{ id: "w1", empNo: "E1", name: "ZZ One", status: "ACTIVE", basicSalarySen: 123400, icNumber: "ZZ-IC-1", passportNumber: "ZZ-PP-1", bankName: "ZZ", bankAccount: "ZZ-ACC-1" }],
    worker_salary_history: [{ id: "h1", workerId: "w1", basicSalarySen: 123400, effectiveFrom: "2026-01-01" }],
    audit_events: [{ id: "a1", orgId: "hookka", resource: "workers", resourceId: "w1", action: "update", beforeJson: '{"icNumber":"ZZ-IC-1"}', afterJson: '{"basicSalarySen":123400,"name":"ZZ One"}', ts: "2026-01-01" }],
  });
  // VIEWER reads the employee list and nothing about pay.
  d.insert("roles", { id: "r", name: "ZZ_VIEWER" });
  d.insert("permissions", { id: "p", resource: "workers", action: "read" });
  d.insert("role_permissions", { roleId: "r", permissionId: "p" });
  return d;
};
async function get(route, role, path) {
  const d = db();
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", role);
    c.set("userId", "u");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", route);
  const res = await app.request(path, {}, {}, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(res.status, 200, path);
  return res.text();
}

const PATHS = [[workers, "/"], [workers, "/w1"], [workers, "/w1/salary-history"], [workers, "/salary/effective?period=2026-01"], [auditEvents, "/?resource=workers&resourceId=w1"]];

test("without a payroll or employee-record right the values are left out and the answer says so", needsSqlite, async () => {
  for (const [route, path] of PATHS) {
    const body = await get(route, "ZZ_VIEWER", path);
    for (const v of SECRET) assert.ok(!body.includes(v), `${path} carries ${v}`);
    assert.match(body, /payHidden|"data":\[\{"id":"a1"/, path);
  }
});

test("HR and the office still get them", needsSqlite, async () => {
  for (const role of ["HR", "OFFICE", "SUPER_ADMIN"]) {
    const list = await get(workers, role, "/");
    for (const v of SECRET) assert.ok(list.includes(v), `${role} ${v}`);
    assert.ok(!list.includes("payHidden"), role);
  }
});
