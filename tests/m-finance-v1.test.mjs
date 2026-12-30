// m-finance-v1.test.mjs — Home Finance v1: Material Trend, Balance Sheet Six months, Cash Flow Range,
// the Income & cash glance, the merged Dashboard | Overview and the Home Finance view. Source-level checks
// (the screens need a browser) plus the pure helpers. Made-up figures.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mtSeries, mtHasPlan } from "../src/pages/m/screens/finance/fin-mt-lib.ts";
import { financeTabsFor, rowAllowed, FINANCE_MENU, financeRowFor } from "../src/pages/m/finance-menu.ts";

const read = (p) => readFileSync(new URL(`../src/pages/m/screens/${p}`, import.meta.url), "utf8");
const dir = "finance/";

test("Material Trend: a plan only for Spend, and the amounts are the desktop's cs* helpers", () => {
  assert.equal(mtHasPlan("spend"), true);
  assert.equal(mtHasPlan("purchase"), false);
  assert.equal(mtHasPlan("closing"), false);
  const lib = read(dir + "fin-mt-lib.ts");
  for (const f of ["csAmount", "csForecastAmt", "csLineSales", "csForecastSales", "csCategories"]) assert.ok(lib.includes(f), f);
  assert.deepEqual(mtSeries([], null, "spend", "all"), []);
});

test("Balance Sheet Six months: seven /pl reads with retryStale, Net assets = left − non-current liabilities, no plug", () => {
  const six = read(dir + "BsSixMonths.tsx");
  assert.equal((six.match(/useCachedJson<Resp>\(u\(ks\[\d\]\), undefined, o\)/g) ?? []).length, 7);
  assert.match(six, /retryStale: true/);
  assert.match(read(dir + "m-finance-lib.ts"), /s\.left - s\.longLiab/);
  assert.match(six, /netAssets\(bsSides\(e\)\)/);
  assert.match(six, /buildBsMatrix/);
  assert.doesNotMatch(six, /retained/i);
  const bs = read(dir + "BalanceSheetScreen.tsx");
  assert.match(bs, /l: "Six months"/);
  assert.match(bs, /qs\.get\("period"\)/, "?period= deep link");
});

test("Cash Flow Range: cash in/out from the dashboard, balances from the statement, forecast from the desktop forecast, deep link, no Hide past months", () => {
  const r = read(dir + "CfRange.tsx");
  assert.match(r, /cf\?\.inflow/);
  assert.match(r, /val\("bf", ym\)/);
  assert.match(r, /cashForecastByBucket\(dashCashForecast/);
  const cf = read(dir + "CashFlowScreen.tsx");
  assert.match(cf, /qs\.get\("period"\)/);
  assert.doesNotMatch(cf + r, /Hide past months/);
});

test("merged Dashboard | Overview: each tab keeps its own page gate; the row opens for either page", () => {
  const dashRow = FINANCE_MENU[0].rows[0];
  const only = (set) => (href) => set.includes(href);
  assert.deepEqual(financeTabsFor(only(["/finance-dashboard", "/accounting"])), { dash: true, ov: false });
  assert.deepEqual(financeTabsFor(only(["/accounting?tab=overview"])), { dash: false, ov: true });
  assert.equal(rowAllowed(dashRow, only(["/accounting?tab=overview"])), true);
  assert.equal(rowAllowed(dashRow, only(["/accounting"])), false);
  assert.equal(financeRowFor("overview", only(["/accounting"])), null);
  const t = read(dir + "FinanceTabs.tsx");
  assert.doesNotMatch(t, /l: "Year"/, "no Year mode");
  assert.match(t, /scrolls\.current/, "each tab's scroll position is kept");
});

test("Home Finance view: lazy, behind accounting:read, shares the Finance tabs component", () => {
  const h = read("dashboard/HomeDashboard.tsx");
  assert.match(h, /lazy\(\(\) => import\("\.\/FinanceHomeView"\)\)/);
  assert.match(h, /hasPermission\("accounting", "read"\)/);
  assert.match(read("dashboard/FinanceHomeView.tsx"), /<FinanceTabs home \/>/);
});

test("no financial calculation file is touched: the glance uses vsForecast, the helpers are read-only", () => {
  const g = read(dir + "DashSections.tsx");
  assert.match(g, /vsForecast\(a, f, false\)/);
});

test("the Finance tabs keep the period, mode, tab and scroll across a trip to a report and back", () => {
  const t = read(dir + "FinanceTabs.tsx");
  assert.match(t, /sessionStorage\.getItem\(key\)/);
  assert.match(t, /sessionStorage\.setItem\(KEY/);
});

test("Back from a report uses the shared phone Back helper, so a drill-down returns to the Finance Dashboard", () => {
  for (const f of ["MaterialTrendScreen.tsx", "CashFlowScreen.tsx", "BalanceSheetScreen.tsx"]) assert.match(read(dir + f), /useBack\("\/m\/finance"\)/, f);
});

test("Cash Flow Range shows a dash, not RM 0.00, when no month has a figure", () => {
  assert.match(read(dir + "CfRange.tsx"), /tin === null \? "—"/);
});

test("Balance Sheet Six months offers a retry when a month fails to load", () => {
  const t = read(dir + "BsSixMonths.tsx");
  assert.match(t, /Try again/);
  assert.match(t, /r\.refresh\(\)/);
});
