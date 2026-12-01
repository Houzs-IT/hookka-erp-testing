// mobile-so-revenue.test.mjs — BUG-2026-12-01-646.
// The Sales list "All" card counted Draft and On Hold orders as revenue. It now
// uses the server's Confirmed Sales rule (CS_STATUSES), as mobile Home and the
// desktop dashboards do; one status chip sums exactly the rows it lists.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CONFIRMED_SALES_STATUSES, soSummaryRevenueSen } from "../src/pages/m/lib/so-revenue.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const rows = [
  { status: "DRAFT", totalSen: 100 },
  { status: "CONFIRMED", totalSen: 1000 },
  { status: "IN_PRODUCTION", totalSen: 2000 },
  { status: "ON_HOLD", totalSen: 300 },
  { status: "PAUSED", totalSen: 400 },
  { status: "CANCELLED", totalSen: 500 },
  { status: "INVOICED", totalSen: 4000 },
];

test("All = Confirmed Sales: no Draft, On Hold, Paused or Cancelled", () => {
  assert.equal(soSummaryRevenueSen(rows, "all"), 7000);
});

test("a status chip sums exactly the rows it lists", () => {
  const drafts = rows.filter((r) => r.status === "DRAFT");
  assert.equal(soSummaryRevenueSen(drafts, "DRAFT"), 100);
  const held = rows.filter((r) => r.status === "ON_HOLD");
  assert.equal(soSummaryRevenueSen(held, "ON_HOLD"), 300);
  assert.equal(soSummaryRevenueSen([], "all"), 0);
});

test("the mobile set is the server's CS_STATUSES, and the screen uses it", () => {
  const helpers = read("src/api/routes/sales-orders/_helpers.ts");
  const block = /export const CS_STATUSES = new Set\(\[([\s\S]*?)\]\)/.exec(helpers)?.[1] ?? "";
  const server = [...block.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual([...CONFIRMED_SALES_STATUSES].sort(), server);
  assert.match(read("src/pages/m/screens/SalesScreen.tsx"), /rev: soSummaryRevenueSen\(rows, chip\)/);
});
