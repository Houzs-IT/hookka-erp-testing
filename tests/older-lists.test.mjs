// ---------------------------------------------------------------------------
// The capped lists (service cases, service orders, delivery returns, stock
// adjustment history) can reach every record: `q` searches all of them on the
// server, `before` reads the next older 500, /counts gives the chips' figures,
// and child rows are read for the records on the page only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import serviceCases from "../src/api/routes/service-cases.ts";
import serviceOrders from "../src/api/routes/service-orders.ts";
import deliveryReturns from "../src/api/routes/delivery-returns.ts";
import stockAdjustments, { malaysiaMidnight } from "../src/api/routes/stock-adjustments.ts";
import { unionById, withParam } from "../src/lib/older-rows.ts";
import { openDb, needsSqlite } from "./_older-lists-db.mjs";

const app = (db, route, { role = "SUPER_ADMIN", userId = "u-test" } = {}) => {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("userRole", role);
    c.set("userId", userId);
    c.set("orgId", "hookka");
    await next();
  });
  a.route("/", route);
  return a;
};
const read = async (a, path) => {
  const res = await a.request(path, {}, {});
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return { ...body, cut: res.headers.get("X-List-Truncated") };
};

// Minute `n` of one invented day: a larger n is newer.
const at = (n) => new Date(Date.UTC(2025, 0, 1, 0, n)).toISOString();
const pad = (n) => String(n).padStart(4, "0");

function seedCases(db, count) {
  for (let n = 1; n <= count; n++) {
    db.insert("service_cases", {
      id: `case-${pad(n)}`, case_no: `SC-T-${pad(n)}`, source_type: "EXTERNAL", customer_id: n % 2 ? "cust-a" : "cust-b",
      customer_name: n % 2 ? "Alpha Test Trading" : "Beta Test Home", status: n % 5 === 0 ? "CLOSED" : "OPEN",
      created_at: at(n), closed_at: n % 5 === 0 ? at(n + 1) : null,
    });
  }
}

test("600 cases: the first page is unchanged, the oldest is found and reached", needsSqlite, async () => {
  const db = openDb();
  seedCases(db, 600);
  const a = app(db, serviceCases);
  const first = await read(a, "/");
  assert.equal(first.data.length, 500);
  assert.equal(first.total, 500);
  assert.equal(first.cut, "500", "tabs on the last release still get the warning");
  assert.equal(first.data[0].caseNo, "SC-T-0600");
  assert.ok(first.nextCursor);

  const older = await read(a, `/?before=${first.nextCursor}`);
  assert.equal(older.data.length, 100);
  assert.equal(older.data.at(-1).caseNo, "SC-T-0001");
  assert.equal(older.nextCursor, null);
  assert.equal(older.cut, null);
  assert.equal(new Set([...first.data, ...older.data].map((r) => r.id)).size, 600);

  const found = await read(a, "/?q=sc-t-0001");
  assert.deepEqual(found.data.map((r) => r.caseNo), ["SC-T-0001"]);
  assert.equal(found.cut, null);

  // Under two characters is no search at all.
  assert.equal((await read(a, "/?q=s")).data.length, 500);
  // A search wider than a page pages too.
  const alpha = await read(a, "/?q=ALPHA+trading");
  assert.equal(alpha.data.length, 300);

  const counts = await read(a, "/counts");
  assert.deepEqual(counts.data, { all: 600, byStatus: { CLOSED: 120, OPEN: 480 } });

  assert.equal((await a.request("/?before=junk", {}, {})).status, 400);
});

test("a case is found by source number, external reference and customer PO; % is not a wildcard", needsSqlite, async () => {
  const db = openDb();
  db.insert("sales_orders", { id: "so-1", company_so_id: "SO-T-1", customer_po_id: "PO-KILO-9" });
  db.insert("consignment_orders", { id: "co-1", customer_co_id: "CPO-LIMA-7" });
  db.insert("service_cases", { id: "c1", case_no: "SC-T-1", source_type: "SO", source_id: "so-1", source_no: "SO-T-1", customer_name: "A", created_at: at(1) });
  db.insert("service_cases", { id: "c2", case_no: "SC-T-2", source_type: "CO", source_id: "co-1", source_no: "CO-T-2", customer_name: "B", created_at: at(2) });
  db.insert("service_cases", { id: "c3", case_no: "SC-T-3", source_type: "EXTERNAL", external_ref: "ref 50% off", customer_name: "C", created_at: at(3) });
  const a = app(db, serviceCases);
  const ids = async (q) => (await read(a, `/?q=${encodeURIComponent(q)}`)).data.map((r) => r.id);
  assert.deepEqual(await ids("kilo"), ["c1"]);
  assert.deepEqual(await ids("lima"), ["c2"]);
  assert.deepEqual(await ids("co-t-2"), ["c2"]);
  assert.deepEqual(await ids("50%"), ["c3"]);
  assert.deepEqual(await ids("%%"), []);
  assert.deepEqual(await ids("__"), []);
});

test("no link between a case and its orders is lost, and only the page's are read", needsSqlite, async () => {
  const db = openDb();
  seedCases(db, 600);
  const order = (id, caseId, n) => db.insert("service_orders", { id, service_order_no: id.toUpperCase(), case_id: caseId, status: "OPEN", created_at: at(n) });
  const sv = (id, caseId, n) => db.insert("sales_orders", { id, company_so_id: id.toUpperCase(), status: "CONFIRMED", caseid: caseId, created_at: at(n) });
  // Both kinds on one case, two of a kind on another, one on an old case.
  order("svc-a", "case-0600", 3);
  sv("sv-a", "case-0600", 2);
  order("svc-b", "case-0599", 1);
  order("svc-c", "case-0599", 4);
  sv("sv-old", "case-0001", 5);
  sv("sv-none", null, 6);
  const a = app(db, serviceCases);
  const first = await read(a, "/");
  const links = (rows, id) => rows.find((r) => r.id === id).orders.map((o) => [o.id, o.isSv]);
  assert.deepEqual(links(first.data, "case-0600"), [["sv-a", true], ["svc-a", false]]);
  assert.deepEqual(links(first.data, "case-0599"), [["svc-b", false], ["svc-c", false]]);
  assert.deepEqual(links(first.data, "case-0598"), []);
  const older = await read(a, `/?before=${first.nextCursor}`);
  assert.deepEqual(links(older.data, "case-0001"), [["sv-old", true]]);

  for (const q of db.log.filter((l) => /FROM (service_orders|sales_orders)/.test(l.sql))) {
    assert.match(q.sql, /IN \(\?/, "never the whole table");
    assert.ok(q.binds <= 500);
  }
});

test("a salesperson's scope holds for search, older pages and counts", needsSqlite, async () => {
  const db = openDb();
  seedCases(db, 600);
  db.insert("customers", { id: "cust-b", name: "Beta Test Home", salesperson_user_id: "someone-else" });
  const scoped = app(db, serviceCases, { role: "SALES" });
  assert.equal((await read(scoped, "/counts")).data.all, 300);
  assert.equal((await read(scoped, "/?q=beta")).data.length, 0);
  assert.deepEqual((await read(scoped, "/?q=sc-t-0002")).data, []);
  const first = await read(scoped, "/?q=alpha");
  assert.equal(first.data.length, 300);
  assert.ok((await read(scoped, "/")).data.every((r) => r.customerId === "cust-a"));
  assert.equal((await read(app(db, serviceCases), "/counts")).data.all, 600);
});

test("counts follow the KPI month as the page's own rule does", needsSqlite, async () => {
  const db = openDb();
  const c = (id, created, closed, status) => db.insert("service_cases", { id, case_no: id, customer_name: "A", status, created_at: created, closed_at: closed });
  c("closed-in", "2025-01-10T00:00:00Z", "2025-02-03T00:00:00Z", "CLOSED");
  c("closed-before", "2025-01-10T00:00:00Z", "2025-01-20T00:00:00Z", "CLOSED");
  c("still-open", "2025-01-10T00:00:00Z", null, "OPEN");
  c("raised-after", "2025-03-01T00:00:00Z", null, "OPEN");
  const counts = await read(app(db, serviceCases), "/counts?period=2025-02");
  assert.deepEqual(counts.data, { all: 2, byStatus: { CLOSED: 1, OPEN: 1 } });
});

test("service orders: search, older page, counts, and lines of the page only", needsSqlite, async () => {
  const db = openDb();
  for (let n = 1; n <= 501; n++) {
    db.insert("service_orders", { id: `svc-${pad(n)}`, service_order_no: `SVC-T-${pad(n)}`, case_id: "c", source_no: `SO-T-${pad(n)}`, customer_name: "Alpha Test Trading", status: "OPEN", created_at: at(n) });
  }
  db.insert("service_order_lines", { id: "l1", service_order_id: "svc-0001", product_code: "T-1", qty: 2 });
  db.insert("service_order_returns", { id: "r1", service_order_id: "svc-0001", condition: "REPAIRABLE", received_at: at(1) });
  const a = app(db, serviceOrders);
  const first = await read(a, "/");
  assert.equal(first.data.length, 500);
  const older = await read(a, `/?before=${first.nextCursor}`);
  assert.equal(older.data[0].lines.length, 1);
  assert.equal(older.data[0].returns.length, 1);
  assert.deepEqual((await read(a, "/?q=so-t-0001")).data.map((r) => r.id), ["svc-0001"]);
  assert.deepEqual((await read(a, "/counts")).data, { all: 501, byStatus: { OPEN: 501 } });
});

test("delivery returns: search by DO, older page, a row with no created_at, card counts", needsSqlite, async () => {
  const db = openDb();
  for (let n = 1; n <= 501; n++) {
    db.insert("delivery_returns", { id: `dr-${pad(n)}`, return_no: `DR-T-${pad(n)}`, do_no: `DO-T-${pad(n)}`, customer_name: "A", status: n === 2 ? "CLOSED" : "OPEN", created_at: n === 1 ? null : at(n) });
  }
  db.insert("delivery_returns", { id: "dr-note", return_no: "DR-N", customer_name: "A", status: "CN_ISSUED", created_at: at(900) });
  const a = app(db, deliveryReturns);
  const first = await read(a, "/");
  assert.equal(first.data.length, 500);
  const older = await read(a, `/?before=${first.nextCursor}`);
  assert.deepEqual(older.data.map((r) => r.id), ["dr-0002", "dr-0001"]);
  assert.deepEqual((await read(a, "/?q=do-t-0001")).data.map((r) => r.id), ["dr-0001"]);
  assert.deepEqual((await read(a, "/counts")).data, { open: 501, inService: 0, closed: 1 });
});

test("adjustment dates are whole Malaysia days", needsSqlite, async () => {
  assert.equal(malaysiaMidnight("2025-03-10"), "2025-03-09T16:00:00.000Z");
  assert.equal(malaysiaMidnight("2025-03-10", 1), "2025-03-10T16:00:00.000Z");
  assert.equal(malaysiaMidnight("2025-03-10T00:00:00Z"), null);
  const db = openDb();
  const adj = (id, when) => db.insert("stock_adjustments", { id, type: "RM", item_id: "i", item_code: "T", item_name: "T", qty_delta: 1, direction: "IN", reason: "FOUND", unit_cost_sen: 0, total_cost_sen: 0, adjusted_at: when });
  adj("before", "2025-03-09T15:59:59.000Z");
  adj("first-minute", "2025-03-09T16:00:00.000Z");
  adj("last-minute", "2025-03-10T15:59:00.000Z");
  adj("next-day", "2025-03-10T16:00:00.000Z");
  const res = await read(app(db, stockAdjustments), "/?from=2025-03-10&to=2025-03-10");
  assert.deepEqual(res.data.map((r) => r.id), ["last-minute", "first-minute"]);
});

test("adjustment history pages past 500", needsSqlite, async () => {
  const db = openDb();
  for (let n = 1; n <= 501; n++) {
    db.insert("stock_adjustments", { id: `adj-${pad(n)}`, type: "RM", item_id: "i", item_code: "T", item_name: "T", qty_delta: 1, direction: "IN", reason: "FOUND", unit_cost_sen: 0, total_cost_sen: 0, adjusted_at: at(n) });
  }
  const a = app(db, stockAdjustments);
  const first = await read(a, "/");
  assert.equal(first.cut, "500");
  const older = await read(a, `/?before=${first.nextCursor}`);
  assert.deepEqual(older.data.map((r) => r.id), ["adj-0001"]);
  assert.equal(older.nextCursor, null);
});

test("the older rows go under the loaded ones, each once", () => {
  assert.equal(withParam("/api/x", "q", "a b"), "/api/x?q=a%20b");
  assert.equal(withParam("/api/x?status=OPEN", "before", "c"), "/api/x?status=OPEN&before=c");
  const loaded = [{ id: "3" }];
  assert.equal(unionById(loaded, []), loaded, "nothing found: the same list, not a copy");
  assert.deepEqual(unionById(loaded, [{ id: "3" }, { id: "1" }]).map((r) => r.id), ["3", "1"]);
});
