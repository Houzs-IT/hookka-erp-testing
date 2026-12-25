// One seeded set of invoices, read by the assistant and by the screens
// (BUG: the assistant filtered on ISSUED / VOID, which no invoice ever has).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";

const { runTool } = await import("../src/api/lib/assistant-tools.ts");
const { loadInvoiceLines } = await import("../src/api/lib/dept-revenue.ts");
const { arAgingBucket } = await import("../src/api/lib/invoice-status-sets.ts");
const invoices = (await import("../src/api/routes/invoices.ts")).default;

const sql = new DatabaseSync(":memory:");
sql.exec(`
CREATE TABLE invoices (id TEXT, orgId TEXT, invoiceNo TEXT, customerId TEXT, customerName TEXT, status TEXT, totalSen INT, paidAmount INT, invoiceDate TEXT, dueDate TEXT, salesOrderId TEXT);
CREATE TABLE invoice_items (invoiceId TEXT, productCode TEXT, quantity INT, totalSen INT);
CREATE TABLE products (id TEXT, orgId TEXT, code TEXT, category TEXT, costPriceSen INT);
CREATE TABLE sales_orders (id TEXT, orgId TEXT, companySOId TEXT, customerId TEXT, customerName TEXT, status TEXT, totalSen INT, created_at TEXT, customerDeliveryDate TEXT);
CREATE TABLE consignment_orders (id TEXT, orgId TEXT, companyCOId TEXT, customerId TEXT, status TEXT, totalSen INT, created_at TEXT);
CREATE TABLE delivery_orders (id TEXT, orgId TEXT, status TEXT, deliveryDate TEXT, deliveredAt TEXT, created_at TEXT);
CREATE TABLE production_orders (id TEXT, orgId TEXT, status TEXT, targetEndDate TEXT);
CREATE TABLE wip_items (orgId TEXT, stockQty INT);
CREATE TABLE customers (id TEXT, orgId TEXT, code TEXT, name TEXT, ssmNo TEXT, creditTerms TEXT, creditLimitSen INT, outstandingSen INT, contactName TEXT, phone TEXT, email TEXT, isActive INT);
CREATE TABLE payment_records (orgId TEXT, customerId TEXT, date TEXT, amount INT, method TEXT);
INSERT INTO customers (id, orgId, name) VALUES ('c1', 'org-1', 'Acme');
`);
// Local date, like the month the ageing reads (UTC is a day behind until 08:00 MYT).
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = iso(new Date());
const old = iso(new Date(Date.now() - 200 * 86400000));
const add = (id, status, total, paid, date, due) =>
  sql.prepare("INSERT INTO invoices VALUES (?, 'org-1', ?, 'c1', 'Acme', ?, ?, ?, ?, ?, NULL)").run(id, id, status, total, paid, date, due);
add("sent", "SENT", 1000, 0, today, "2099-01-01");
add("partial", "PARTIAL_PAID", 2000, 500, old, old);
add("late", "OVERDUE", 4000, 0, old, old);
add("paid", "PAID", 8000, 8000, today, today);
add("draft", "DRAFT", 16000, 0, today, old);
add("gone", "CANCELLED", 32000, 0, today, old);
const REVENUE = 15000;
const OPEN = 6500;

// The Postgres adapter hands snake_case aliases back in camelCase.
const camel = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v]));
const stmt = (raw, args = [], text = raw.replace(/::text/g, "")) => ({
  bind: (...a) => stmt(raw, a),
  async all() { return { results: sql.prepare(text.replace(/\brevSen\b/g, "rev_sen")).all(...args).map(camel) }; },
  async first() { return camel(sql.prepare(text).get(...args)) ?? null; },
  async run() { return { success: true, meta: { changes: 0 } }; },
});
const DB = { prepare: (text) => stmt(text), async exec() {}, async batch() { return []; } };
const vars = { DB, orgId: "org-1", userRole: "SUPER_ADMIN", userId: "u-1" };
const ctx = { var: vars, env: {}, get: (k) => vars[k], set: () => {}, req: { header: () => undefined } };
const tool = async (name, args = {}) => {
  const r = await runTool(ctx, name, args);
  assert.ok(r.ok, `${name}: ${r.error}`);
  return r.result;
};
const rm = (sen) => (sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

test("receivables: the assistant and the Invoices screen agree", async () => {
  const app = new Hono();
  app.use("*", async (c, next) => { for (const [k, v] of Object.entries(vars)) c.set(k, v); await next(); });
  app.route("/", invoices);
  const screen = await (await app.request("/stats?customerId=c1", {}, {})).json();
  assert.equal(screen.outstandingSen, OPEN);
  const kpi = await tool("get_dashboard_kpis", { dateFrom: old, dateTo: today });
  assert.equal(kpi.ar.totalOutstandingRM, rm(OPEN));
  const ar = await tool("get_ar_outstanding");
  assert.equal(ar.perCustomer[0].totalRM, rm(OPEN));
  const one = await tool("get_customer_360", { customerId: "c1" });
  assert.equal(one.arAging.totalOutstandingRM, rm(OPEN));
});

test("revenue: the assistant and the Revenue chart agree; no draft or cancelled", async () => {
  const chart = await loadInvoiceLines(DB, "org-1", old, today);
  assert.equal(chart.reduce((n, l) => n + l.docTotalSen, 0), REVENUE);
  const kpi = await tool("get_dashboard_kpis", { dateFrom: old, dateTo: today });
  assert.equal(kpi.revenue.invoicedRM, rm(REVENUE));
  assert.equal(kpi.top5Customers[0].revenueRM, rm(REVENUE));
});

test("overdue: every assistant answer counts the same invoices", async () => {
  const kpi = await tool("get_dashboard_kpis", { dateFrom: old, dateTo: today });
  const daily = await tool("get_daily_report", { type: "overdue" });
  const list = await tool("list_overdue_orders", { type: "INVOICE" });
  assert.equal(kpi.overdue.invoices, 2);
  assert.equal(daily.overdueInvoices, 2);
  assert.equal(list.results.length, 2);
});

test("ageing is by invoice month, as Accounting > Debtor Aging", async () => {
  const now = new Date(2026, 11, 1);
  assert.equal(arAgingBucket("2026-11-30", "2026-12-31", now), "1-month", "one day old, but last month's invoice");
  assert.equal(arAgingBucket("2026-12-01", null, now), "current");
  assert.equal(arAgingBucket("2026-05-31", null, now), "over-3-months");
  const ar = await tool("get_ar_outstanding");
  assert.equal(ar.perCustomer[0].currentRM, rm(1000));
  assert.equal(ar.perCustomer[0].over3MonthsRM, rm(5500));
});
