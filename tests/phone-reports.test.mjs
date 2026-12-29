// ---------------------------------------------------------------------------
// phone-reports.test.mjs — the phone's finance reports (owner 2026-12-27) show
// the server's figures and nothing else. Every line of every ladder is compared
// with the row it came from, to the sen, over invented figures: P&L for each
// kind of period, both purchase bases and Overall / Sofa / Bedframe; months
// side by side; Balance Sheet; Cash Flow; Trial Balance; Stock Summary. The
// downloads are the computer page's own rows.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { buildPnlMatrix } from "../src/lib/pnl-matrix.ts";
import { tbSections, sourceHref } from "../src/lib/finance-reports.ts";
import * as files from "../src/lib/finance-report-exports.ts";
import * as L from "../src/pages/m/screens/finance/report-ladder.ts";
import { bsSides, cfCleanRows, plHeadline } from "../src/pages/m/screens/finance/m-finance-lib.ts";
import { glFromQuery, glPeriodText, glRead, glToQuery, portion } from "../src/pages/m/screens/finance/gl-filter.ts";
import { phoneScreenFor } from "../src/pages/m/lib/phone-screens.ts";
import { MORE_GROUPS } from "../src/pages/m/nav.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const dir = "src/pages/m/screens/finance/";

// The server's own statement builder, taken from the route file as it stands.
const api = read("src/api/routes/accounting.ts");
const from = api.indexOf("function buildPnlRows(");
const buildPnlRows = new Function(`${ts.transpile(api.slice(from, api.indexOf("\n}\n", from) + 3))}\nreturn buildPnlRows;`)();

// Invented figures, the same on every run; some negative, some nothing.
const rng = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function pnlWindow(seed, { other = true, salaries = true } = {}) {
  const r = rng(seed), sen = (max) => { const v = r(); return v < 0.08 ? 0 : Math.round((v - 0.1) * max); };
  const sum = (l) => l.reduce((s, x) => s + x.amountSen, 0);
  const acc = (code, name, max, o = {}) => ({ code, name, amountSen: sen(max), ...o });
  const revLines = [acc("500-1", "Sales one", 9e8), acc("500-2", "Sales two", 3e8)];
  const rmGroups = ["G1", "G2"].map((g) => ({ group: g, description: `Material ${g}`, openingSen: sen(5e7), purchasesSen: sen(9e7), closingSen: sen(5e7) }));
  const labourLines = [acc("750-1", "Wages one", 4e7), acc("750-2", "Wages two", 4e7)];
  const overheadLines = [acc("780-1", "Same name", 2e7, { estSen: 1000, estFrom: "2026-01" }), acc("780-2", "Same name", 2e7)];
  const otherIncomeLines = other ? [acc("800-1", "Scrap sold", 1e6)] : [];
  const expenseLines = [...(salaries ? [acc("900-1", "Office pay", 3e7, { salary: true })] : []), acc("901-1", "Rent", 2e7, { salary: false }), acc("902-1", "Power", 1e7, { salary: false })];
  const w = { revLines, rmGroups, labourLines, overheadLines, otherIncomeLines, expenseLines, netSalesSen: sum(revLines), carriageSen: sen(1e6), sstSen: sen(1e6), wipOpen: sen(2e7), wipClose: sen(2e7), fgOpen: sen(2e7), fgClose: sen(2e7) };
  w.rmConsumedSen = rmGroups.reduce((s, g) => s + g.openingSen + g.purchasesSen - g.closingSen, 0);
  w.labourSen = sum(labourLines); w.overheadSen = sum(overheadLines); w.otherIncomeSen = sum(otherIncomeLines); w.expenseSen = sum(expenseLines);
  w.manufacturingSen = w.rmConsumedSen + w.carriageSen + w.sstSen + w.labourSen + w.overheadSen + w.wipOpen - w.wipClose;
  w.cogsSen = w.fgOpen + w.manufacturingSen - w.fgClose;
  w.grossProfitSen = w.netSalesSen - w.cogsSen;
  w.netProfitSen = w.grossProfitSen + w.otherIncomeSen - w.expenseSen;
  return w;
}
/** Every row of the report is one line of the ladder, in order, with its figures; a cost with its sign turned. */
function sameFigures(nodes, rows, vals) {
  const flat = L.flatLadder(nodes), want = rows.filter((r) => r.kind !== "gap");
  assert.equal(flat.length, want.length);
  let cost = false;
  want.forEach((r, i) => {
    if (r.depth === 0) cost = r.kind === "group" && !["SALES", "OTHER INCOME"].includes(r.label);
    assert.deepEqual(flat[i].vals, vals(r).map((v) => (cost ? 0 - v : v)), `${i} ${r.label}`);
    assert.equal(flat[i].turned, cost);
    assert.equal(flat[i].label, L.plainName(r.label));
  });
  assert.equal(new Set(flat.map((n) => n.id)).size, flat.length, "every line has its own id");
}

test("P&L: every line equals the statement, for each period, basis and scope, and adds down to the profit", () => {
  let seed = 1;
  for (const period of ["2026-11", "Q1:2026-07", "FY:2026-07", "FY:2025-07"]) for (const basis of ["invoice", "received"]) for (const line of ["all", "sofa", "bedframe"]) {
    const w = pnlWindow(seed++, { other: line !== "sofa", salaries: line !== "bedframe" });
    const rows = buildPnlRows(w, pnlWindow(seed + 500));
    const nodes = L.plLadder(rows, (r) => [r.periodSen], (r) => [!!r.estSen]);
    sameFigures(nodes, rows, (r) => [r.periodSen]);
    const v = (label) => nodes.find((n) => n.label === label)?.vals[0] ?? 0;
    assert.equal(v("Sales") + v("Cost of goods"), v("Gross profit"), `${period} ${basis} ${line}`);
    assert.equal(v("Gross profit") + v("Other income") + v("Expenses"), v("Net profit"));
    assert.equal(v("Net profit"), plHeadline(rows, w.netSalesSen).net.sen, "the card and the last line say the same");
    // Opened, a group's lines add up to it; "of which" repeats and is not added again.
    const adds = (n) => { if (!n.kids.length) return; assert.equal(n.kids.filter((k) => k.kind !== "note").reduce((s, k) => s + k.vals[0], 0), n.vals[0], n.label); n.kids.forEach(adds); };
    nodes.forEach(adds);
    assert.deepEqual(L.flatLadder(nodes).filter((n) => n.est).map((n) => n.code), ["780-1"], "an estimate stays marked");
  }
});

test("P&L months side by side: each month's figure is the monthly report's, two financial years joined", () => {
  const col = (key, seed) => ({ key, label: key, accum: false, window: pnlWindow(seed) });
  const now = buildPnlMatrix([col("2026-07", 11), col("2026-08", 12)]), before = buildPnlMatrix([col("2026-05", 13), col("2026-06", 14)]);
  before.rows = before.rows.filter((r) => r.accountCode !== "902-1");
  const a = L.plLadder(now.rows, (r) => r.values), b = L.plLadder(before.rows, (r) => r.values);
  sameFigures(a, now.rows, (r) => r.values);
  const joined = L.joinLadders(a, b, 2, 2), newest = L.pickColumns(joined, [1, 0, 3, 2]);
  const A = L.flatLadder(a), B = L.flatLadder(b), J = L.flatLadder(joined), N = L.flatLadder(newest);
  assert.equal(J.length, A.length, "same accounts, same lines");
  J.forEach((n, i) => {
    assert.deepEqual(n.vals.slice(0, 2), A.find((x) => x.id === n.id).vals);
    assert.deepEqual(n.vals.slice(2), B.find((x) => x.id === n.id)?.vals ?? [null, null], "no figure is a dash, not zero");
    assert.deepEqual(N[i].vals, [n.vals[1], n.vals[0], n.vals[3], n.vals[2]]);
  });
  // An account only last year had is still there.
  const only = L.joinLadders(L.plLadder(before.rows, (r) => r.values), a, 2, 2);
  assert.ok(L.flatLadder(only).some((n) => n.code === "902-1" && n.vals[0] === null));
});

const bs = (category, accountCode, balance, more = {}) => ({ category, accountCode, accountName: `Account ${accountCode}`, balance, parentCode: null, parentName: null, ...more });
const BOOKS = [
  bs("FIXED_ASSET", "200-1", 5000000), bs("CURRENT_ASSET", "300-1", 1234567, { parentCode: "300-0", parentName: "Trade Debtors" }),
  bs("CURRENT_ASSET", "300-2", -4567, { parentCode: "300-0", parentName: "Trade Debtors" }), bs("CURRENT_ASSET", "330-1", 700001, { accountName: "Stock of wood" }), bs("CURRENT_ASSET", "310-1", 99),
  bs("CURRENT_LIABILITY", "400-1", 2222222, { accountName: "Trade Creditors" }), bs("CURRENT_LIABILITY", "410-1", 111), bs("LONG_TERM_LIABILITY", "450-1", 300000),
  bs("EQUITY", "100-1", 4000000), bs("EQUITY", L.EARNINGS_CODE, 407767, { accountName: "Earnings" }),
];

test("Balance Sheet: sections, accounts, bars and net assets are the sheet's own", () => {
  const nodes = L.bsLadder(BOOKS), s = bsSides(BOOKS);
  const owed = (c) => /LIABILITY/.test(c);
  const lines = L.flatLadder(nodes).filter((n) => n.kind === "line");
  assert.equal(lines.length, BOOKS.length);
  for (const e of BOOKS) assert.equal(lines.find((n) => n.id === `${e.category}>${e.accountCode}`).vals[0], owed(e.category) ? -e.balance : e.balance, e.accountCode);
  const sec = (l) => nodes.find((n) => n.label === l).vals[0];
  assert.equal(sec("Current assets") + sec("Fixed assets") + sec("Current liabilities") + sec("Non-current liabilities"), s.left - s.longLiab, "net assets");
  assert.equal(s.diff, 0);
  assert.equal(sec("Equity"), s.left - s.longLiab);
  const p = L.bsParts(BOOKS);
  assert.equal(p.own.reduce((t, x) => t + x.sen, 0), p.ownSen);
  assert.equal(p.owe.reduce((t, x) => t + x.sen, 0), p.oweSen);
  assert.equal(p.ownSen - p.oweSen, s.left - s.longLiab);
  assert.deepEqual(p.own.map((x) => x.label), ["Customers owe us", "Stock", "Others"]);
  assert.equal(L.flatLadder(nodes).find((n) => n.label === "Earnings").code, undefined, "the result is no account to open");
  // Six months: a month that was not read has no figure, never zero.
  const six = L.bsMonthsLadder(["2026-02", "2026-01"], { "2026-02": BOOKS });
  for (const n of L.flatLadder(six)) assert.equal(n.vals[1], null);
  assert.deepEqual(L.flatLadder(six).map((n) => n.vals[0]), L.flatLadder(nodes).map((n) => n.vals[0]));
});

test("Cash Flow: money in and money out hold every line once and end at the bank's movement", () => {
  const cf = (groupId, lineKey, v, section = groupId.split(">")[0]) => ({ kind: "line", depth: 2, label: lineKey, section, groupId, lineKey, values: [9, v] });
  const rows = [
    { kind: "group", depth: 0, label: "REVENUE COLLECTION", groupId: "REVENUE_COLLECTION", values: [9, 88000] },
    cf("REVENUE_COLLECTION", "c1", 90001), cf("REVENUE_COLLECTION", "c2", -2001),
    { kind: "group", depth: 1, label: "Wood", groupId: "RAW_MATERIALS>Wood", values: [9, -40000] },
    cf("RAW_MATERIALS>Wood", "s1", -39999), cf("RAW_MATERIALS>Wood", "s2", -1), cf("GENERAL_EXPENSE", "e1", 0),
  ];
  const net = 90001 - 2001 - 40000;
  const plain = L.cfInOut(rows, 1);
  assert.equal(plain.in.vals[0] + plain.out.vals[0], net);
  assert.equal(plain.tied, false);
  const seen = [...L.flatLadder([plain.in]), ...L.flatLadder([plain.out])].filter((n) => n.kind === "line").map((n) => [n.code, n.vals[0]]).sort();
  assert.deepEqual(seen, [["c1", 90001], ["c2", -2001], ["s1", -39999], ["s2", -1]]);
  // The bank saw RM 5.00 more come in and go out again: one line on each side says it.
  const tied = L.cfInOut(rows, 1, { inflow: 90501, outflow: -42501 });
  assert.ok(tied.tied);
  assert.deepEqual([tied.in.vals[0], tied.out.vals[0]], [90501, -42501]);
  for (const side of [tied.in, tied.out]) for (const n of L.flatLadder([side])) if (n.kids.length) assert.equal(n.kids.reduce((s, k) => s + k.vals[0], 0), n.vals[0], n.label);
  assert.equal(L.cfInOut(rows, 1, { inflow: 90501, outflow: -42000 }).tied, false, "a figure that does not tie is not forced");
  assert.deepEqual(cfCleanRows(rows).map((r) => r.lineKey ?? r.label), ["REVENUE COLLECTION", "c1", "c2", "Wood", "s1", "s2", "e1"]);
});

const TB = [["200-1", "ASSET", 500, 0], ["300-1", "ASSET", 1234567, 0], ["400-1", "LIABILITY", 0, 700], ["500-1", "REVENUE", 0, 1234367]].map(([accountCode, type, debitSen, creditSen]) => ({ accountCode, accountName: `Account ${accountCode}`, type, debitSen, creditSen }));
test("Trial Balance and Stock Summary: every figure is the report's", () => {
  const secs = tbSections(TB), nodes = L.tbLadder(secs);
  assert.deepEqual(L.flatLadder(nodes).filter((n) => n.code).map((n) => [n.code, ...n.vals]).sort(), TB.map((r) => [r.accountCode, r.debitSen, r.creditSen]).sort());
  assert.deepEqual([0, 1].map((j) => nodes.reduce((s, n) => s + n.vals[j], 0)), [1235067, 1235067]);
  const d = { rows: [{ group: "G1", description: "Wood", openingSen: 100, purchasesSen: 50, consumptionSen: 30, closingSen: 120, balanced: true, accounts: { stock: "330-1", opening: "", closing: "" } }], wip: { openingSen: 7, closingSen: 9 }, fg: { openingSen: 11, closingSen: 0 }, totals: { openingSen: 100, purchasesSen: 50, consumptionSen: 30, closingSen: 120 }, posted: true };
  const s = L.stockLadder(d, files.stockTotals(d));
  assert.deepEqual(L.flatLadder(s.nodes).map((n) => [n.label, n.vals[0]]), [["Raw materials", 120], ["Wood", 120], ["Work in progress", 9], ["Finished goods", 0], ["Total stock", 129]]);
  assert.equal(s.under["rm>G1"], "Start 1.00 · bought 0.50 · used 0.30");
  assert.deepEqual(files.stockSummaryExport(d), {
    aoa: [["Code", "Material Group", "Opening (RM)", "Purchases (RM)", "Consumption (RM)", "Closing (RM)"], ["330-1", "Wood", 1, 0.5, 0.3, 1.2], ["", "RAW MATERIAL TOTAL", 1, 0.5, 0.3, 1.2],
      ["330-8000", "WORK IN PROGRESS", 0.07, "", "", 0.09], ["330-9000", "FINISHED GOODS", 0.11, "", "", 0], ["", "TOTAL STOCK", 1.18, 0.5, 0.3, 1.29]],
    kinds: [undefined, "subtotal", undefined, undefined, "grand"],
  });
});

test("the downloads keep the computer page's rows", () => {
  const rows = [{ kind: "group", depth: 0, label: "SALES", periodSen: 20000, ytdSen: 50000 }, { kind: "gap", depth: 0, label: "" }, { kind: "line", depth: 1, label: "One", periodSen: -500 }];
  assert.deepEqual(files.plStatementAoa({ rows, period: "2026-11", net: 20000, ytdNet: 50000 }), [["ITEM", "FY YTD (RM)", "YTD %", "Nov 2026 (RM)", "%"], ["› SALES", "500.00", "100.0%", "200.00", "100.0%"], ["", "", "", "", ""], ["  One", "", "", "-5.00", "-2.5%"]]);
  assert.deepEqual(files.plStatementNames({ line: "sofa", period: "FY:2026-07", fyLabel: "FY 2026/27", received: true }).file, "PL-sofa-FY_2026-07-received");
  assert.deepEqual(files.plMonthlyAoa([[{ label: "Nov", forecast: true }, 1]], [{ kind: "line", label: "One", values: [1, 250], pctValues: [0, 1.25] }, { kind: "gap", label: "", values: [], pctValues: [] }]), [["Item", "Nov Forecast", "%"], ["One", "2.50", "1.3%"]]);
  const tb = files.trialBalanceExport(tbSections(TB), (k) => k === "CA", { totalDr: 1235067, totalCr: 1235067 });
  assert.equal(tb.aoa.length, tb.kinds.length + 1, "kinds has no entry for the header");
  assert.deepEqual(tb.aoa.at(-1), ["", "TOTAL", 12350.67, 12350.67]);
  assert.deepEqual(tb.aoa.filter((r) => /300-1/.test(r[0])), [["300-1", "  Account 300-1", 12345.67, ""]]);
  const leg = { description: "Text", sourceType: "invoice", sourceId: "x1", debitSen: 150, creditSen: 0 };
  const gl = files.glAccountExport({ openingSen: 100, closingSen: 250, totalDebitSen: 150, totalCreditSen: 0, rows: [{ ...leg, postedAt: "2026-11-02T01:00:00Z", runningSen: 250 }] }, (n) => -n);
  assert.deepEqual(gl.aoa.slice(1), [["", "Balance B/F", "", "", "", -1], ["2026-11-02", "Text", "invoice x1", 1.5, "", -2.5], ["", "Total", "", 1.5, 0, -2.5]]);
  const grouped = files.glGroupedExport({ grandDr: 150, grandCr: 0, accounts: [{ code: "1", name: "A", openingSen: 0, totalDr: 150, totalCr: 0, closingSen: 150, rows: [{ ...leg, day: "2026-11-02", deDesc: "B", runningSen: 150 }] }] });
  assert.deepEqual(grouped.kinds, ["section", undefined, "subtotal", "grand"]);
  assert.deepEqual(files.glFlatExport({ rows: [{ ...leg, postedAt: "2026-11-02", accountCode: "1", accountName: "A" }] }).aoa[1], ["2026-11-02", "1 A", "Text", "invoice x1", 1.5, ""]);
  const sheet = files.balanceSheetExport(BOOKS), s = bsSides(BOOKS);
  const of = (l) => sheet.aoa.find((r) => r[1] === l)[2];
  assert.equal(of("FIXED ASSETS + CURRENT ASSETS − CURRENT LIABILITIES"), s.left / 100);
  assert.equal(of("TOTAL EQUITY + NON-CURRENT LIABILITIES"), s.right / 100);
  assert.deepEqual(files.cashFlowAoa([{ label: "Total", accum: true }, { label: "Nov" }], [{ kind: "line", depth: 1, label: "One", values: [null, 100] }], () => "Forecast"), [["ITEM", "Total", "Nov Forecast"], ["  One", "", "1.00"]]);
  // Both the computer page and the phone screens go through the one builder.
  const ui = read("src/pages/accounting/index.tsx");
  for (const [f, file] of [["plStatementAoa", "PlScreen"], ["plMonthlyAoa", "PlMonths"], ["trialBalanceExport", "TrialBalanceScreen"], ["glGroupedExport", "GeneralLedgerScreen"], ["stockSummaryExport", "StockSummaryScreen"], ["balanceSheetExport", "BalanceSheetScreen"], ["cashFlowAoa", "CashFlowScreen"]]) {
    assert.match(ui, new RegExp(`\\b${f}\\(`), `computer ${f}`);
    assert.match(read(`${dir}${file}.tsx`), new RegExp(`\\b${f}\\(`), `phone ${f}`);
  }
});

test("figures: a real minus sign, a dash for nothing read, thousands said as thousands", () => {
  assert.equal(L.fig(-123456), "−1,234.56");
  assert.equal(L.fig(null), "–");
  assert.equal(L.figSigned(5), "+0.05");
  assert.equal(L.thousands(-123456789), "−1,235");
  assert.equal(L.thousands(-100), "0", "no minus nought");
  assert.equal(Object.is(L.turn(0), 0), true);
  assert.equal(L.ofSales(-300, 1000), "−30.0% of sales");
  assert.equal(L.ofSales(300, 0), "");
  assert.equal(L.drCrText(-100), "1.00 Cr");
});

test("General Ledger: the filter asks the computer tab's reads and rows are drawn fifty at a time", () => {
  const f = { scope: "all", accounts: [], from: "2026-12-01", to: "", view: "grouped" };
  assert.deepEqual(glRead(f), { url: "/api/accounting/gl-report?from=2026-12-01", kind: "grouped" });
  assert.deepEqual(glRead({ ...f, accounts: ["300-1"] }), { url: "/api/accounting/gl?from=2026-12-01&account=300-1", kind: "one" });
  assert.equal(glRead({ ...f, scope: "general", accounts: ["1", "2"], view: "flat" }).url, "/api/accounting/gl?accounts=1%2C2&ledger=general&from=2026-12-01");
  assert.deepEqual(glRead({ ...f, scope: "purchase", to: "2026-12-31" }), { url: "/api/accounting/creditor-ledger?from=2026-12-01&to=2026-12-31", kind: "party" });
  const many = Array.from({ length: 4000 }, (_, i) => i);
  assert.equal(portion(many, 1).length, 50);
  assert.equal(portion(many, 81).length, 4000, "every row can be reached");
  assert.equal(glPeriodText(f, (d) => d), "2026-12-01 – today");
  const src = read(dir + "GeneralLedgerScreen.tsx");
  assert.match(src, /portion\(b\.rows, pages\)/);
  // The four reads answer in different shapes: drawn from the last filter's answer the page broke on Show.
  // The filter lives in the address, so Back from a document finds it again.
  const q = (s) => glFromQuery(new URLSearchParams(s), "2026-12-15");
  assert.deepEqual(q(""), { scope: "all", accounts: [], from: "2026-12-01", to: "", view: "grouped" });
  assert.equal(q("account=300-1").from, "", "a link to one account shows it from the start");
  for (const g of [{ ...f, scope: "general", accounts: ["1", "2"], from: "", to: "2026-12-31", view: "flat" }, { ...f, scope: "purchase", accounts: [], view: "grouped" }])
    assert.deepEqual(q(new URLSearchParams(glToQuery(g))), g);
  assert.match(src, /<Ledger key=\{glRead\(f\)\.url\}/, "each read starts its own page");
  assert.match(src, /portion\(books, cur\.books\)/);
  assert.equal(sourceHref("purchase_invoice", "pi 1"), "/procurement/pi/pi%201");
});

test("the reports open on the phone's own screens, from a link and from the menu", () => {
  assert.equal(phoneScreenFor("/accounting", "?tab=tb"), "/m/finance/tb");
  assert.equal(phoneScreenFor("/accounting", "?tab=stock"), "/m/finance/stock");
  assert.equal(phoneScreenFor("/accounting", "?tab=gl"), "/m/finance/gl");
  assert.equal(phoneScreenFor("/accounting", "?tab=gl&account=300-1&from=2026-11-01&to=2026-11-30&x=1"), "/m/finance/gl?account=300-1&from=2026-11-01&to=2026-11-30");
  // Safari before 17 has no URLSearchParams.size: the link must keep its account there too.
  const size = Object.getOwnPropertyDescriptor(URLSearchParams.prototype, "size");
  delete URLSearchParams.prototype.size;
  try { assert.equal(phoneScreenFor("/accounting", "?tab=gl&account=300-1"), "/m/finance/gl?account=300-1"); } finally { if (size) Object.defineProperty(URLSearchParams.prototype, "size", size); }
  assert.equal(phoneScreenFor("/forecast"), "/m/finance/forecast");
  assert.equal(phoneScreenFor("/board-report"), null, "the Board Report is one page at two widths");
  const items = MORE_GROUPS.flatMap((g) => g.items);
  for (const [path, gate] of [["/m/finance/tb", "/accounting?tab=tb"], ["/m/finance/gl", "/accounting?tab=gl"], ["/m/finance/stock", "/accounting?tab=stock"], ["/m/finance/forecast", "/forecast"]]) {
    assert.equal(items.find((i) => i.path === path)?.navGate, gate, path);
  }
  const route = read(dir + "FinanceRoute.tsx");
  assert.match(route, /screen === "forecast" && !isNavAllowed\("\/accounting"\) && isNavAllowed\("\/forecast"\)\) return <Navigate to="\/forecast" state=\{FULL_PAGE_STATE\} replace \/>/, "nobody loses the forecast");
});

test("small figures: nothing on a report is written larger than 26 px", () => {
  for (const f of ["report-kit", "PlScreen", "PlMonths", "PlCost", "BalanceSheetScreen", "BsSixMonths", "CashFlowScreen", "CfRange", "CfStatement", "TrialBalanceScreen", "StockSummaryScreen", "ForecastScreen", "GeneralLedgerScreen"]) {
    for (const m of read(`${dir}${f}.tsx`).matchAll(/fontSize: ([\d.]+)/g)) assert.ok(Number(m[1]) <= 26, `${f}: ${m[1]}`);
  }
});

test("Board Report: the phone's rules are screen only, and Download PDF puts the A4 sheets back first", () => {
  const css = read("src/pages/board-report/board-report.css"), page = read("src/pages/board-report/index.tsx");
  const at = css.indexOf("@media screen {");
  assert.ok(at > 0);
  assert.doesNotMatch(css.slice(0, at).replace(/\/\*[\s\S]*?\*\//g, ""), /brp-phone/, "no phone rule reaches the print or the computer");
  assert.match(page, /phone && !printing \? " brp-phone" : ""/);
  assert.match(page, /phone \? setPrinting\(true\) : window\.print\(\)/);
  // Its tables are read across: they swipe under a name that stays, on the page and in the file alike, never as cards.
  assert.match(page, /className="brp-root" data-theme="light" data-swipe-tables/);
  assert.match(read("src/pages/m/lib/card-tables.ts"), /labels\.length <= 3 \|\| table\.closest\("\[data-swipe-tables\]"\)/);
  assert.match(page, /addEventListener\("afterprint", back\)/);
});

test("the bold and shaded lines of a printed report are its own total lines", () => {
  // `kinds` has no entry for the header row and the printer counts from the first line under it: the Trial
  // Balance looked one further, so the line above each total was shaded and the TOTAL itself was plain.
  const page = readFileSync("src/pages/accounting/index.tsx", "utf8");
  assert.doesNotMatch(page, /rowKind: \([^)]*\) => [\w.]*kinds\[i [+-]/);
});
