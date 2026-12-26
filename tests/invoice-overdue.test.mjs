// An invoice is overdue from the day after its due date (Malaysia day) while it
// is not Paid, Cancelled or Draft and still has a balance above 0. No code sets
// the status OVERDUE, so the card and the tab that read it always showed 0.
// Runs the real handlers over SQLite. Made-up figures only.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const load = (p) => import(pathToFileURL(resolve(p)).href);
const { default: invoicesApp } = await load("src/api/routes/invoices.ts");
const { INVOICE_OVERDUE_SQL, isInvoiceOverdue } = await load("src/lib/invoice-overdue.ts");
const phone = await load("src/pages/m/lib/invoices-mobile.ts");

const TODAY = "2026-03-10";
const NOON = Date.parse(`${TODAY}T04:00:00Z`); // 12:00 in Malaysia
const row = (id, status, dueDate, totalSen = 10000, paidAmount = 0, o = {}) => ({
  id, invoiceNo: id, status, dueDate, totalSen, paidAmount, orgId: "hookka", customerId: "c1", customerName: "Customer A",
  invoiceDate: "2026-02-01", created_at: `2026-02-01T00:00:00Z`, updated_at: "2026-02-01T00:00:00Z", ...o,
});
const BOOK = [
  row("yesterday", "SENT", "2026-03-09", 10001),
  row("today", "SENT", TODAY, 20000),
  row("tomorrow", "SENT", "2026-03-11", 40000),
  row("part-paid", "PARTIAL_PAID", "2026-01-31", 50000, 20000, { customerId: "c2" }),
  row("sent-settled", "SENT", "2026-01-31", 7000, 7000),
  row("paid", "PAID", "2026-01-31", 9000, 9000),
  row("paid-short", "PAID", "2026-01-31", 9000, 8000),
  row("cancelled", "CANCELLED", "2026-01-31", 11000),
  row("draft", "DRAFT", "2026-01-31", 12000),
  row("no-date", "SENT", "", 13000),
  row("null-date", "SENT", null, 14000),
  row("credit", "SENT", "2026-01-31", -500),
];
const OVERDUE = ["part-paid", "yesterday"];

const DDL = `
  CREATE TABLE invoices (id TEXT, invoiceNo TEXT, status TEXT, dueDate TEXT, totalSen INTEGER, paidAmount INTEGER,
    orgId TEXT, customerId TEXT, customerName TEXT, invoiceDate TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE invoice_stats_snapshot (org_id TEXT PRIMARY KEY, data TEXT, built_from TEXT, built_at TEXT, refresh_count INTEGER, source_rows INTEGER);
  CREATE TABLE kv_config (key TEXT PRIMARY KEY, value TEXT);
`;

function server(rows = BOOK) {
  const lite = sqliteD1(DDL, { invoices: rows });
  const seen = [];
  const DB = { ...lite.DB, prepare: (sql) => (seen.push(sql), lite.DB.prepare(sql)) };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", DB); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  app.route("/", invoicesApp);
  const get = async (path) => {
    const res = await app.request(path);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  return { ...lite, seen, get };
}
const ids = (body) => body.data.map((r) => r.id).sort();
const at = (ms) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: ms }); };

test("due yesterday, due today, part paid, settled, paid, cancelled, draft, no date", () => {
  assert.deepEqual(BOOK.filter((r) => isInvoiceOverdue(r, TODAY)).map((r) => r.id).sort(), OVERDUE);
});

test("the SQL and the function pick the same invoices", needsSqlite, () => {
  const { sqlite } = sqliteD1(DDL, { invoices: [...BOOK, row("lower", "paid", "2026-01-01"), row("stamp", "SENT", `${TODAY}T00:00:00Z`), row("blank", null, "2026-01-01")] });
  const all = sqlite.prepare("SELECT * FROM invoices").all();
  const bySql = sqlite.prepare(`SELECT id FROM invoices WHERE ${INVOICE_OVERDUE_SQL}`).all(TODAY).map((r) => r.id).sort();
  assert.deepEqual(bySql, all.filter((r) => isInvoiceOverdue(r, TODAY)).map((r) => r.id).sort());
  assert.deepEqual(bySql, ["blank", ...OVERDUE]);
});

test("/stats counts them once more beside their status, not in the total", needsSqlite, async () => {
  at(NOON);
  const { get } = server();
  const s = await get("/stats");
  assert.equal(s.overdueCount, 2);
  assert.equal(s.overdueSen, 10001 + 30000, "what is still owed");
  assert.equal(s.overdueTotalSen, 10001 + 50000, "what was invoiced");
  assert.equal(s.total, BOOK.length);
  assert.equal(s.byStatus.PARTIAL_PAID, 1, "still under Partial Paid");
  assert.equal(s.byStatus.OVERDUE, undefined);
  const one = await get("/stats?customerId=c2");
  assert.deepEqual([one.overdueCount, one.overdueSen, one.total], [1, 30000, 1]);
  const tab = await get("/stats?overdue=1");
  assert.deepEqual([tab.overdueCount, tab.total, tab.outstandingSen], [2, 2, 40001]);
});

test("the list with overdue=1 is those invoices, paged or not", needsSqlite, async () => {
  at(NOON);
  const { get } = server();
  assert.deepEqual(ids(await get("/?overdue=1")), OVERDUE);
  const paged = await get("/?overdue=1&page=1&limit=1");
  assert.deepEqual([paged.total, paged.data.length], [2, 1]);
  assert.deepEqual(ids(await get("/?overdue=1&customerId=c2")), ["part-paid"]);
  assert.equal((await get("/")).total, BOOK.length);
});

test("a bill falls overdue at Malaysia midnight although the stored copy is unchanged", needsSqlite, async () => {
  at(Date.parse("2026-03-10T15:59:00Z")); // 23:59 on the 10th
  const { get, all, seen } = server();
  assert.equal((await get("/stats")).overdueCount, 2);
  assert.equal(seen.filter((q) => /"overdueCount"/.test(q)).length, 1, "counted once, also when the copy is rebuilt");
  const copy = all("SELECT * FROM invoice_stats_snapshot");
  assert.equal(copy.length, 1);
  assert.doesNotMatch(copy[0].data, /overdue/i, "never stored");

  at(Date.parse("2026-03-10T16:01:00Z")); // 00:01 on the 11th, still the 10th in UTC
  seen.length = 0;
  const next = await get("/stats");
  assert.ok(!seen.some((q) => /GROUP BY status/.test(q)), "the stored copy was served");
  assert.equal(seen.filter((q) => /"overdueCount"/.test(q)).length, 1, "counted once");
  assert.deepEqual([next.overdueCount, next.overdueSen], [3, 60001]);
  assert.deepEqual(ids(await get("/?overdue=1")), [...OVERDUE, "today"].sort());
});

test("the phone's Overdue chip counts and lists the same invoices", () => {
  const counts = phone.statusCounts(BOOK, TODAY);
  assert.equal(counts.OVERDUE, 2);
  assert.equal(counts.SENT, 7);
  assert.equal(counts[""], BOOK.length);
  const shown = phone.filterInvoices(BOOK, { chip: "OVERDUE", pastDue: false, q: "", today: TODAY });
  assert.deepEqual(shown.map((r) => r.id).sort(), OVERDUE);
});

test("the desktop page asks for overdue=1 and reads the counted figures", () => {
  const page = readFileSync("src/pages/invoices/index.tsx", "utf8");
  assert.match(page, /filterStatus === "OVERDUE"\) qs\.set\("overdue", "1"\)/);
  assert.match(page, /invStatsResp\?\.overdueCount/);
  assert.match(page, /statusStripResp\?\.overdueCount/);
  assert.doesNotMatch(page, /ByStatus\.OVERDUE/);
});
