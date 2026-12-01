// mobile-po-progress.test.mjs — BUG-2026-12-01-644.
// SO-2611-247's production order stayed PENDING while 6 of 8 departments were
// done (at Upholstery, 70%). Desktop showed "UPHOLSTERY 70%"; mobile showed
// nothing because it only showed department and % for status IN_PROGRESS.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { poCurrentDept, poProgressPct } from "../src/pages/m/lib/po-progress.ts";
import { productionLabel } from "../src/pages/m/lib/so-detail.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const fmtDate = (d) => d;

test("a PENDING PO with progress shows its department and % (the bug row)", () => {
  assert.equal(poCurrentDept("PENDING", "UPHOLSTERY"), "UPHOLSTERY");
  assert.equal(poProgressPct("PENDING", 70), 70);
  assert.equal(
    productionLabel({ status: "PENDING", currentDepartment: "UPHOLSTERY", progress: 70 }, fmtDate),
    "In production — Upholstery",
  );
});

test("IN_PROGRESS behaves as before", () => {
  assert.equal(poCurrentDept("IN_PROGRESS", "FABRIC_CUTTING"), "FABRIC CUTTING");
  assert.equal(poProgressPct("IN_PROGRESS", 0), 0);
  assert.equal(poProgressPct("IN_PROGRESS", "45"), 45);
});

test("nothing to show: not started, finished, or no data", () => {
  assert.equal(poProgressPct("PENDING", 0), null);
  assert.equal(poProgressPct("PENDING", null), null);
  assert.equal(productionLabel({ status: "PENDING" }, fmtDate), "Not started");
  assert.equal(productionLabel({ status: "PENDING", currentDepartment: "FABRIC_CUTTING", progress: 0 }, fmtDate), "Not started");
  assert.equal(poCurrentDept("COMPLETED", "PACKING"), "");
  assert.equal(poProgressPct("COMPLETED", 100), null);
  assert.equal(poCurrentDept("CANCELLED", "PACKING"), "");
  assert.equal(poCurrentDept("PENDING", ""), "");
});

test("the SO detail uses the shared rule, not a status === IN_PROGRESS check", () => {
  const src = read("src/pages/m/screens/SalesOrderDetail.tsx");
  assert.match(src, /const dept = poCurrentDept\(st, str\(p, "currentDepartment"\)\);/);
  assert.match(src, /const pct = poProgressPct\(st, p\.progress\);/);
  assert.doesNotMatch(src, /st === "IN_PROGRESS" && (dept|p\.progress)/);
  // Desktop's rule this copies: Current Dept for every PO that is not COMPLETED.
  assert.match(read("src/pages/sales/detail.tsx"), /po\.status === "COMPLETED" \? "Done" : \(po\.currentDepartment/);
});
