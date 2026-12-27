// BUG-2026-12-28-022552: the P&L's year column was paired with the sales accounts by position.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const api = readFileSync("src/api/routes/accounting.ts", "utf8").replace(/\r\n/g, "\n");
const from = api.indexOf("function buildPnlRows(");
const buildPnlRows = new Function(`${ts.transpile(api.slice(from, api.indexOf("\n}\n", from) + 3))}\nreturn buildPnlRows;`)();

const sum = (l) => l.reduce((s, x) => s + x.amountSen, 0);
const acc = (code, name, amountSen, more = {}) => ({ code, name, amountSen, ...more });
/** A window whose totals follow from its lines. */
function win({ rev = [], rm = [], labour = [], overhead = [], other = [], expense = [] }) {
  const w = { revLines: rev, rmGroups: rm, labourLines: labour, overheadLines: overhead, otherIncomeLines: other, expenseLines: expense, carriageSen: 0, sstSen: 0, wipOpen: 0, wipClose: 0, fgOpen: 0, fgClose: 0 };
  w.netSalesSen = sum(rev); w.labourSen = sum(labour); w.overheadSen = sum(overhead); w.otherIncomeSen = sum(other); w.expenseSen = sum(expense);
  w.rmConsumedSen = rm.reduce((s, x) => s + x.openingSen + x.purchasesSen - x.closingSen, 0);
  w.manufacturingSen = w.rmConsumedSen + w.labourSen + w.overheadSen; w.cogsSen = w.manufacturingSen;
  w.grossProfitSen = w.netSalesSen - w.cogsSen; w.netProfitSen = w.grossProfitSen + w.otherIncomeSen - w.expenseSen;
  return w;
}
const rm = (group, purchasesSen) => ({ group, description: `Material ${group}`, openingSen: 0, purchasesSen, closingSen: 0 });

// The month knows its accounts in another order than the year, and not all of them.
const month = win({
  rev: [acc("520", "Discount", -21), acc("500", "Beds", 220), acc("503", "Accessories", 13), acc("502", "Sofas", 280)],
  rm: [rm("G2", 30)], labour: [acc("750", "Wages", 40)], overhead: [acc("781", "Rent", 12, { estSen: 5, estFrom: "2026-11" })],
  expense: [acc("901", "Power", 9, { salary: false })],
});
const year = win({
  rev: [acc("500", "Beds", 918), acc("503", "Accessories", 52), acc("502", "Sofas", 919), acc("520", "Discount", -40), acc("510", "Returns", -20), acc("599", "Never used", 0)],
  rm: [rm("G1", 70), rm("G2", 90)], labour: [acc("751", "Overtime", 7), acc("750", "Wages", 160)], overhead: [acc("780", "Repairs", 6, { estSen: 3, estFrom: "2026-10" }), acc("781", "Rent", 48)],
  other: [acc("800", "Scrap sold", 4)], expense: [acc("905", "Office pay", 33, { salary: true }), acc("901", "Power", 27, { salary: false }), acc("902", "Travel", 8, { salary: false })],
});
const rows = buildPnlRows(month, year);
const row = (label, all = rows) => all.find((r) => r.label === label);

test("every account stands beside its own year amount, in the year's order", () => {
  const sales = rows.slice(1, rows.findIndex((r) => r.kind === "gap"));
  assert.deepEqual(sales.map((r) => [r.label, r.periodSen, r.ytdSen]), [["Beds", 220, 918], ["Accessories", 13, 52], ["Sofas", 280, 919], ["Discount", -21, -40], ["Returns", 0, -20]]);
});

test("an account of the year without an amount in the month has its line, without the year's estimate mark", () => {
  for (const [label, ytd] of [["Overtime", 7], ["Repairs", 6], ["Scrap sold", 4], ["Office pay", 33], ["Travel", 8], ["Material G1", 70]]) {
    assert.deepEqual([row(label)?.periodSen, row(label)?.ytdSen], [0, ytd], label);
  }
  assert.equal(row("Repairs").estSen, undefined);
  assert.equal(row("Rent").estSen, 5);
  assert.equal(row("Never used"), undefined);
  assert.ok(rows.indexOf(row("Material G1")) < rows.indexOf(row("Material G2")), "materials keep their order");
});

test("the lines of both columns add up to the group they stand in", () => {
  for (const k of ["periodSen", "ytdSen"]) for (const g of rows.filter((r) => r.kind === "group" && r.label !== "RAW MATERIALS" && r.label !== "COST OF GOODS SOLD")) {
    let add = 0;
    for (const r of rows.slice(rows.indexOf(g) + 1)) {
      if (r.depth <= g.depth) break;
      if (r.depth === g.depth + 1) add += r[k];
    }
    assert.equal(add, g[k], `${g.label} ${k}`);
  }
});

test("a month's own amounts and totals are the same as without the year", () => {
  const pick = (all) => all.filter((r) => r.kind !== "gap" && r.periodSen !== 0).map((r) => `${r.label} ${r.periodSen}`).sort();
  assert.deepEqual(pick(rows), pick(buildPnlRows(month, month)));
});
