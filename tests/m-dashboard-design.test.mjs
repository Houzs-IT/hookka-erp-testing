// ---------------------------------------------------------------------------
// m-dashboard-design.test.mjs — the Finance Dashboard on the phone as the
// owner's phone design draws it ("Hookka Finance Mobile"; owner 2026-10-20
// 「手机版的和我之前设计的也有不一样」 and 「做」 for the swipe back): the last
// four months that happened, a month chosen for every card by a tap, the
// Income Statement's mini chart (teal bars, the chosen one full; the forecast
// a smooth red dashed line with hollow dots), the pill against the forecast,
// the salary and cost cards' share bar, month list and tiles, the cash card's
// sections; a swipe from the left edge backs out, in the iPhone home-screen
// app only. Made-up figures.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  MOBILE_DASH_LINES, FIN_DASH_LINES, rmWhole, vsForecast, phoneDashMonths, smoothPath, cfSectionTotals, shareWidths,
  monthName, shortName, SWIPE_EDGE_PX, swipeGoesBack,
  pctPointLabel, pctLabelBelow, PCT_LABELS_ONE_ROW,
} from "../src/pages/m/screens/finance/m-finance-lib.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const dir = "src/pages/m/screens/finance/";
const scr = read(dir + "dash-data.ts") + read(dir + "DashScreen.tsx");
const sec = read(dir + "DashSections.tsx");
const shell = read(dir + "finance-shell.tsx");

test("the phone's lines: the desktop's, without Stock Movement", () => {
  assert.deepEqual(MOBILE_DASH_LINES.map((l) => l.key), FIN_DASH_LINES.map((l) => l.key).filter((k) => k !== "stockMovement"));
  assert.equal(MOBILE_DASH_LINES.length, 9);
});

test("figures in whole ringgit; the pill against the forecast, good or not", () => {
  assert.equal(rmWhole(61240000), "612,400");
  assert.equal(rmWhole(-88760000), "-887,600");
  assert.equal(rmWhole(null), "-");
  assert.deepEqual(vsForecast(61240000, 150000000, false), { text: "-887,600 vs fcst", good: false, forecast: "1,500,000" });
  assert.deepEqual(vsForecast(1000000, 1200000, true), { text: "-2,000 vs fcst", good: true, forecast: "12,000" }, "a cost under plan is good");
  assert.equal(vsForecast(1000000, null, true), null);
});

test("the months: the last four that happened, from July", () => {
  const rows = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"].map((key) => ({ key, actual: { sales: 1 } }))
    .concat([{ key: "2026-11", actual: null }]);
  assert.deepEqual(phoneDashMonths(rows).map((r) => r.key), ["2026-07", "2026-08", "2026-09", "2026-10"]);
});

test("the smooth line, the cash sections, the share bar", () => {
  assert.equal(smoothPath([[0, 10], [25, 0]]), "M0,10 C10,10 15,0 25,0");
  assert.equal(smoothPath([]), "");
  // In the statement's order and in words, whatever order the lines come in; nothing-net sections out.
  assert.deepEqual(cfSectionTotals([
    { section: "CAPEX", value: -50 }, { section: "RAW MATERIALS", value: -300 },
    { section: "REVENUE_COLLECTION", value: 500 }, { section: "REVENUE COLLECTION", value: 100 },
    { section: "OTHER THING", value: 7 }, { section: "TRADE FINANCE", value: 0 },
  ]), [
    { name: "Revenue collection", value: 600 }, { name: "Raw materials", value: -300 },
    { name: "Capex", value: -50 }, { name: "Other thing", value: 7 },
  ]);
  assert.deepEqual(shareWidths([30, null, 70]), [30, 0, 70]);
  assert.deepEqual(shareWidths([0, -5]), [0, 0]);
});

test("one month for every card, chosen by a tap; the latest at first", () => {
  // Batch 3: the prototype's period chips and bars choose the month for every card.
  assert.match(scr, /: phoneDashMonths\(rows\);/);
  assert.match(scr, /const at = pick === null \? -1 : periods\.findIndex\(\(p\) => p\.key === pick\);\s+const sel = at >= 0 \? at : periods\.length - 1;/);
  assert.match(scr, /<IncomeCard months=\{periods\} sel=\{sel\} onSel=\{setPick\}/);
  assert.match(scr, /<SalaryCard title="Production Salary" months=\{periods\} sel=\{sel\}/);
  assert.match(scr, /<CashFlowCard month=\{last\}/);
  assert.match(scr, /<BalanceSheetCard month=\{last\}/);
  assert.match(scr, /<RatiosCard month=\{last\} \/>/);
});

test("the design's look (Batch 3 prototype): kit cards, bars with the forecast tick, share bar, tiles", () => {
  assert.match(sec, /from "\.\/fin-kit"/, "the shared Finance kit draws every card");
  assert.match(sec, /barGeometry\(/, "bars scaled the prototype's way, the forecast as a dashed tick");
  assert.match(sec, /const widths = shareWidths\(m\.byDept\.map\(\(d\) => d\.amount\)\);/, "the departments' share bar");
  assert.match(sec, /tile\("RM per head", rm\(per\(head\)\)\)/);
  assert.match(sec, /tile\("RM per unit", rm\(per\(units\)\)\)/);
  assert.match(sec, /Units completed run high \(double-counted batches\), so RM \/ unit runs low\. RM \/ head is unaffected\./, "the repo's warning stays");
});

test("month names: in words, no symbol while running", () => {
  assert.equal(monthName({ key: "2026-10", partial: true }), "Oct 2026");
  assert.equal(shortName({ key: "2026-09", partial: false }), "Sep", "the design's Sep, not en-GB Sept");
});

test("swipe back: from the left edge, past 30% of the width, in the iPhone home-screen app only", () => {
  assert.equal(SWIPE_EDGE_PX, 28);
  assert.equal(swipeGoesBack(121, 400), true);
  assert.equal(swipeGoesBack(120, 400), false);
  assert.match(shell, /\(navigator as Navigator & \{ standalone\?: boolean \}\)\.standalone === true/);
  assert.match(shell, /if \(!enabled\) return <>\{children\}<\/>;/);
  assert.match(shell, /if \(e\.clientX - box\.left > SWIPE_EDGE_PX\) return;/);
  assert.match(shell, /transition: dragging \? "none" : "transform \.22s cubic-bezier\(\.2,\.8,\.2,1\)"/);
  assert.match(read(dir + "FinanceRoute.tsx"), /return <SwipeBack onBack=\{back\}>\{render\(back\)\}<\/SwipeBack>;/);
  assert.match(read(dir + "FinanceRoute.tsx"), /const back = useBack\(toMenu\);/);
});

test("a percentage chart's point carries its figure on the phone (owner 2026-10-20)", () => {
  assert.equal(pctPointLabel(46.84), "46.8%");
  assert.equal(pctPointLabel(0), "0.0%");
  assert.equal(pctPointLabel(-2.5), "(2.5%)");
  assert.equal(pctPointLabel(null), "", "a month without sales has no point, so no label");
  assert.equal(pctPointLabel(Number.NaN), "");
});

test("twelve months on a phone: every other label drops under its point; six or fewer stay in one row", () => {
  assert.equal(PCT_LABELS_ONE_ROW, 6);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => pctLabelBelow(i, 6)), [false, false, false, false, false, false]);
  assert.deepEqual([0, 1, 2, 3].map((i) => pctLabelBelow(i, 12)), [false, true, false, true]);
  assert.equal(pctLabelBelow(11, 12), true);
  assert.equal(pctLabelBelow(0, 3), false);
});
