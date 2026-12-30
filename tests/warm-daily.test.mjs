// POST /api/internal/warm-daily and its nightly workflow (REFRESH-CADENCE,
// owner 2026-12-26).
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { warmDaily, warmDailyPaths } = await import(pathToFileURL(resolve("src/api/lib/warm-daily.ts")).href);
const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("the endpoint checks x-cron-secret before doing anything", () => {
  const worker = read("src/api/worker.ts");
  const i = worker.indexOf('app.post("/api/internal/warm-daily"');
  assert.ok(i > 0);
  const job = worker.slice(i, worker.indexOf("\n});\n", i));
  assert.match(job, /c\.env\.CRON_SECRET/);
  assert.match(job, /c\.req\.header\("x-cron-secret"\)/);
  assert.match(job, /constantTimeEqual\(given, expected\)/);
  assert.ok(job.indexOf("constantTimeEqual") < job.indexOf("warmDaily("));
});

test("the workflow: 02:15 MYT, the shared secret, prod or staging, one at a time", () => {
  const yml = read(".github/workflows/warm-daily.yml");
  assert.match(yml, /cron: '15 18 \* \* \*'/);
  assert.match(yml, /workflow_dispatch:[\s\S]*- prod\n\s+- staging/);
  assert.match(yml, /group: warm-daily/);
  assert.match(yml, /timeout-minutes: 10/);
  assert.match(yml, /x-cron-secret: \$CRON_SECRET/);
  assert.match(yml, /secrets\.CRON_SECRET/);
  assert.match(yml, /\/api\/internal\/warm-daily/);
});

test("the list: six views, two closed months of two reports, pl-trend and AR aging", () => {
  const names = warmDailyPaths("2027-01").map(([n]) => n);
  assert.deepEqual(names, [
    "pl-statement", "pl", "pl-monthly", "cost-structure", "cashflow-forecast", "bs-forecast",
    "stock-summary 2026-12", "stock-summary 2026-11",
    "cashflow-statement 2026-12", "cashflow-statement 2026-11",
    "pl-trend", "ar-aging",
  ]);
});

test("one failing item is listed and the rest still run", async () => {
  const db = { prepare: () => { const s = { bind: () => s, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ meta: {} }) }; return s; } };
  const out = await warmDaily(db, {}, "hookka", [
    ["missing", "/accounting/no-such-report"],
    ["ar-aging", "/invoices/aging"],
  ]);
  assert.deepEqual(out.failed.map((f) => f.name), ["missing"]);
  assert.deepEqual(out.warmed.map((w) => w.name), ["ar-aging"]);
  assert.equal(typeof out.warmed[0].ms, "number");
});

test("every item answers on an empty database and stores its copy", async () => {
  const stored = [];
  const db = {
    prepare(sql) {
      let args = [];
      const s = {
        bind(...a) { args = a; return s; },
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => {
          const m = /INSERT INTO (closed_month_reports|accounting_report_snapshot)/.exec(sql);
          if (m) stored.push(args[1]);
          return { meta: {} };
        },
      };
      return s;
    },
  };
  const out = await warmDaily(db, {}, "hookka");
  assert.deepEqual(out.failed, []);
  for (const part of [":pl-statement:", ":pl:", ":pl-monthly:", ":cost-structure:", ":cashflow-forecast:", ":bs-forecast:", "ar-aging:", "stock-summary:", "cashflow-statement:", "pl-trend-month-all:"]) {
    assert.ok(stored.some((k) => k.includes(part)), part);
  }
});

test("warm-daily splits: endpoint honours only=, the cron sends one target per call", () => {
  const w = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  assert.ok(w.includes('only.some((o) => name.startsWith(o))'), "endpoint filters by only");
  const yml = readFileSync(new URL("../.github/workflows/warm-daily.yml", import.meta.url), "utf8");
  assert.ok(yml.includes('for target in'), "cron loops targets");
  assert.ok(yml.includes('erp.hookka.com/api/internal/warm-daily'), "prod URL is the custom domain");
});
