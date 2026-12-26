// pl-trend keeps a month already over and computes only the running one (owner
// 「报表每次都慢」, FIN-PERF-2). Made-up figures only.
import { readFileSync } from "node:fs";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const src = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const { default: accountingApp } = await import(src("src/api/routes/accounting.ts"));
const { withStepTiming } = await import(src("src/api/lib/step-timing.ts"));
const source = readFileSync("src/api/routes/accounting.ts", "utf8").replace(/\r\n/g, "\n");

// The running month by the same clock the route uses, and three closed ones before it.
const nowMy = new Date(Date.now() + 8 * 3_600_000);
const ymBack = (n) => new Date(Date.UTC(nowMy.getUTCFullYear(), nowMy.getUTCMonth() - n, 1)).toISOString().slice(0, 7);
const RUN = ymBack(0);

const FIXTURE = [
  [/FROM chart_of_accounts/, [
    { code: "500-0000", name: "Test Sales", type: "REVENUE" },
    { code: "900-0001", name: "Test Rent", type: "EXPENSE" },
  ]],
  [/FROM ledger_journal_entries WHERE hidden = 0/, [1, 2, 3].flatMap((n) => [
    { accountCode: "500-0000", sourceId: `inv-${n}`, debitSen: 0, creditSen: 100000 * n + n, postedAt: `${ymBack(n)}-10`, sourceType: "invoice" },
    { accountCode: "900-0001", sourceId: `jv-${n}`, debitSen: 7000 * n, creditSen: 0, postedAt: `${ymBack(n)}-12`, sourceType: "manual" },
  ])],
];

function makeDb() {
  const state = { rows: new Map(), posted: 6 };
  const prepare = (sql) => {
    let args = [];
    const rows = () => {
      if (sql.includes("FROM closed_month_reports")) {
        const row = state.rows.get(args[1]);
        return row ? [row] : [];
      }
      if (/SELECT COUNT\(\*\) AS n, COALESCE\(SUM\(hidden\)/.test(sql)) return [{ n: state.posted, h: 0, p: "p" }];
      if (sql.includes("information_schema")) return [{ tableName: "invoices", columnName: "updated_at" }];
      if (sql.includes("AS t")) return [{ t: "2026-01-01T00:00:00.000Z", n: 1 }];
      const hit = FIXTURE.find(([re]) => re.test(sql));
      return (hit ? hit[1] : []).map((r) => ({ ...r }));
    };
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() { return rows()[0] ?? null; },
      async all() { return { results: rows() }; },
      async run() {
        if (sql.includes("INSERT INTO closed_month_reports")) {
          const [, cacheKey, data, builtFrom, builtAt, sourceRows] = args;
          state.rows.set(cacheKey, { data, builtFrom, builtAt, sourceRows });
        }
        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  };
  return { state, db: { prepare, batch: async (stmts) => Promise.all(stmts.map((x) => x.all())) } };
}

async function trend(db, line = "all") {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); c.set("userId", "u1");
    await next();
  });
  app.route("/", accountingApp);
  const marks = [];
  const res = await withStepTiming(marks, async () => app.request(`/pl-trend?months=4&anchor=${RUN}&line=${line}`), { memo: true });
  assert.equal(res.status, 200);
  return { cols: (await res.json()).data.cols, windows: marks.filter((m) => m.name === "pnl-window").length };
}

test("a second call computes the running month only", async () => {
  const { db, state } = makeDb();
  const first = await trend(db);
  assert.equal(first.windows, 4);
  assert.equal(state.rows.size, 3, "the three closed months are stored");
  const second = await trend(db);
  assert.equal(second.windows, 1);
  assert.deepEqual(second.cols, first.cols);
});

test("stored months equal the inline computation to the sen, for every line", async () => {
  for (const line of ["all", "sofa", "bedframe"]) {
    const { db } = makeDb();
    await trend(db, line);
    const stored = await trend(db, line);
    // With the clock set before those months none is over: all compute inline.
    mock.timers.enable({ apis: ["Date"], now: Date.parse(`${ymBack(8)}-15T00:00:00Z`) });
    let inline;
    try {
      const other = makeDb();
      inline = await trend(other.db, line);
      assert.equal(other.state.rows.size, 0);
      assert.equal(inline.windows, 4);
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(stored.cols.slice(1), inline.cols.slice(1), line);
    if (line !== "sofa") assert.deepEqual(stored.cols.slice(1).map((c) => c.netSalesSen), [100001, 200002, 300003]);
  }
});

test("a ledger posting rebuilds the closed months; each line keeps its own copy", async () => {
  const { db, state } = makeDb();
  await trend(db, "all");
  await trend(db, "sofa");
  assert.equal(state.rows.size, 6);
  assert.equal((await trend(db, "all")).windows, 1);
  state.posted++;
  assert.equal((await trend(db, "all")).windows, 4);
});

test("the copies are cleared with the other closed reports, and built from fresh reads", () => {
  const clear = source.slice(source.indexOf("async function clearReportSnapshots("), source.indexOf("const closedReportSources"));
  assert.match(clear, /cache_key LIKE 'pl-trend-month-%'/);
  const i = source.indexOf(`app.get("/pl-trend", async (c) => {`);
  const handler = source.slice(i, source.indexOf("\n});\n", i));
  assert.match(handler, /closedReport\(c, `pl-trend-month-\$\{line\}`, ym, \(fresh\) =>/);
  assert.match(handler, /load\(sharedReads\(fresh\)\)/);
});
