// ---------------------------------------------------------------------------
// report-right-period.test.mjs — a finance report never shows one choice's
// figures as another's, never says "Loading" for ever, and dates a stored copy.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { withSnapshot } from "../src/api/lib/snapshot.ts";
import { freshnessOf } from "../src/pages/m/screens/finance/fin-freshness.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const page = read("src/pages/accounting/index.tsx");
const fn = (name) => {
  const a = page.indexOf(`function ${name}(`);
  assert.ok(a >= 0, name);
  return page.slice(a, page.indexOf("\nfunction ", a + 10));
};

const loader = () => import("../src/lib/report-loader.ts");
const tick = () => new Promise((r) => setImmediate(r));
async function answers(t, reply) {
  const { loadReport } = await loader();
  t.mock.method(globalThis, "fetch", reply);
  const seen = [];
  const cancel = loadReport("/x", (e) => seen.push(e));
  await tick();
  return { seen, cancel };
}
const ok = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });

test("no answer, an unreadable page and a refusal each end in a reason", async (t) => {
  const late = await answers(t, async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); });
  assert.deepEqual(late.seen, [{ type: "error", message: "That took too long. Please try again." }]);
  const html = await answers(t, async () => new Response("<html>", { status: 503 }));
  assert.deepEqual(html.seen, [{ type: "error", message: "Something went wrong on our side. Please try again in a moment." }]);
  const no = await answers(t, ok({ success: false, error: "No access" }, 403));
  assert.deepEqual(no.seen, [{ type: "error", message: "No access" }]);
});

test("after 8 seconds it says it is still working, and a cancelled choice is never answered", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let give;
  const r = await answers(t, () => new Promise((res) => { give = res; }));
  t.mock.timers.tick(8_000);
  assert.deepEqual(r.seen, [{ type: "slow" }]);
  r.cancel();
  give(new Response(JSON.stringify({ success: true, data: { old: 1 } })));
  await tick();
  assert.equal(r.seen.length, 1);
});

test("a copy being rebuilt is asked for three more times, then says it is behind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r = await answers(t, ok({ success: true, data: { v: 1 }, stale: { builtFrom: null, sourceMax: null }, builtAt: "2026-12-25T06:32:00.000Z" }));
  for (const wait of [10_000, 10_000, 15_000]) { t.mock.timers.tick(wait); await tick(); await tick(); }
  assert.deepEqual(r.seen.map((e) => [e.updating, e.behind]), [[true, false], [true, false], [true, false], [false, true]]);
  assert.equal(r.seen[0].builtAt, "2026-12-25T06:32:00.000Z");
  const { reportStamp } = await loader();
  assert.equal(reportStamp(r.seen[0].builtAt), "25 Dec, 14:32");
});

test("a stored copy, fresh or old, comes with the time it was built", async () => {
  const builtAt = "2026-12-20T01:00:00.000Z";
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return sql.includes("SELECT * FROM") ? { data: { v: 1 }, builtFrom: "2030-01-01T00:00:00.000Z", builtAt, refreshCount: 1 } : null; },
        async all() {
          if (sql.includes("information_schema")) return { results: [{ tableName: "t", columnName: "updated_at" }] };
          return { results: [{ t: "2020-01-01T00:00:00.000Z" }] };
        },
        async run() { return {}; },
      };
    },
  };
  const got = [];
  await withSnapshot(db, { tableName: "s", sourceTables: ["t"] }, "o", async () => ({ v: 2 }), "k", undefined, { onCopy: (at) => got.push(at) });
  assert.deepEqual(got, [builtAt]);
  const api = read("src/api/routes/accounting.ts");
  assert.equal(api.match(/onCopy: \(at\) =>/g)?.length, 3, "report views, Overview and Financial Dashboard");
});

test("the phone dates the figures from the server's build time, not from when it received them", () => {
  const nowMs = Date.parse("2026-12-25T08:00:00.000Z");
  const f = freshnessOf({ hasData: true, fetchedAt: nowMs, builtAt: "2026-12-20T01:00:00.000Z", stale: null, updating: false, refreshFailed: false, nowMs });
  assert.equal(f.text, "Updated 20 Dec, 09:00");
});

test("no desktop report tab swallows a failed load", () => {
  for (const name of ["CostStructureTab", "CostExpenseClassesTab", "MonthlyTrendTab", "MonthlyPlTab", "PLStatementTab", "StockSummaryTab", "GeneralLedgerTab"]) {
    const src = fn(name);
    assert.match(src, /useReport</, name);
    assert.match(src, /<ReportNotice/, name);
  }
});

test("the P&L statement shows its figures under their own period, with no export until they match", () => {
  const src = fn("PLStatementTab");
  assert.match(src, /periodLabel\(onScreen\.period, today\)\}`, data\?\.fyLabel/);
  assert.match(src, /report\.current && rows\.length > 0 && <DownloadMenu/);
  assert.match(fn("CostStructureTab"), /const fileBase = `CostStructure-\$\{line\}-\$\{\(data\?\.fyLabel/);
});

test("Group P&L gives no figure for a company that did not load, and no total", () => {
  assert.doesNotMatch(page, /netProfitSen: 0, equitySen: 0/);
  assert.match(page, /const totalNet = failed \? null :/);
});
