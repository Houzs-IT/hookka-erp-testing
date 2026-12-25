// ---------------------------------------------------------------------------
// pl-failed-read-not-stored.test.mjs — a read that decides the figures and
// fails once (a lost connection) must fail the report: no figure guessed from
// a default, and nothing kept in the stored copy. Only a table or column that
// does not exist yet counts as "not set".
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: accountingApp } = await import(pathToFileURL(resolve("src/api/routes/accounting.ts")).href);

// Every read answers empty; `fail` throws `error` for the statement it matches.
function makeDb(fail, error, seen) {
  const stmt = (sql) => {
    let args = [];
    const go = async (empty) => {
      seen.sql.push(sql);
      if (fail?.(sql, args)) { seen.failed += 1; throw error(); }
      return empty;
    };
    const s = {
      bind(...a) { args = a; return s; },
      first: () => go(null),
      all: () => go({ results: [] }),
      run: () => go({ meta: { changes: 0 } }),
    };
    return s;
  };
  return { prepare: stmt, batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

async function statement(fail, error) {
  const seen = { sql: [], failed: 0 };
  const db = makeDb(fail, error, seen);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "u1"); await next(); });
  app.onError((e, c) => c.json({ success: false, error: String(e.message) }, 500));
  app.route("/", accountingApp);
  const res = await app.request("/pl-statement?period=2026-10&line=sofa");
  return { status: res.status, failed: seen.failed, stored: seen.sql.some((s) => /INSERT[\s\S]*accounting_report_snapshot/i.test(s)) };
}

const lost = () => Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" });
const noTable = () => Object.assign(new Error('relation "x" does not exist'), { code: "42P01" });
const kv = (key) => (sql, args) => /kv_config/.test(sql) && (sql.includes(`'${key}'`) || args.includes(key));

const READS = {
  "raw material valuation mode": kv("rm_valuation_mode"),
  "finished goods valuation mode": kv("fg_valuation_mode"),
  "material opening date": kv("material_opening_date"),
  "P&L section map": kv("pnl_section_map"),
  "stock account map": kv("coa_stock_map"),
  "account aliases": (sql) => /FROM account_aliases/.test(sql),
  "document dates": (sql) => / AS rno, /.test(sql),
  "invoice lines for the sofa / bedframe split": (sql) => /SELECT invoiceId, productCode, totalSen FROM invoice_items/.test(sql),
};

test("with every read answering, the statement is built and stored", async () => {
  const r = await statement(null, lost);
  assert.deepEqual([r.status, r.stored], [200, true]);
});

for (const [name, fail] of Object.entries(READS)) {
  test(`${name}: a lost connection fails the report and stores nothing`, async () => {
    const r = await statement(fail, lost);
    assert.ok(r.failed > 0, "the read was made");
    assert.notEqual(r.status, 200);
    assert.equal(r.stored, false);
  });
  test(`${name}: a table that does not exist yet is still "not set"`, async () => {
    const r = await statement(fail, noTable);
    assert.equal(r.status, 200);
  });
}
