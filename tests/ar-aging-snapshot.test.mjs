// GET /api/invoices/aging is kept as a stored copy (REFRESH-CADENCE, owner
// 2026-12-26). Made-up figures only.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: invoicesApp } = await import(pathToFileURL(resolve("src/api/routes/invoices.ts")).href);
const source = readFileSync("src/api/routes/invoices.ts", "utf8").replace(/\r\n/g, "\n");

const DAY = 86_400_000;
const due = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10);

function makeDb() {
  const state = { rows: new Map(), max: "2026-01-01T00:00:00.000Z", reads: 0, fail: false, paid: 0 };
  const prepare = (sql) => {
    let args = [];
    const rows = () => {
      if (sql.includes("FROM accounting_report_snapshot")) {
        const row = state.rows.get(args[1]);
        return row ? [row] : [];
      }
      if (sql.includes("information_schema")) return [{ tableName: "invoices", columnName: "updated_at" }];
      if (sql.includes("AS t")) return [{ t: state.max, n: 2 }];
      if (/SELECT customerName, totalSen, paidAmount, dueDate/.test(sql)) {
        state.reads++;
        if (state.fail) throw new Error("Connection terminated unexpectedly");
        return [
          { customerName: "A", totalSen: 10000, paidAmount: state.paid, dueDate: due(5) },
          { customerName: "B", totalSen: 50001, paidAmount: 0, dueDate: due(100) },
        ];
      }
      return [];
    };
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() { return rows()[0] ?? null; },
      async all() { return { results: rows() }; },
      async run() {
        if (sql.includes("INSERT INTO accounting_report_snapshot")) {
          const [, cacheKey, data, builtFrom, builtAt, sourceRows] = args;
          state.rows.set(cacheKey, { data, builtFrom, builtAt, sourceRows });
        }
        return { meta: { changes: 0 } };
      },
    };
    return stmt;
  };
  return { state, db: { prepare, batch: async (stmts) => Promise.all(stmts.map((x) => x.all())) } };
}

async function get(db, query = "", { role = "SUPER_ADMIN", ctx } = {}) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); if (role) c.set("userRole", role);
    await next();
  });
  app.onError((e, c) => c.json({ success: false, error: e.message }, 500));
  app.route("/", invoicesApp);
  const res = await app.request(`/aging${query}`, {}, {}, ctx);
  return { status: res.status, body: await res.json() };
}

test("computed once, then read; the figures are the computed ones", async () => {
  const { db, state } = makeDb();
  const first = await get(db);
  assert.deepEqual(first.body.data.map((r) => [r.customerName, r.current, r.days90plus, r.total]), [["B", 0, 50001, 50001], ["A", 10000, 0, 10000]]);
  const second = await get(db);
  assert.deepEqual(second.body.data, first.body.data);
  assert.equal(state.reads, 1);
});

test("each filter has its own copy, and the key names month, day and company", async () => {
  const { db, state } = makeDb();
  await get(db);
  await get(db, "?customerId=c1");
  await get(db, "?overdue=1");
  assert.equal(state.rows.size, 3);
  // The key names the Malaysia day: before 08:00 it is a day ahead of UTC.
  const day = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  for (const k of state.rows.keys()) assert.match(k, new RegExp(`^ar-aging:v1:\\d{4}-\\d{2}:${day}:.*:hookka$`));
});

test("after a payment the old copy is served once and rebuilt behind", async () => {
  const { db, state } = makeDb();
  await get(db);
  state.paid = 4000;
  state.max = new Date(Date.now() + 60_000).toISOString();
  const bg = [];
  const ctx = { waitUntil: (p) => bg.push(p), passThroughOnException() {} };
  const stale = await get(db, "", { ctx });
  assert.equal(stale.body.data[1].total, 10000);
  assert.ok(stale.body.stale, "the page is told the copy is old");
  await Promise.all(bg);
  assert.equal((await get(db)).body.data[1].total, 6000);
});

test("a failed read stores nothing, and no role reads no copy", async () => {
  const { db, state } = makeDb();
  state.fail = true;
  assert.equal((await get(db)).status, 500);
  assert.equal(state.rows.size, 0);
  state.fail = false;
  await get(db);
  assert.equal((await get(db, "", { role: null })).status, 401);
});

test("the copy is probed and rebuilt through fresh reads and watches the money tables", () => {
  assert.match(source, /const AR_AGING_SOURCE_TABLES = \["invoices", "invoice_payments", "payment_records", "credit_notes"\] as const;/);
  const i = source.indexOf('app.get("/aging"');
  const handler = source.slice(i, source.indexOf("\n});\n", i));
  assert.match(handler, /const db = freshReads\(c\.var\.DB\);/);
  assert.match(handler, /probeDb: freshReads\(c\.var\.DB\)/);
  assert.match(handler, /staleWhileRevalidate: true/);
  assert.ok(handler.indexOf("requirePermission(") < handler.indexOf("withSnapshot("));
});
