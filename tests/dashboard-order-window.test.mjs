// The list behind the dashboard's Sales figure asks for the order heads only. It used
// to download every order ever made with all its lines, to show five columns of one month.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderScreen } from "./_ssr-sales.mjs"; // registers the "@/" alias and the request stub
import { deadStockApp, deadStockDb } from "./_dead-stock-app.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";

const { ORDER_HEADS_URL } = await import("../src/api/lib/dash-period.ts");
const { InvoiceListDrill, OutstandingDrill, SoListDrill } = await import("../src/pages/dashboard-b/KpiDrills.tsx");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

function draw(node, { fixtures = {}, failed = [] } = {}) {
  globalThis.__CACHED_FIXTURES__ = fixtures;
  globalThis.__CACHED_FAILED__ = failed;
  globalThis.__CACHED_REQUESTS__ = [];
  try {
    return { html: renderToStaticMarkup(node), asked: globalThis.__CACHED_REQUESTS__ };
  } finally {
    delete globalThis.__CACHED_REQUESTS__;
    delete globalThis.__CACHED_FAILED__;
  }
}

test("the heads show the same rows, order and total as the full list did", { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = deadStockDb();
  db.raw.exec(`ALTER TABLE sales_orders ADD COLUMN customer_po_image_b64 TEXT; DELETE FROM sales_order_items; DELETE FROM sales_orders;
    CREATE TABLE sales_orders_list_snapshot (org_id TEXT, cache_key TEXT NOT NULL DEFAULT '', data TEXT, built_at TEXT, refresh_count INTEGER DEFAULT 0, built_from TEXT, source_rows INTEGER, updated_at TEXT, PRIMARY KEY (org_id, cache_key));`);
  const add = db.raw.prepare(
    "INSERT INTO sales_orders (id, company_so_id, status, total_sen, customer_name, customer_id, company_so_date, created_at, is_service_order) VALUES (?,?,?,?,?,'c1',?,?,?)",
  );
  const rows = [
    ["a", "SO-T-1", "CONFIRMED", 90000, "Cedar", "2030-01-05", "2030-01-05T01:00:00Z", 0],
    ["b", "SO-T-2", "IN_PRODUCTION", 10050, "Apple", "2030-01-31", "2030-02-01T01:00:00Z", 0],
    ["c", "SO-T-3", "READY_TO_SHIP", 500, "Birch", "2030-02-01", "2030-02-01T02:00:00Z", 0],
    ["d", "SO-T-4", "CANCELLED", 700, "Dune", "2030-01-06", "2030-01-06T01:00:00Z", 0],
    ["e", "SO-T-5", "DRAFT", 700, "Elm", "2030-01-06", "2030-01-06T02:00:00Z", 0],
    // Entered in January without an order date: in neither list before, in neither now.
    ["f", "SO-T-6", "CONFIRMED", 700, "Fir", null, "2030-01-07T01:00:00Z", 0],
    ["g", "SO-T-7", "CONFIRMED", 700, "Gum", "2030-01-08", "2030-01-08T01:00:00Z", 1], // service order
  ];
  for (const r of rows) add.run(...r);
  const call = deadStockApp(db);
  const full = (await call("GET", "/so")).body;
  const heads = (await call("GET", ORDER_HEADS_URL.replace("/api/sales-orders", "/so"))).body;
  assert.equal(heads.data.length, full.data.length);
  assert.ok(!("items" in heads.data[0]));

  const node = h(SoListDrill, { period: "2030-01", kind: "sales" });
  const before = draw(node, { fixtures: { "/api/sales-orders": full } });
  const now = draw(node, { fixtures: { "/api/sales-orders": heads } });
  assert.equal(now.html, before.html);
  assert.deepEqual(now.asked, [ORDER_HEADS_URL]);
  assert.deepEqual([...now.html.matchAll(/SO-T-\d/g)].map((m) => m[0]), ["SO-T-2", "SO-T-1"]);
  assert.match(now.html, /1,000\.50/);
  assert.match(now.html, /In Production/);
  assert.doesNotMatch(now.html, /IN_PRODUCTION|CONFIRMED/);
});

test("a window that could not be read says so and can be tried again", () => {
  for (const [node, url] of [
    [h(SoListDrill, { period: "2030-01", kind: "sales" }), "/api/sales-orders"],
    [h(InvoiceListDrill, { period: "2030-01" }), "/api/invoices"],
    [h(OutstandingDrill), "/api/sales-orders/stats"],
  ]) {
    const { html } = draw(node, { failed: [url] });
    assert.match(html, /role="alert"[^>]*>Couldn&#x27;t load this list\. <button[^>]*>Try again/, url);
    assert.doesNotMatch(html, /Loading/, url);
    assert.match(draw(node).html, /Loading…/, url); // no answer yet is not a failure
  }
});

test("the phone's window asks for the heads too, and a customer's page for that customer's invoices", async () => {
  const sales = read("src/pages/m/screens/dashboard/SalesView.tsx");
  assert.match(sales, /\}>\(ORDER_HEADS_URL\)/);
  assert.doesNotMatch(sales, /["'`]\/api\/sales-orders["'`]/);

  globalThis.__CACHED_REQUESTS__ = [];
  try {
    await renderScreen("src/pages/m/screens/customers/CustomerDetailScreen.tsx", "CustomerDetailScreen", {
      route: "/m/customers/c-7", routePath: "/m/customers/:id",
      server: { "/api/customers/c-7": { success: true, data: { id: "c-7", name: "Sample Customer", deliveryHubs: [] } } },
    });
    const asked = globalThis.__CACHED_REQUESTS__;
    assert.ok(asked.includes("/api/invoices?customerId=c-7"), asked.join(" "));
    assert.ok(!asked.includes("/api/invoices"), asked.join(" "));
  } finally {
    delete globalThis.__CACHED_REQUESTS__;
  }
});
