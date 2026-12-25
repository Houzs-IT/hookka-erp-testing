// BUG-2026-12-25-955: a failed bulk PDF said nothing. Also the three lists no
// longer download the status-change history, which no page showed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const sales = read("src/pages/sales/index.tsx");
const consignment = read("src/pages/consignment/index.tsx");
const between = (src, from, to) => {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  assert.ok(a >= 0 && b > a, `${from} ... ${to} not found`);
  return src.slice(a, b);
};

test("the lists no longer download the status-change history", () => {
  for (const src of [sales, consignment]) {
    assert.doesNotMatch(src, /status-changes|statusChangesResp|SOStatusChangeEntry/);
  }
});

test("a failed bulk PDF on the sales lists says so", () => {
  assert.match(between(sales, "const downloadSelectedPdf", "setDownloadingPdf(false)"), /toast\.error\(/);
});

test("a failed bulk print on the consignment list says so", () => {
  assert.match(between(consignment, "setBulkPrinting(true)", "setBulkPrinting(false)"), /toast\.error\(/);
});
