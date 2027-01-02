// The daily report's Price Checks used to stop at 200 or 2,000 lines (BUG-2027-01-02-184100). The KPI compares a month's
// first and last saved report, so the month the count became whole must not read as new problems.
import { test } from "node:test";
import assert from "node:assert/strict";
import { exceptionsCleared } from "../src/api/lib/kpi-metrics.ts";

const day = (d, total, pricingIssues, whole) => ({
  day: d, payload: { counts: { total, pricingIssues }, ...(whole ? { pricingCountsAll: true } : {}) },
});
const score = (...rows) =>
  exceptionsCleared({ var: { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: rows }) }) }) } } }, "2027-01");

test("the month Price Checks began counting every line: both days leave them out", async () => {
  // 100 other problems fell to 40; Price Checks went 200 (cut) to 900 (whole).
  const r = await score(day("2027-01-01", 300, 200), day("2027-01-31", 940, 900, true));
  assert.equal(r.actual, 60);
  assert.match(r.detail, /^100 open at the start, 40 at the end/);
});

test("both days count the same way: Price Checks are part of the score", async () => {
  assert.equal((await score(day("2027-02-01", 1000, 900, true), day("2027-02-20", 500, 400, true))).actual, 50);
  assert.equal((await score(day("2026-12-10", 300, 200), day("2026-12-31", 150, 50))).actual, 50);
});
