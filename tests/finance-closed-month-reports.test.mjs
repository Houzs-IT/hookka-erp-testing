// Stock Summary and the Cash Flow statement of a month already over are kept;
// the running month is not. Made-up figures only.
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

// A database that keeps closed_month_reports and answers the source signature.
function makeDb() {
  const state = { rows: new Map(), max: "2026-01-01T00:00:00.000Z", count: 10, posted: false, computed: 0, legs: [] };
  const rowsFor = (sql) => {
    // The ledger: what the key reads, and the legs the statement replays.
    if (/COUNT\(\*\) AS n.*FROM ledger_journal_entries/.test(sql)) return [{ n: state.legs.length, h: 0, p: state.legs.at(-1)?.postedAt ?? null }];
    if (/description FROM ledger_journal_entries WHERE hidden = 0/.test(sql)) return state.legs;
    if (/FROM chart_of_accounts/.test(sql))
      return [
        { code: "BANK", name: "Bank", type: "ASSET", specialAccountType: "SBK", parentCode: null },
        { code: "EXP", name: "Office expense", type: "EXPENSE", specialAccountType: null, parentCode: null },
      ];
    if (/FROM raw_materials/.test(sql)) return [{ id: "rm-1", itemCode: "FAB-1", itemGroup: "B.M-FABR" }];
    if (/FROM cost_ledger WHERE orgId = \? AND type IN/.test(sql))
      return [
        { type: "RM_RECEIPT", itemId: "rm-1", direction: "IN", qty: 10, unitCostSen: 500, totalCostSen: 5000, date: "2026-01-02" },
        { type: "RM_ISSUE", itemId: "rm-1", direction: "OUT", qty: 2, unitCostSen: 500, totalCostSen: 1000, date: "2026-01-05" },
      ];
    if (/sourceType = 'closing_stock'/.test(sql)) return state.posted ? [{ x: 1 }] : [];
    return [];
  };
  const prepare = (sql) => {
    let args = [];
    const all = async () => {
      if (sql.includes("FROM closed_month_reports")) return { results: state.rows.has(args[1]) ? [state.rows.get(args[1])] : [] };
      if (sql.includes("information_schema")) return { results: [{ tableName: "cost_ledger", columnName: "created_at" }] };
      if (sql.includes("AS t,")) return { results: [{ t: state.max, n: state.count }] };
      if (/FROM cost_ledger WHERE orgId = \? AND type IN/.test(sql)) state.computed++;
      return { results: rowsFor(sql) };
    };
    const stmt = {
      bind(...a) { args = a; return stmt; },
      all,
      async first() { return (await all()).results[0] ?? null; },
      async run() {
        if (sql.includes("INSERT INTO closed_month_reports")) {
          const [, cacheKey, data, builtFrom, builtAt, sourceRows] = args;
          state.rows.set(cacheKey, { data, builtFrom, builtAt, sourceRows });
        }
        if (/DELETE FROM closed_month_reports/.test(sql)) {
          const prefix = /cache_key LIKE \?/.test(sql) ? args[1].slice(0, -1) : "";
          for (const k of [...state.rows.keys()]) if (k.startsWith(prefix)) state.rows.delete(k);
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  };
  const db = { prepare, batch: async (stmts) => Promise.all(stmts.map((s) => s.all())), exec: async () => {} };
  return { db, state };
}

async function call(db, path, method = "GET", body) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "user-1");
    await next();
  });
  parent.route("/api/accounting", accountingApp);
  const res = await parent.request(`/api/accounting${path}`, { method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) }, {});
  return { status: res.status, body: await res.json() };
}

for (const route of ["/stock-summary", "/cashflow-statement"]) {
  test(`${route}: a month over is computed once, and the stored answer equals it`, async () => {
    const { db, state } = makeDb();
    const first = await call(db, `${route}?period=2026-01`);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(state.rows.size, 1);
    const built = state.computed;
    const second = await call(db, `${route}?period=2026-01`);
    assert.deepEqual(second.body, first.body);
    assert.equal(state.computed, built, "read, not recomputed");
  });

  test(`${route}: the running month is never stored`, async () => {
    const { db, state } = makeDb();
    const now = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 7);
    await call(db, `${route}?period=${now}`);
    assert.equal(state.rows.size, 0);
  });
}

test("a write to a source table rebuilds the stored month before answering", async () => {
  const { db, state } = makeDb();
  const before = await call(db, "/stock-summary?period=2026-01");
  state.posted = true; // a posting made later, seen only through the source signature
  state.max = new Date(Date.now() + 60_000).toISOString();
  const after = await call(db, "/stock-summary?period=2026-01");
  assert.equal(before.body.data.posted, false);
  assert.equal(after.body.data.posted, true);
});

test("a journal posted into a stored month is in the next statement", async () => {
  const { db, state } = makeDb();
  const before = await call(db, "/cashflow-statement?period=2026-01");
  // Posting adds ledger rows only: the source signature stays as it was.
  const leg = { sourceType: "manual", sourceId: "jv-1", postedAt: "2026-01-10", description: "" };
  state.legs.push({ ...leg, accountCode: "EXP", debitSen: 700, creditSen: 0 }, { ...leg, accountCode: "BANK", debitSen: 0, creditSen: 700 });
  const after = await call(db, "/cashflow-statement?period=2026-01");
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.doesNotMatch(JSON.stringify(before.body), /Office expense/);
  assert.match(JSON.stringify(after.body), /Office expense/);
  assert.equal(state.rows.size, 1, "the older copy is gone");
});

test("a change to a report setting drops the stored months", async () => {
  const { db, state } = makeDb();
  await call(db, "/stock-summary?period=2026-01");
  assert.equal(state.rows.size, 1);
  const res = await call(db, "/cashflow/map", "PUT", {});
  assert.ok(res.status < 400, `${res.status} ${JSON.stringify(res.body)}`);
  assert.equal(state.rows.size, 0);
});

test("Edit Layout of the Cash Flow statement stays live", async () => {
  const { db, state } = makeDb();
  await call(db, "/cashflow-statement?period=2026-01&editable=1");
  assert.equal(state.rows.size, 0);
});
