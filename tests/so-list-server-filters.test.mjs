// The Sales list's filters in SQL (GET /api/sales-orders?page=, /stats) must keep
// exactly the orders the page keeps when it filters the full list in the browser.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deadStockApp, deadStockDb } from "./_dead-stock-app.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { getPrimarySoCategory } from "../src/lib/so-category.ts";
import { matchesCompanyFilter } from "../src/lib/company-dimension.ts";
import * as soStatus from "../src/lib/so-status.ts";
import { SO_LIST_COLUMNS } from "../src/api/routes/sales-orders/_helpers.ts";

const STATUSES = ["DRAFT", "CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "SHIPPED", "DELIVERED", "INVOICED", "CLOSED", "ON_HOLD", "CANCELLED"];
const LINES = [["SOFA", "ACCESSORY"], ["BEDFRAME"], ["ACCESSORY"], [], ["BEDFRAME", "ACCESSORY"], [null]];
const COMPANIES = ["HOOKKA", "OHANA", null, "ohana "];
const IMAGE = "c2Nhbm5lZCBwYWdl";

/** 60 invented orders that mix every status with every kind of line, date and company. */
function setup() {
  const db = deadStockDb();
  db.raw.exec(`
    ALTER TABLE sales_orders ADD COLUMN customer_po_image_b64 TEXT;
    ALTER TABLE delivery_orders ADD COLUMN org_id TEXT DEFAULT 'hookka';
    ALTER TABLE delivery_order_items ADD COLUMN quantity INTEGER;
    DELETE FROM sales_order_items; DELETE FROM sales_orders; DELETE FROM production_orders;`);
  const insert = (table, row) => {
    const keys = Object.keys(row);
    db.raw.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(row));
  };
  for (let i = 0; i < 60; i++) {
    const day = String((i % 28) + 1).padStart(2, "0");
    const id = `so-${String(i).padStart(2, "0")}`;
    insert("sales_orders", {
      id, customer_id: `c${i % 3}`, customer_name: `Shop ${i % 3}`, customer_po_id: `PO-${i}`, reference: i % 5 ? null : `ref ${i}`,
      company_so_id: `SO-T-${100 + i}`, company_so_date: i % 11 === 0 ? null : i % 7 === 0 ? `2030-01-${day}T08:00:00Z` : `2030-01-${day}`,
      customer_delivery_date: i % 9 === 0 ? null : i % 13 === 0 ? "" : `2030-02-${day}`,
      status: STATUSES[i % 10], total_sen: 1000 + i, sales_org_code: COMPANIES[i % 4], is_service_order: i % 17 === 5 ? 1 : 0,
      customer_po_image_b64: IMAGE, created_at: `2030-01-${String(Math.floor(i / 3) + 1).padStart(2, "0")}`,
    });
    // Rotate by the tens so every status meets every kind of order.
    LINES[(i + Math.floor(i / 10)) % LINES.length].forEach((cat, n) =>
      insert("sales_order_items", { id: `${id}-${n}`, sales_order_id: id, line_no: n + 1, item_category: cat, product_code: `MODEL-${i % 4}-${n}`, quantity: n + 2 }));
  }
  const prepare = db.prepare;
  db.sent = [];
  db.prepare = (sql) => {
    db.sent.push(sql);
    return prepare(sql.replace(/\bILIKE\b/g, "LIKE")); // sqlite's LIKE already ignores case
  };
  return { db, insert, call: deadStockApp(db) };
}

const day = (v) => (v ? v.split("T")[0] : "");
/** What src/pages/sales/index.tsx keeps (filteredOrdersForKpi, ...ByUserFilters, filteredOrders). */
function pageKeeps(o, f) {
  if (f.customerId && o.customerId !== f.customerId) return false;
  if (!matchesCompanyFilter(o.salesOrgCode, f.company)) return false;
  if (f.from && day(o.companySODate) < f.from) return false;
  if (f.to && day(o.companySODate) > f.to) return false;
  if (f.category && getPrimarySoCategory(o.items) !== f.category) return false;
  if (f.ddFrom || f.ddTo) {
    const dd = day(o.customerDeliveryDate);
    if (!dd || (f.ddFrom && dd < f.ddFrom) || (f.ddTo && dd > f.ddTo)) return false;
  }
  if (f.status === "OUTSTANDING" && !soStatus.OUTSTANDING_STATUSES.has(o.status)) return false;
  if (f.status === "CONFIRMED" && !soStatus.CONFIRMED_STATUSES.has(o.status)) return false;
  if (f.status && !["OUTSTANDING", "CONFIRMED"].includes(f.status) && o.status !== f.status) return false;
  if (f.tab === "DRAFT" && o.status !== "DRAFT") return false;
  if (f.tab === "CONFIRMED" && o.status === "DRAFT") return false;
  return true;
}
const it = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, fn);
const qs = (o) => new URLSearchParams(o).toString();
const FULL = "/so?isServiceOrder=all";
const ids = (r) => r.body.data.map((o) => o.id);

const CASES = [
  { status: "OUTSTANDING" }, { status: "CONFIRMED" }, { status: "DELIVERED" }, { status: "ON_HOLD" }, { status: "CANCELLED", tab: "DRAFT" },
  { tab: "DRAFT" }, { tab: "CONFIRMED" }, { customerId: "c1" }, { company: "HOOKKA" }, { company: "ohana" },
  { from: "2030-01-10" }, { to: "2030-01-10" }, { from: "2030-01-07", to: "2030-01-15" },
  { ddFrom: "2030-02-10" }, { ddTo: "2030-02-10" }, { ddFrom: "2030-02-05", ddTo: "2030-02-20" },
  { category: "SOFA" }, { category: "BEDFRAME" }, { category: "ACCESSORY" },
  { status: "OUTSTANDING", customerId: "c2", category: "BEDFRAME", from: "2030-01-02", ddTo: "2030-02-27", tab: "CONFIRMED" },
];

it("each filter returns the orders the page's own filter keeps, in the same order, with the right total and cards", async () => {
  const { call } = setup();
  const full = (await call("GET", FULL)).body.data;
  assert.equal(full.length, 60);
  for (const f of CASES) {
    const want = full.filter((o) => pageKeeps(o, f));
    const label = JSON.stringify(f);
    const got = await call("GET", `${FULL}&page=1&limit=500&${qs(f)}`);
    assert.deepEqual(got.body.data, want, label);
    assert.equal(got.body.total, want.length, label);
    if (f.tab !== "DRAFT") assert.ok(want.length > 0 && want.length < 60, `the seed must exercise ${label}`);
    const paged = [];
    for (let p = 1; p <= Math.ceil(want.length / 7); p++) paged.push(...ids(await call("GET", `${FULL}&page=${p}&limit=7&${qs(f)}`)));
    assert.deepEqual(paged, want.map((o) => o.id), `${label} page by page`);

    const stats = (await call("GET", `/so/stats?isServiceOrder=all&${qs(f)}`)).body;
    const byStatus = {};
    for (const o of want) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    assert.deepEqual(stats.byStatus, byStatus, `/stats ${label}`);
    assert.equal(stats.totalRevenueSen, want.reduce((s, o) => s + o.totalSen, 0), `/stats ${label}`);
    assert.equal(stats.outstandingItemsSen, null, "a whole-book figure must not be shown as the filtered one");
  }
});

it("a status list takes several statuses", async () => {
  const { call } = setup();
  const r = await call("GET", `${FULL}&limit=500&status=DRAFT,ON_HOLD`);
  assert.deepEqual([...new Set(r.body.data.map((o) => o.status))].sort(), ["DRAFT", "ON_HOLD"]);
  assert.equal(r.body.total, 12);
});

it("scope=open leaves out delivered, closed and cancelled; Invoiced follows the one constant", async () => {
  const { call } = setup();
  const r = await call("GET", `${FULL}&limit=500&scope=open`);
  const closed = ["DELIVERED", "CLOSED", "CANCELLED", ...(soStatus.INVOICED_COUNTS_AS_OPEN ? [] : ["INVOICED"])];
  assert.deepEqual([...new Set(r.body.data.map((o) => o.status))].sort(), STATUSES.filter((s) => !closed.includes(s)).sort());
  assert.equal(soStatus.INVOICED_COUNTS_AS_OPEN, true, "the Sales list shows Invoiced today; the owner decides");
});

it("search finds an order by its number and by a product code on one of its lines", async () => {
  const { call } = setup();
  const full = (await call("GET", FULL)).body.data;
  const byProduct = await call("GET", `${FULL}&limit=500&search=model-2-1`);
  const want = full.filter((o) => o.items.some((i) => i.productCode === "MODEL-2-1")).map((o) => o.id);
  assert.ok(want.length > 0);
  assert.deepEqual(ids(byProduct), want);
  assert.equal(byProduct.body.total, want.length);
  assert.deepEqual(ids(await call("GET", `${FULL}&limit=500&search=so-t-107`)), ["so-07"]);
});

it("service-order mode keeps working with the filters", async () => {
  const { call } = setup();
  const full = (await call("GET", FULL)).body.data;
  for (const mode of [true, false]) {
    const got = await call("GET", `/so?isServiceOrder=${mode}&limit=500&tab=CONFIRMED`);
    const service = (o) => [5, 22, 39, 56].includes(Number(o.id.slice(3)));
    assert.deepEqual(ids(got), full.filter((o) => service(o) === mode && o.status !== "DRAFT").map((o) => o.id));
  }
});

it("the late-to-customer drill lists the KPI's own late orders, and none when nothing was late", async () => {
  const { db, call } = setup();
  const prepare = db.prepare;
  let asked;
  // The KPI's query is Postgres-only; its rows are stood in for, its verdict is the real one.
  db.prepare = (sql) => {
    if (!sql.includes("so_delivery AS")) return prepare(sql);
    const stmt = {
      bind: (start, end) => ((asked = [start, end]), stmt),
      all: async () => ({ results: asked[0] !== "2030-02-01" ? [] : [
        { soId: "so-05", customerDeliveryDate: "2030-02-06", lastDeliveredOn: "2030-02-09", openLegs: 0, orderDate: "2030-01-06" },
        { soId: "so-06", customerDeliveryDate: "2030-02-07", lastDeliveredOn: "2030-02-07", openLegs: 0, orderDate: "2030-01-07" },
        { soId: "so-36", customerDeliveryDate: "2030-02-01", lastDeliveredOn: "2030-02-02", openLegs: 0, orderDate: "2030-01-07" },
      ] }),
    };
    return stmt;
  };
  const late = await call("GET", `${FULL}&limit=500&filter=late-to-customer&period=2030-02`);
  const wanted = (await call("GET", "/so/late-to-customer?period=2030-02")).body.data.map((r) => r.id);
  assert.deepEqual(ids(late).sort(), wanted.sort());
  assert.deepEqual(wanted, ["so-05", "so-36"]);
  assert.deepEqual(asked, ["2030-02-01", "2030-02-28"]);
  assert.equal((await call("GET", "/so/stats?isServiceOrder=all&filter=late-to-customer&period=2030-02")).body.total, 2);
  assert.deepEqual((await call("GET", `${FULL}&limit=500&filter=late-to-customer&period=2030-03`)).body.data, []);
});

it("a value that cannot be read is refused, not ignored", async () => {
  const { call } = setup();
  for (const bad of ["status=OPEN", "status=DRAFT,PENDING", "scope=closed", "tab=x", "from=1/2/2030", "category=CHAIR", "filter=other", "filter=late-to-customer&period=2030"]) {
    assert.equal((await call("GET", `${FULL}&page=1&${bad}`)).status, 400, bad);
    assert.equal((await call("GET", `/so/stats?${bad}`)).status, 400, `/stats ${bad}`);
  }
});

it("the full list ignores the filters and the progress block, as before", async () => {
  const { call } = setup();
  const plain = await call("GET", FULL);
  assert.deepEqual((await call("GET", `${FULL}&status=DRAFT&scope=open&include=progress`)).body, plain.body);
  assert.ok(!("progress" in plain.body.data[0]));
});

it("the whole list is read without the scanned picture too, and says the same", async () => {
  const { db, call } = setup();
  const whole = (await call("GET", FULL)).body.data;
  const reads = db.sent.filter((s) => /FROM sales_orders .*ORDER BY created_at DESC, id DESC\s*$/s.test(s));
  assert.ok(reads.length > 0);
  for (const sql of reads) assert.doesNotMatch(sql, /SELECT \*|customer_po_image/);
  const paged = (await call("GET", `${FULL}&page=1&limit=500`)).body.data;
  assert.equal(whole.length, 60);
  assert.deepEqual(whole.map((o) => JSON.stringify(o)).sort(), paged.map((o) => JSON.stringify(o)).sort());
});

it("the page is read without the scanned picture; a database missing a column still answers", async () => {
  const { db, call } = setup();
  const listReads = () => db.sent.filter((s) => /FROM sales_orders .*LIMIT \?/s.test(s));
  const page = await call("GET", `${FULL}&page=1&limit=5`);
  assert.equal(listReads().length, 1);
  assert.doesNotMatch(listReads()[0], /SELECT \*|customer_po_image/);

  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (!sql.includes("pre_hold_status")) return prepare(sql);
    const fail = { bind: () => fail, all: async () => { throw new Error('column "pre_hold_status" does not exist'); } };
    return fail;
  };
  assert.deepEqual((await call("GET", `${FULL}&page=1&limit=5`)).body, page.body);
});

test("SO_LIST_COLUMNS names every column rowToSO reads", () => {
  const src = readFileSync(new URL("../src/api/routes/sales-orders/_helpers.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("export function rowToSO("), src.indexOf("SO_LIST_COLUMNS"));
  const map = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
  const snake = (k) => map[k] ?? k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  const read = new Set([...body.matchAll(/\brow\.(\w+)/g)].map((m) => snake(m[1])));
  read.delete("customer_po_image_b64");
  assert.ok(read.size > 25);
  assert.deepEqual(SO_LIST_COLUMNS.split(",").map((c) => c.trim()).sort(), [...read].sort());
});

// The page's own arithmetic (aggregateServiceOrderProgress and the Outstanding column).
const RANK = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
function pageProgress(pos) {
  if (pos.length === 0) return { dept: null, progress: null };
  const open = pos.filter((p) => p.status !== "COMPLETED");
  const qty = (p) => Number(p.quantity) || 1;
  const progress = Math.round(pos.reduce((s, p) => s + (p.progress || 0) * qty(p), 0) / pos.reduce((s, p) => s + qty(p), 0));
  if (open.length === 0) return { dept: null, progress: 100 };
  const rank = (d) => (RANK.indexOf(d) + 1 || 99);
  return { dept: open.reduce((a, p) => (rank(p.current_department) < rank(a.current_department) ? p : a)).current_department, progress };
}

it("include=progress gives each row the figures the page works out, from two reads", async () => {
  const { db, insert, call } = setup();
  const POS = {
    "so-59": [["COMPLETED", "PACKING", 100, 1], ["IN_PROGRESS", "UPHOLSTERY", 70, 3], ["PENDING", "FAB_SEW", 10, 2]],
    "so-58": [["COMPLETED", "PACKING", 100, 2], ["COMPLETED", "PACKING", 95, 0]],
    "so-57": [["IN_PROGRESS", "FOAM_CUTTING", 5, 1], ["IN_PROGRESS", "FRAMING", 35, 1]],
  };
  for (const [so, list] of Object.entries(POS)) list.forEach(([status, dept, progress, quantity], n) =>
    insert("production_orders", { id: `${so}-p${n}`, sales_order_id: so, status, current_department: dept, progress, quantity }));
  // Another company's order must not count.
  insert("production_orders", { id: "other", org_id: "elsewhere", sales_order_id: "so-59", status: "PENDING", current_department: "FAB_CUT", progress: 0, quantity: 9 });
  for (const [id, status] of [["d1", "DELIVERED"], ["d2", "INVOICED"], ["d3", "LOADED"]]) insert("delivery_orders", { id, status });
  insert("delivery_order_items", { delivery_order_id: "d1", sales_order_no: "SO-T-159", quantity: 2 });
  insert("delivery_order_items", { delivery_order_id: "d2", sales_order_no: "SO-T-159", quantity: 1 });
  insert("delivery_order_items", { delivery_order_id: "d3", sales_order_no: "SO-T-159", quantity: 7 });
  insert("delivery_order_items", { delivery_order_id: "d1", sales_order_no: "SO-T-100", quantity: 4 });

  db.sent.length = 0;
  const { data } = (await call("GET", `${FULL}&page=1&limit=4&include=progress`)).body;
  assert.equal(db.sent.filter((s) => /FROM (production_orders|delivery_order_items)/.test(s)).length, 2);
  const all = (await call("GET", "/so/delivery-progress")).body.delivered;
  assert.deepEqual(all, { "SO-T-159": 3, "SO-T-100": 4 });
  assert.deepEqual(data.map((o) => o.id), ["so-59", "so-58", "so-57", "so-56"]);
  for (const o of data) {
    const pos = (POS[o.id] ?? []).map(([status, current_department, progress, quantity]) => ({ status, current_department, progress, quantity }));
    const want = pageProgress(pos);
    assert.equal(o.progress.currentDepartment, want.dept, o.id);
    assert.equal(o.progress.progressPct, want.progress, o.id);
    assert.equal(o.progress.poTotal, pos.length, o.id);
    assert.equal(o.progress.poDone, pos.filter((p) => p.status === "COMPLETED").length, o.id);
    assert.equal(o.progress.deliveredQty, all[o.companySOId] ?? 0, o.id);
  }
  assert.deepEqual([data[0].progress.piecesDone, data[0].progress.piecesTotal], [1, 6]);
  assert.ok(!("progress" in (await call("GET", `${FULL}&page=1&limit=4`)).body.data[0]), "only when asked for");
});
