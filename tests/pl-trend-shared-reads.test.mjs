// P&L Trend and Stock Summary ask the database each question once
// (shared-reads.ts). Made-up figures only.
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const src = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const { default: accountingApp } = await import(src("src/api/routes/accounting.ts"));
const source = readFileSync("src/api/routes/accounting.ts", "utf8").replace(/\r\n/g, "\n");

test("/pl-trend reads through one shared db", () => {
  const i = source.indexOf(`app.get("/pl-trend", async (c) => {`);
  assert.ok(i > 0);
  const handler = source.slice(i, source.indexOf("\n});\n", i));
  assert.match(handler, /load\(sharedReads\(fresh\)\)/, "the stored months share their reads too");
  assert.equal(handler.split("sharedReads(c.var.DB)").length - 1, 1);
  assert.equal(handler.split("c.var.DB").length - 1, 1, "no read goes around it");
});

test("/stock-summary reads through one shared db", () => {
  assert.match(source, /stockSummaryData\(sharedReads\(db\), orgId, period\)/);
  const i = source.indexOf("async function stockSummaryData(");
  assert.ok(i > 0);
  assert.ok(!source.slice(i, source.indexOf("\n}\n", i)).includes("c.var.DB"), "no read goes around it");
});

// Every SELECT is answered, unknown ones with no rows. Rows are frozen, so a
// reader that writes into a shared row throws.
function makeDb(fixture) {
  const seen = [];
  const rowsFor = (sql, args) => {
    if (/^\s*SELECT\b/i.test(sql)) seen.push(`${JSON.stringify(args)} ${sql}`);
    const hit = fixture.find(([re]) => re.test(sql));
    return (hit ? hit[1] : []).map((r) => Object.freeze({ ...r }));
  };
  const prepare = (sql) => {
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() { return rowsFor(sql, args)[0] ?? null; },
      async all() { return { results: rowsFor(sql, args) }; },
      async run() { return { success: true, meta: { changes: 0 } }; },
    };
    return stmt;
  };
  return { db: { prepare, batch: async (stmts) => Promise.all(stmts.map((x) => x.all())) }, seen };
}

async function get(path) {
  const { db, seen } = makeDb(FIXTURE);
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "user-1");
    await next();
  });
  parent.route("/api/accounting", accountingApp);
  const res = await parent.request(`/api/accounting${path}`, {}, {});
  assert.equal(res.status, 200, `${path}: ${res.status}`);
  return { body: await res.json(), seen };
}

// The stored copy of a closed month checks its own freshness per month (the
// ledger digest and the source-table probe): not the figures' reads.
const STORE_CHECKS = /COALESCE\(SUM\(hidden\), 0\)|information_schema\.columns/;
const repeated = (seen) => [...new Set(seen.filter((q, i) => seen.indexOf(q) !== i && !STORE_CHECKS.test(q)))];

// Both routes ask far more than a handful of SQL shapes, so only the tables the
// readers walk row by row have rows; every other SELECT answers [].
const FIXTURE = [
  [/FROM raw_materials/, [{ id: "rm-1", itemCode: "FAB-1", itemGroup: "B.M-FABR" }]],
  [/FROM cost_ledger WHERE orgId = \? AND type IN/, [{ type: "RM_ISSUE", itemId: "rm-1", direction: "OUT", qty: 2, unitCostSen: 500, totalCostSen: 1000, refId: "po-1", date: "2026-11-05" }]],
  [/FROM production_orders/, [{ id: "po-1", startDate: "2026-11-02", completedDate: "2026-11-20", status: "COMPLETED" }]],
  [/FROM invoices WHERE status NOT IN/, [{ id: "inv-1", invoiceDate: "2026-11-10", status: "SENT" }]],
  [/SELECT invoiceId, productCode, totalSen FROM invoice_items/, [{ invoiceId: "inv-1", productCode: "SOFA-1", totalSen: 100000 }]],
  [/FROM products/, [{ code: "SOFA-1", category: "SOFA" }]],
  [/FROM chart_of_accounts/, [{ code: "500-0000", name: "Test Sales", type: "REVENUE" }]],
  [/FROM ledger_journal_entries WHERE hidden = 0/, [{ accountCode: "500-0000", sourceId: "inv-1", debitSen: 0, creditSen: 100000, postedAt: "2026-11-10", sourceType: "invoice" }]],
];

for (const line of ["all", "sofa", "bedframe"]) {
  test(`/pl-trend line=${line}: each question once`, async () => {
    const { body, seen } = await get(`/pl-trend?months=3&anchor=2026-11&line=${line}`);
    assert.equal(body.data.cols.length, 3);
    assert.ok(seen.length > 0);
    assert.deepEqual(repeated(seen), []);
  });
}

test("/stock-summary: each question once", async () => {
  const { seen } = await get("/stock-summary?period=2026-11");
  assert.ok(seen.length > 0);
  assert.deepEqual(repeated(seen), []);
});
