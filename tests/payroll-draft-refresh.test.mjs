// Owner 2026-12-04: payroll and My Pay computed once a night and identical.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openPayrollPeriods, refreshDraftPayslips } from "../src/api/routes/payslips.ts";

test("open periods are the previous and current Malaysia month", () => {
  assert.deepEqual(openPayrollPeriods(new Date("2026-12-04T05:00:00Z")), ["2026-11", "2026-12"]);
  // 1 Jan 03:00 MYT is still 31 Dec in UTC — the Malaysia month wins.
  assert.deepEqual(openPayrollPeriods(new Date("2026-12-31T19:00:00Z")), ["2026-12", "2027-01"]);
  assert.deepEqual(openPayrollPeriods(new Date("2027-01-15T00:00:00Z")), ["2026-12", "2027-01"]);
});

test("an approved month is locked: no regenerate runs", async () => {
  const seen = [];
  const db = {
    prepare(sql) {
      seen.push(sql);
      return { bind: (...periods) => ({ all: async () => ({ results: periods.map((period) => ({ period, c: 3 })) }) }) };
    },
  };
  const c = { var: { DB: db } };
  const out = await refreshDraftPayslips(c, new Date("2026-12-04T05:00:00Z"));
  assert.deepEqual(out, [{ period: "2026-11", outcome: "locked" }, { period: "2026-12", outcome: "locked" }]);
  assert.ok(seen.every((q) => /status != 'DRAFT'/.test(q)), "only the lock check ran");
  const one = await refreshDraftPayslips(c, new Date("2026-12-04T05:00:00Z"), "current");
  assert.deepEqual(one.map((r) => r.period), ["2026-12"]);
});

test("cron endpoint is CRON_SECRET-gated and the workflow calls it per month", () => {
  const w = readFileSync("src/api/worker.ts", "utf8");
  const i = w.indexOf('app.post("/api/internal/payroll-draft-refresh"');
  assert.ok(i > 0);
  const block = w.slice(i, i + 900);
  assert.match(block, /CRON_SECRET/);
  assert.match(block, /constantTimeEqual\(given, expected\)/);
  const wf = readFileSync(".github/workflows/payroll-draft-refresh.yml", "utf8");
  assert.match(wf, /cron: '0 19 \* \* \*'/);
  assert.match(wf, /for which in previous current/);
});

test("My Pay shows the stored payslip for the current month once it exists, with its KPI line", () => {
  const pay = readFileSync("src/pages/worker/pay.tsx", "utf8");
  assert.match(pay, /isCurrent && !slip\s*\?\s*liveMonthCard/);
  const route = readFileSync("src/api/routes/worker.ts", "utf8");
  assert.match(route, /piece_wages_sen,\s*kpi_allowance_sen\s*FROM payslips/);
  assert.match(route, /"kpi-allowance": \(\) => ensureKpiAllowanceColumn\(db\)/);
});
