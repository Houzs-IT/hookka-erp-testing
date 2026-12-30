// A change history follows the same field rules as the record: the real routes,
// invented roles, records and figures. The entry itself, its date and its person
// always stay.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";
import auditEvents from "../src/api/routes/audit-events.ts";
import { historyForReader } from "../src/api/lib/history-fields.ts";

const DDL = `
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
CREATE TABLE roles (id TEXT, name TEXT);
CREATE TABLE permissions (id TEXT, resource TEXT, action TEXT);
CREATE TABLE role_permissions (roleId TEXT, permissionId TEXT);
`;
// Every hidden figure is 77xxx, everything a reader keeps is not.
const ENTRIES = {
  product: ["products", "update", { name: "Bed A", costPriceSen: 77001, basePriceSen: 77002, seatHeightPrices: [{ height: "28", priceSen: 77003 }] }, { name: "Bed B", costPriceSen: 77004, base_price_sen: 77005, nested: { price1Sen: 77006 } }],
  standard: ["products", "set-standard-cost", null, { id: "sc1", labourSen: 77011, materialSen: 77012, totalSen: 77013, tier: "T1" }],
  customerProduct: ["customer-products", "update", { "Price from 2026-01-01.basePriceSen": 77021, notes: "old" }, { "Price from 2026-01-01.basePriceSen": 77022, notes: "new" }],
  productionOrder: ["production-orders", "update", { status: "PENDING", unitPriceSen: 77031 }, { status: "ACTIVE", unitPriceSen: 77032, costCategory: "REPAIR" }],
  worker: ["workers", "update", { name: "Test One", "Salary from 2026-01-01.basicSalarySen": 77041 }, { name: "Test Two", basic_salary_sen: 77042 }],
  stockTake: ["stock-take", "update", { FABRIC: "770.51" }, { FABRIC: "770.52" }],
};
/** What a role holds besides the read right of the records above. */
const ROLES = {
  ZZ_PLAIN: [],
  ZZ_COST: ["product-costing"],
  ZZ_LEDGER: ["cost-ledger"],
  ZZ_PRICE: ["product-pricing"],
  ZZ_SELLS: ["sales-orders"],
  ZZ_PAY: ["payroll"],
  ZZ_BOOKS: ["accounting"],
};
const RECORDS = ["products", "customer-products", "production-orders", "workers", "inventory"];

function database() {
  const d = sqliteD1(DDL, {
    audit_events: Object.entries(ENTRIES).map(([id, [resource, action, before, after]], i) => ({
      id, orgId: "hookka", actorUserId: "u9", actorUserName: "Test Person", resource, resourceId: "x1", action,
      beforeJson: before && JSON.stringify(before), afterJson: JSON.stringify(after), source: "ui", ts: `2026-02-0${i + 1}T04:00:00.000Z`,
    })),
  });
  const known = new Map();
  for (const [role, extra] of Object.entries(ROLES)) {
    d.insert("roles", { id: role, name: role });
    for (const resource of [...RECORDS, ...extra]) {
      if (!known.has(resource)) {
        known.set(resource, `p-${resource}`);
        d.insert("permissions", { id: `p-${resource}`, resource, action: "read" });
      }
      d.insert("role_permissions", { roleId: role, permissionId: known.get(resource) });
    }
  }
  // SQLite has no casts; on real Postgres (npm run test:pg) the statement runs as written.
  const DB = process.env.PG_TEST_URL ? d.DB : new Proxy(d.DB, {
    get: (t, k) => (k === "prepare" ? (sql) => t.prepare(sql.replaceAll("::timestamptz", "")) : Reflect.get(t, k)),
  });
  return DB;
}
async function ask(role, path) {
  const DB = database();
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    c.set("userRole", role);
    c.set("userId", "u1");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", auditEvents);
  const res = await app.request(path, {}, {}, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(res.status, 200, `${role} ${path}`);
  return (await res.json()).data;
}
const FEED = "/feed?mode=feed&from=2026-02-01&to=2026-02-28";
const history = async (role) => {
  const one = [];
  for (const resource of new Set(Object.values(ENTRIES).map((e) => e[0]))) {
    if (resource !== "stock-take") one.push(...(await ask(role, `/?resource=${resource}&resourceId=x1`)));
  }
  return { "one record": one, "the feed": await ask(role, FEED) };
};
const figures = (row) => (JSON.stringify([row.before, row.after]).match(/770\d\d|770\.\d\d/g) ?? []).length;
const all = Object.fromEntries(Object.entries(ENTRIES).map(([id, [, , b, a]]) => [id, figures({ before: b, after: a })]));

/** The entries a role is shown with every figure, and what is left of the others. */
async function check(role, whole, left = {}) {
  for (const [where, rows] of Object.entries(await history(role))) {
    assert.equal(rows.length, where === "the feed" ? 6 : 5, `${role}, ${where}: no entry is lost`);
    for (const row of rows) {
      const at = `${role}, ${where}, ${row.id}`;
      assert.equal(row.actorUserName, "Test Person", at);
      assert.match(row.ts, /^2026-02-0/, at);
      assert.equal(figures(row), whole.includes(row.id) ? all[row.id] : (left[row.id] ?? 0), at);
    }
  }
}

test("each figure is shown with the right the record asks for, and only then", needsSqlite, async () => {
  await check("ZZ_PLAIN", []);
  await check("ZZ_COST", ["standard"], { product: 2 });
  await check("ZZ_LEDGER", ["standard"], { product: 2 });
  await check("ZZ_PRICE", ["customerProduct", "productionOrder"], { product: 4 });
  await check("ZZ_SELLS", ["productionOrder"]);
  await check("ZZ_PAY", ["worker"]);
  await check("ZZ_BOOKS", ["stockTake"]);
});

test("a reader with every right gets the entries as they are stored", needsSqlite, async () => {
  for (const role of ["SUPER_ADMIN", "ADMIN"]) {
    for (const rows of Object.values(await history(role))) {
      for (const row of rows) assert.deepEqual([row.before, row.after], ENTRIES[row.id].slice(2), `${role} ${row.id}`);
    }
  }
});

test("what is no figure stays readable", needsSqlite, async () => {
  const rows = Object.fromEntries((await ask("ZZ_PLAIN", FEED)).map((r) => [r.id, r]));
  assert.deepEqual(rows.product.before, { name: "Bed A" });
  assert.deepEqual(rows.product.after, { name: "Bed B", nested: {} });
  assert.deepEqual(rows.standard.after, { id: "sc1", tier: "T1" });
  assert.deepEqual(rows.customerProduct.after, { notes: "new" });
  assert.deepEqual(rows.productionOrder.after, { status: "ACTIVE", costCategory: "REPAIR" });
  assert.deepEqual(rows.worker.after, { name: "Test Two", payHidden: true });
  assert.equal(rows.stockTake.after, null);
});

test("the feed's document search answers from what the reader is shown", needsSqlite, async () => {
  const found = async (role, text) => (await ask(role, `${FEED}&document=${text}`)).map((r) => r.id);
  assert.deepEqual(await found("ZZ_PLAIN", "770.51"), []);
  assert.deepEqual(await found("ZZ_BOOKS", "770.51"), ["stockTake"]);
  assert.deepEqual(await found("ZZ_PLAIN", "sc1"), ["standard"]);
  assert.equal((await found("ZZ_PLAIN", "x1")).length, 6);
});

test("an entry that could not be read back carries no raw text, and other records are untouched", async () => {
  const c = { get: (k) => (k === "userRole" ? "ZZ_NONE" : undefined), env: {}, var: { DB: { prepare: () => ({ bind() { return this; }, all: async () => ({ results: [] }) }) } }, req: { method: "GET" } };
  const order = { resource: "sales-orders", before: { totalSen: 500 }, after: { totalSen: 600 } };
  const [broken, same] = await historyForReader(c, [{ resource: "products", before: { __unparseable: true, raw: "costPriceSen 77" }, after: null }, order]);
  assert.deepEqual(broken.before, { __unparseable: true });
  assert.equal(same, order);
});

test("every answer of the history route goes through the field rules", () => {
  const src = readFileSync(new URL("../src/api/routes/audit-events.ts", import.meta.url), "utf8");
  assert.equal((src.match(/safeParse\(r\.beforeJson\)/g) ?? []).length, (src.match(/await historyForReader\(c, data\)/g) ?? []).length);
});
