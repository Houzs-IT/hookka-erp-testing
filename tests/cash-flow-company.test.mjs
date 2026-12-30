// Cash flow reads and writes stay inside the company of the person asking. The
// real handler over SQLite. Made-up data only.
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
const { default: cashFlow } = await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/cash-flow.ts")).href);

const DDL = `
CREATE TABLE bank_accounts (id TEXT, bankName TEXT, accountNo TEXT, accountName TEXT, balanceSen INTEGER, currency TEXT, orgId TEXT);
CREATE TABLE bank_transactions (id TEXT, bankAccountId TEXT, date TEXT, description TEXT, amountSen INTEGER, type TEXT, reference TEXT, isReconciled INTEGER, matchedJournalId TEXT, orgId TEXT);
CREATE TABLE journal_entries (id TEXT, entryNo TEXT, date TEXT, description TEXT, status TEXT, orgId TEXT);
CREATE TABLE journal_lines (journalEntryId TEXT, accountCode TEXT, accountName TEXT, debitSen INTEGER, creditSen INTEGER, description TEXT, orgId TEXT);
CREATE TABLE invoices (id TEXT, status TEXT, dueDate TEXT, totalSen INTEGER, paidAmount INTEGER, orgId TEXT);
CREATE TABLE purchase_orders (id TEXT, status TEXT, expectedDate TEXT, totalSen INTEGER, orgId TEXT);
`;

test("another company's rows are neither listed nor changed", needsSqlite, async () => {
  const d = sqliteD1(DDL, {
    bank_accounts: [{ id: "mine", balanceSen: 1, orgId: "hookka" }, { id: "theirs", balanceSen: 7, orgId: "other" }],
    bank_transactions: [{ id: "t2", bankAccountId: "theirs", date: "2026-01-01", amountSen: 5, description: "ZZ-THEIRS", isReconciled: 0, orgId: "other" }],
    journal_entries: [{ id: "j2", entryNo: "ZZ-THEIRS-J", date: "2026-01-01", orgId: "other" }],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", "SUPER_ADMIN");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", cashFlow);
  const post = (body) => app.request("/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const seen = await (await app.request("/")).text();
  assert.ok(!seen.includes("ZZ-THEIRS"), seen);
  assert.ok(!seen.includes('"theirs"'), seen);
  assert.equal((await post({ action: "add-transaction", bankAccountId: "theirs", date: "2026-01-02", amountSen: 100, type: "DEPOSIT" })).status, 404);
  await post({ action: "reconcile", bankTransactionId: "t2" });
  assert.equal(d.all("SELECT balanceSen FROM bank_accounts WHERE id = 'theirs'")[0].balanceSen, 7);
  assert.equal(d.all("SELECT isReconciled FROM bank_transactions WHERE id = 't2'")[0].isReconciled, 0);
});

test("a draft invoice is not money coming in", needsSqlite, async () => {
  const due = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
  const inv = (id, status, totalSen) => ({ id, status, dueDate: due, totalSen, paidAmount: 0, orgId: "hookka" });
  const d = sqliteD1(DDL, { invoices: [inv("a", "SENT", 1000), inv("b", "DRAFT", 70000), inv("c", "CANCELLED", 500000)] });
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", d.DB); c.set("userRole", "SUPER_ADMIN"); c.set("orgId", "hookka"); await next(); });
  app.route("/", cashFlow);
  const body = await (await app.request("/")).text();
  assert.match(body, /:1000\b/);
  assert.doesNotMatch(body, /71000|70000/);
});
