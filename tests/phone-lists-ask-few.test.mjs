// The phone Sales list, the order pickers and the invoice pages ask the server for
// the rows they show, instead of downloading every order with its lines.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deadStockApp, deadStockDb } from "./_dead-stock-app.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { freshPages, soListQuery, soStatsFigures, withPage } from "../src/pages/m/lib/so-list-query.ts";
import { customerStatementRows } from "../src/pages/m/lib/invoices-mobile.ts";
import { listFixture, renderScreen } from "./_ssr-sales.mjs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const params = (s) => Object.fromEntries(new URLSearchParams(s));
const OPEN = "CONFIRMED,IN_PRODUCTION,READY_TO_SHIP";

test("the chip, search, sheet filters and sort become the server's query", () => {
  const open = soListQuery("OPEN", {}, " sofa ", null);
  assert.deepEqual(params(open.list), { search: "sofa", statusIs: OPEN });
  assert.deepEqual(params(open.counts), { search: "sofa" }); // every chip is counted
  assert.deepEqual(params(soListQuery("all", {}, "", null).list), {});
  // "Confirmed" is that one stored status, never the server's Confirmed group.
  assert.deepEqual(params(soListQuery("CONFIRMED", {}, "", null).list), { statusIs: "CONFIRMED" });

  const q = soListQuery("all", {
    status: { type: "enum", selected: ["DRAFT", "ON_HOLD"] },
    expectedDD: { type: "date", from: "2030-01-01", to: null },
    orderDate: { type: "date", from: null, to: "2030-02-01" },
    amount: { type: "number", op: "between", a: 1000, b: 5000 },
  }, "", { key: "amount", dir: "desc" });
  assert.deepEqual(params(q.list), {
    statusIs: "DRAFT,ON_HOLD", expFrom: "2030-01-01", from: "0000-01-01", to: "2030-02-01",
    minSen: "1000", maxSen: "5000", sort: "amount:desc",
  });
  const amount = (op, a) => params(soListQuery("all", { amount: { type: "number", op, a, b: null } }, "", null).list);
  assert.deepEqual(amount("lt", 1000), { maxSen: "999" });
  assert.deepEqual(amount("gt", 1000), { minSen: "1001" });
});

test("what the server cannot answer reads the full list instead", () => {
  for (const key of ["companySO", "customerSO", "customerPO", "customer", "state", "reference"]) {
    assert.equal(soListQuery("all", { [key]: { type: "text", contains: "x" } }, "", null), null, key);
  }
  for (const key of ["qty", "items"]) {
    assert.equal(soListQuery("all", { [key]: { type: "number", op: "gte", a: 1, b: null } }, "", null), null, key);
    assert.equal(soListQuery("all", {}, "", { key, dir: "desc" }), null, `sort ${key}`);
  }
});

test("chip counts and RM come from /stats as the desktop cards add them", () => {
  const stats = {
    total: 7,
    byStatus: { DRAFT: 1, CONFIRMED: 2, IN_PRODUCTION: 3, CANCELLED: 1 },
    revenueByStatus: { DRAFT: 10, CONFIRMED: 200, IN_PRODUCTION: 300, CANCELLED: 40 },
    csRevenueSen: 500,
  };
  const keys = ["OPEN", "DRAFT", "CONFIRMED"];
  const open = soStatsFigures(stats, "OPEN", keys);
  assert.deepEqual(open.counts, { OPEN: 5, DRAFT: 1, CONFIRMED: 2, all: 7 });
  assert.equal(open.count, 5);
  assert.equal(open.rev, 500);
  assert.equal(soStatsFigures(stats, "all", keys).rev, 500); // Confirmed Sales, not every order
  assert.equal(soStatsFigures(stats, "DRAFT", keys).rev, 10);
});

test("a later page asked for before the list was started again is dropped, so no page is left out", () => {
  const one = freshPages("u");
  const two = withPage({ ...one, busy: true }, one.run, 2, { rows: ["b"], total: 150 });
  assert.deepEqual([two.rows, two.pages, two.total, two.busy], [["b"], 2, 150, false]);
  // An edit starts the pages again while page 3 is on its way.
  const again = freshPages("u");
  assert.equal(withPage(again, one.run, 3, { rows: ["c"], total: 150 }), again);
  assert.equal(withPage(again, again.run, 3, { rows: ["c"], total: 150 }), again);
  assert.equal(withPage(two, one.run, 3, null).failed, true);
  assert.deepEqual(withPage(two, one.run, 3, null).rows, ["b"]);
});

const it = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, fn);

function setup() {
  const db = deadStockDb();
  db.raw.exec("ALTER TABLE sales_orders ADD COLUMN customer_po_image_b64 TEXT; DELETE FROM sales_order_items; DELETE FROM sales_orders;");
  const rows = [
    ["a", "CONFIRMED", "2030-03-05", 900, "Cedar", "2030-01-01", null, null],
    ["b", "IN_PRODUCTION", null, 100, "apple", "2030-01-02", "SCAN-PO-9", null],
    ["c", "DELIVERED", "2030-03-01", 500, "Birch", "2030-01-03", null, "SCAN-SO-4"],
    ["d", "SHIPPED", "2030-03-09", 700, "Dune", "2030-01-04", null, null],
  ];
  const insert = db.raw.prepare(
    "INSERT INTO sales_orders (id, status, hookka_expected_dd, total_sen, customer_name, created_at, customer_po, customer_so, customer_id, company_so_id) VALUES (?,?,?,?,?,?,?,?,'c1',?)",
  );
  for (const r of rows) insert.run(...r, `SO-T-${r[0]}`);
  const prepare = db.prepare;
  db.prepare = (sql) => prepare(sql.replace(/\bILIKE\b/g, "LIKE"));
  return deadStockApp(db);
}
const ids = async (call, q) => (await call("GET", `/so?page=1&limit=50&${q}`)).body.data.map((o) => o.id);

it("statusIs is the stored status, and /stats takes it too", async () => {
  const call = setup();
  assert.deepEqual(await ids(call, "statusIs=CONFIRMED"), ["a"]);
  assert.deepEqual(await ids(call, "statusIs=DELIVERED,SHIPPED"), ["d", "c"]);
  assert.equal((await call("GET", "/so/stats?statusIs=CONFIRMED")).body.total, 1);
  assert.equal((await call("GET", "/so?page=1&statusIs=OUTSTANDING")).status, 400);
});

it("Hookka Expected DD and amount filters leave out an order with no date", async () => {
  const call = setup();
  assert.deepEqual(await ids(call, "expFrom=2030-03-02"), ["d", "a"]);
  assert.deepEqual(await ids(call, "expTo=2030-03-05"), ["c", "a"]);
  assert.deepEqual(await ids(call, "minSen=500&maxSen=700"), ["d", "c"]);
  assert.equal((await call("GET", "/so?page=1&minSen=abc")).status, 400);
});

it("sorts over all the rows before the page is cut, empty dates last either way", async () => {
  const call = setup();
  assert.deepEqual(await ids(call, ""), ["d", "c", "b", "a"]);
  assert.deepEqual(await ids(call, "sort=expectedDD:asc"), ["c", "a", "d", "b"]);
  assert.deepEqual(await ids(call, "sort=expectedDD:desc"), ["d", "a", "c", "b"]);
  assert.deepEqual(await ids(call, "sort=amount:asc"), ["b", "c", "d", "a"]);
  assert.deepEqual(await ids(call, "sort=customer:asc"), ["b", "c", "a", "d"]);
  assert.deepEqual((await call("GET", "/so?page=2&limit=2&sort=amount:desc")).body.data.map((o) => o.id), ["c", "b"]);
  for (const bad of ["total_sen:asc", "amount:up", "constructor:asc"]) {
    assert.equal((await call("GET", `/so?page=1&sort=${bad}`)).status, 400, bad);
  }
});

it("search finds a scanned order by the customer's own numbers", async () => {
  const call = setup();
  assert.deepEqual(await ids(call, "search=SCAN-PO-9"), ["b"]);
  assert.deepEqual(await ids(call, "search=SCAN-SO-4"), ["c"]);
});

test("the phone list opens on a page of the open orders and the stats, never the full list", async () => {
  globalThis.__CACHED_REQUESTS__ = [];
  try {
    await renderScreen("src/pages/m/screens/SalesScreen.tsx", "SalesScreen", { route: "/m/sales", routePath: "/m/sales" });
    const asked = globalThis.__CACHED_REQUESTS__.filter((u) => u.startsWith("/api/sales-orders"));
    assert.ok(!asked.includes("/api/sales-orders"), asked.join(" "));
    const page = asked.find((u) => u.includes("page=1"));
    assert.deepEqual(params(page.split("?")[1]), { statusIs: OPEN, page: "1", limit: "50" });
    assert.ok(asked.includes("/api/sales-orders/stats"));
  } finally {
    delete globalThis.__CACHED_REQUESTS__;
  }
});

test("a first page that fails offers Try again, not an empty list", async () => {
  const html = await renderScreen("src/pages/m/screens/SalesScreen.tsx", "SalesScreen", {
    route: "/m/sales", routePath: "/m/sales", list: listFixture({ rows: [] }),
    server: { "/api/sales-orders?": () => ({ success: false, error: "down" }) },
  });
  // One message: as the page's own alert it makes the shell's banner step aside (load-notice.tsx).
  assert.match(html, /<div role="alert"[^>]*><button[^>]*>[^<]*Try again/);
  assert.doesNotMatch(html, /No matching sales orders|No sales orders/);
  // The orders of the chip before stay in memory; under the new chip's name they would read as its orders.
  assert.match(read("src/pages/m/screens/SalesScreen.tsx"), /const rows = useMemo\(\(\) => \{\s*(\/\/[^\n]*\n\s*)*if \(listFailed\) return \[\];/);
});

test("an invoice with a customer id keeps the customer's older name; without one the name decides", () => {
  const resp = { data: [{ id: "1", customerName: "Old Name" }, { id: "2", customerName: "New Name" }, { id: "me", customerName: "New Name" }] };
  assert.deepEqual(customerStatementRows(resp, "New Name", "me", true).map((r) => r.id).sort(), ["1", "2"]);
  assert.deepEqual(customerStatementRows(resp, "New Name", "me").map((r) => r.id), ["2"]);
});

test("the listed screens no longer download the whole sales order or invoice list", () => {
  const files = {
    "src/pages/m/screens/orders/sv-form-pickers.tsx": /useSoSearch<Row>\(pick === "so", q\)/,
    "src/pages/m/screens/cases/QuickReport.tsx": /useSoSearch<[^(]+\(open && type === "SO", q, SOURCE_STATUSES, true\)/,
    "src/pages/service-cases/index.tsx": /useSoSearch<SalesOrderApi>\(sourceType === "SO", sourceQuery, SOURCE_STATUSES, true\)/,
    // Only shipped orders may be picked, so only those are searched.
    "src/pages/service-orders/index.tsx": /useSoSearch<SalesOrderApi>\(sourceType === "SO", sourceQuery, SHIPPED_STATUSES_SO\)/,
    "src/pages/sales/create.tsx": /\/api\/sales-orders\?isServiceOrder=all&search=/,
    "src/pages/reports.tsx": /fetchOrdersBetween\(from, to\)/,
    "src/pages/invoices/detail.tsx": /\/api\/invoices\?customerId=/,
    "src/pages/m/screens/invoices/StatementBody.tsx": /\/api\/invoices\?customerId=/,
  };
  for (const [file, asks] of Object.entries(files)) {
    const src = read(file);
    assert.match(src, asks, file);
    assert.doesNotMatch(src, /useCachedJson(<[^;]*?>)?\(\s*"\/api\/sales-orders"/, file);
  }
});
