// "Show older" on the production sheet: finished orders 500 at a time under the
// open ones. It replaces "Load all history", which sent every order ever made in
// one reply. Invented data only.
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";
import { translateSql } from "../src/api/lib/supabase-compat.ts";

const { default: productionOrders } = await import("../src/api/routes/production-orders.ts");
const { customerScopeMiddleware } = await import("../src/api/lib/customer-scope.ts");
const { FINISHED_ON } = await import("../src/api/routes/production-orders/po-history.ts");
const test = (name, fn) => nodeTest(name, needsSqlite, fn);

const DDL = `
  CREATE TABLE production_orders (id TEXT PRIMARY KEY, orgId TEXT, poNo TEXT, companySOId TEXT, salesOrderId TEXT, companyCOId TEXT,
    consignmentOrderId TEXT, customerName TEXT, itemCategory TEXT, productCode TEXT, fabricCode TEXT, gapInches REAL, divanHeightInches REAL, legHeightInches REAL, sizeCode TEXT, sizeLabel TEXT, quantity INTEGER,
    status TEXT, completedDate TEXT, targetEndDate TEXT, created_at TEXT, updated_at TEXT, specialOrder TEXT, lineNo INTEGER);
  CREATE TABLE job_cards (id TEXT PRIMARY KEY, orgId TEXT, productionOrderId TEXT, departmentCode TEXT, wipKey TEXT, wipType TEXT,
    sequence INTEGER, status TEXT, dueDate TEXT, completedDate TEXT, wipQty INTEGER, productionTimeMinutes INTEGER, estMinutes INTEGER);
  CREATE TABLE piece_pics (id TEXT PRIMARY KEY, orgId TEXT, jobCardId TEXT, pic1Id TEXT);
  CREATE TABLE bom_templates (id TEXT, productCode TEXT, baseModel TEXT, versionStatus TEXT, wipComponents TEXT);
  CREATE TABLE sales_orders (id TEXT PRIMARY KEY, customer_id TEXT);
  CREATE TABLE consignment_orders (id TEXT PRIMARY KEY, customer_id TEXT);`;
// The other tables of the list (lead times, piece counts, delivery dates…) are empty.
const KNOWN = /^\s*SELECT (?!DISTINCT ON)[^;]*? FROM (production_orders|job_cards) /;

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const FINISHED = 2300;

function world() {
  const lite = sqliteD1(DDL);
  const orders = [], cards = [];
  const add = (o) => {
    orders.push({ orgId: "hookka", poNo: o.id, quantity: 1, itemCategory: "BEDFRAME", productCode: "BED-1", customerName: "Mine", companySOId: `SO-${o.id}`, targetEndDate: "2026-06-30", created_at: "2026-01-02T03:04:05.000Z", updated_at: "2026-05-05T03:04:05.000Z", completedDate: null, ...o });
    cards.push(...(o.id.endsWith("7") ? ["FOAM"] : ["FAB_CUT", "FOAM"]).map((departmentCode, sequence) => ({
      id: `${o.id}-${departmentCode}`, orgId: "hookka", productionOrderId: o.id, departmentCode, wipKey: "K", sequence, status: "COMPLETED", dueDate: "2026-06-01", completedDate: "2026-06-01", wipQty: 1 })));
  };
  for (let i = 0; i < 40; i++) add({ id: `open-${i}`, status: "IN_PROGRESS" });
  for (let i = 0; i < 30; i++) add({ id: `lately-${i}`, status: "COMPLETED", completedDate: daysAgo(i) });
  for (let i = 0; i < FINISHED; i++) {
    const id = `old-${String((i * 1009) % FINISHED).padStart(4, "0")}`; // the ids do not follow the dates
    const on = daysAgo(40 + Math.floor(i / 9)); // nine a day
    if (i % 10 === 3) add({ id, status: "CANCELLED", updated_at: `${on}T0${i % 9}:00:00.000Z` });
    else if (i % 10 === 5) add({ id, status: "COMPLETED", completedDate: "", updated_at: null, created_at: `${on} 01:02:03` });
    else if (i % 50 === 8) add({ id, status: "TRANSFERRED", completedDate: null, updated_at: null, created_at: null });
    else add({ id, status: i % 4 ? "COMPLETED" : "TRANSFERRED", completedDate: on, itemCategory: i % 3 ? "BEDFRAME" : "SOFA", ...(i % 5 ? {} : { customerName: "Theirs", salesOrderId: "so-theirs" }) });
  }
  add({ id: "elsewhere", orgId: "other", status: "COMPLETED", completedDate: daysAgo(90) });
  lite.insert("sales_orders", { id: "so-theirs", customer_id: "c-theirs" });
  for (const o of orders) lite.insert("production_orders", o);
  for (const j of cards) lite.insert("job_cards", j);

  const empty = (rows = []) => ({ bind: () => empty(rows), all: async () => ({ results: rows }), first: async () => null, run: async () => ({ meta: { changes: 0 } }) });
  const DB = {
    ...lite.DB,
    // The marks of the stored list are Postgres' own row stamps: without them it is read whole.
    prepare: (sql) => /xmin/.test(sql) ? { bind: () => ({ all: async () => { throw new Error("no row stamps here"); } }) } : /FROM customers WHERE salesperson/.test(sql) ? empty([{ id: "c-theirs", name: "Theirs" }]) : KNOWN.test(sql.replace(/\s+/g, " ")) ? asPostgres(lite.DB.prepare(sql)) : empty(),
    batch: async (list) => { const out = []; for (const s of list) out.push(await s.all()); return out; },
  };
  // db-pg.ts turns the name of a computed column into camelCase.
  const name = (k) => (/^(created|updated)_at$/.test(k) ? k : k.replace(/_([a-z])/g, (_m, c) => c.toUpperCase()));
  const asPostgres = (stmt) => ({
    bind: (...a) => asPostgres(stmt.bind(...a)),
    all: async () => ({ results: (await stmt.all()).results.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [name(k), v]))) }),
    first: () => stmt.first(),
    run: () => stmt.run(),
  });
  const kv = [];
  const cache = new Proxy({}, { get: (_t, k) => async (key) => { if (!key.startsWith("rbac:")) kv.push([String(k), key]); return null; } });
  const get = async (query, { role = "OFFICE" } = {}) => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("DB", DB); c.set("orgId", "hookka"); c.set("userRole", role); c.set("userId", "u1"); await next(); });
    app.use("*", customerScopeMiddleware);
    app.route("/api/production-orders", productionOrders);
    const res = await app.request(`/api/production-orders?${query}`, {}, { SESSION_CACHE: cache }, { waitUntil: () => {}, passThroughOnException: () => {} });
    const text = await res.text();
    return { status: res.status, text, ...JSON.parse(text) };
  };
  /** Every click until the button goes away. */
  const clicks = async (query, between = () => {}, opts) => {
    const pages = [];
    for (let next = null; pages.length < 20;) {
      const page = await get(`${query}&history=1&limit=500${next ? `&before=${encodeURIComponent(next)}` : ""}`, opts);
      assert.equal(page.status, 200, page.text.slice(0, 200));
      pages.push(page);
      next = page.nextCursor;
      if (!next) return pages;
      await between(pages.length);
    }
    throw new Error("the pages never end");
  };
  return { ...lite, get, clicks, kv };
}
const ids = (pages) => pages.flatMap((p) => p.data.map((o) => o.id));
const NOT_OPEN = `orgId = 'hookka' AND status IN ('COMPLETED','TRANSFERRED','CANCELLED') AND (completedDate IS NULL OR completedDate < '${daysAgo(35)}')`;
const direct = (db, and = "") =>
  db.all(`SELECT id FROM production_orders WHERE ${NOT_OPEN}${and}
    ORDER BY COALESCE(NULLIF(completedDate, ''), SUBSTR(updated_at, 1, 10), SUBSTR(created_at, 1, 10), '0000-00-00') DESC, id DESC`).map((r) => r.id);

for (const [name, query, and] of [
  ["the Overview", "fields=minimal&cards=overview", ""],
  ["one department", "fields=minimal&dept=FAB_CUT", " AND id NOT LIKE '%7'"],
  ["one category", "fields=minimal&cat=SOFA", " AND itemCategory = 'SOFA'"],
]) {
  test(`${name}: every finished order once, newest first, 500 a click`, async () => {
    const db = world();
    const pages = await db.clicks(query);
    const want = direct(db, and);
    assert.deepEqual(ids(pages), want);
    assert.equal(pages.length, Math.ceil(want.length / 500));
    assert.ok(pages.slice(0, -1).every((p) => p.data.length === 500));
    assert.ok(pages.flatMap((p) => p.data).every((o) => o.jobCards.length > 0), "every order brings its cards");
    assert.deepEqual(db.kv, [], "a page of rows narrowed to one user must not reach a shared cache");
  });
}

test("the open list and the older pages together hold every order, none twice", async () => {
  const db = world();
  const open = (await db.get("fields=minimal&excludeCompleted=true")).data.map((o) => o.id);
  const older = ids(await db.clicks("fields=minimal"));
  assert.equal(older.length, FINISHED);
  const all = [...open, ...older];
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(all.sort(), db.all("SELECT id FROM production_orders WHERE orgId = 'hookka' ORDER BY id").map((r) => r.id));
});

test("a row is the same as in the list the sheet had before", async () => {
  const db = world();
  for (const query of ["fields=minimal&cards=overview", "fields=minimal&dept=FOAM"]) {
    const before = new Map((await db.get(query)).data.map((o) => [o.id, o]));
    for (const o of (await db.get(`${query}&history=1`)).data) assert.deepEqual(o, before.get(o.id));
  }
});

test("an order finished, cancelled or changed between two clicks is not lost", async () => {
  const db = world();
  const undated = db.all(`SELECT id FROM production_orders WHERE status = 'CANCELLED' ORDER BY updated_at LIMIT 1`)[0].id; // on the last page
  const now = () => new Date().toISOString();
  const pages = await db.clicks("fields=minimal", (n) => {
    if (n !== 1) return;
    db.sqlite.prepare("UPDATE production_orders SET status = 'COMPLETED', completedDate = ?, updated_at = ? WHERE id = 'open-1'").run(daysAgo(0), now());
    db.sqlite.prepare("UPDATE production_orders SET status = 'CANCELLED', updated_at = ? WHERE id = 'open-2'").run(now());
    db.sqlite.prepare("UPDATE production_orders SET status = 'COMPLETED', completedDate = ?, updated_at = ? WHERE id = 'open-3'").run(daysAgo(41), now());
    db.sqlite.prepare("UPDATE production_orders SET updated_at = ? WHERE id = ?").run(now(), undated);
  });
  const older = new Set(ids(pages));
  const open = new Set((await db.get("fields=minimal&excludeCompleted=true")).data.map((o) => o.id));
  assert.ok(open.has("open-1"), "finished today: still in the open list");
  for (const id of ["open-2", "open-3", undated]) assert.ok(older.has(id), id);
  for (const id of direct(db)) assert.ok(older.has(id), id);
});

test("a salesperson gets their own customers' orders only, page after page", async () => {
  const db = world();
  const pages = await db.clicks("fields=minimal", undefined, { role: "SALES" });
  assert.ok(pages.flatMap((p) => p.data).every((o) => o.customerName === "Mine"));
  assert.deepEqual(ids(pages), direct(db, " AND customerName <> 'Theirs'"));
  assert.ok(pages.slice(0, -1).every((p) => p.data.length === 500), "narrowed before the page is cut, not after");
});

test("a page cannot be made bigger than 500, and a broken cursor is refused", async () => {
  const db = world();
  assert.equal((await db.get("fields=minimal&history=1&limit=99999")).data.length, 500);
  for (const before of ["nonsense", "abc.123", "MjAyNi0wMS0wMQBv."]) assert.equal((await db.get(`fields=minimal&history=1&before=${before}`)).status, 400, before);
});

nodeTest("the sort expression reaches Postgres with the real column names", () => {
  assert.equal(
    translateSql(`SELECT ${FINISHED_ON}`),
    "SELECT COALESCE(NULLIF(SUBSTR(CAST(completed_date AS TEXT), 1, 10), ''), NULLIF(SUBSTR(CAST(updated_at AS TEXT), 1, 10), ''), NULLIF(SUBSTR(CAST(created_at AS TEXT), 1, 10), ''), '0000-00-00')",
  );
});
