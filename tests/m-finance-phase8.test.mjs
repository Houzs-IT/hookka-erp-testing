// ---------------------------------------------------------------------------
// m-finance-phase8.test.mjs — Phase 8 (Finance on the phone): Daily Cash's three toggles / future-date planned payments /
// tick warnings, the P&L's purchase basis and L4 default, the "as at" freshness line, AP payment "Bills settled", the
// Older payments list, the Overview additions, and the Finance Dashboard's second gate. Made-up figures.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { cashAfterRepayReceive, cashAvailableForDate, cashScopedTotals, plannedDueByDate } from "../src/lib/cash-position-image.ts";
import { freshnessOf, fmtStamp } from "../src/pages/m/screens/finance/fin-freshness.ts";
import { agingPartiesInBucket } from "../src/pages/m/screens/finance/fin-overview-lib.ts";
import { pvAdvanceSen, pvAllocs } from "../src/pages/m/lib/pv-mobile.ts";
import { buildOlderPayments, olderActionUrl, olderActions, olderPerm, olderChipMatches, olderRouteId, parseOlderRouteId } from "../src/pages/m/lib/older-payments.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const dir = "src/pages/m/screens/finance/";

// ---- Daily Cash ------------------------------------------------------------------------------------------------
const cur = {
  totalAvailableSen: 100000,
  repay: [{ month: "2026-09", outstandingSen: 30000 }, { month: "2026-12", outstandingSen: 5000 }],
  receive: [{ month: "2026-10", totalSen: 20000 }, { month: "2026-12", totalSen: 7000 }],
  tradeFinance: [{ dueDate: "2026-12-20", outstandingSen: 4000 }, { dueDate: "2027-02-01", outstandingSen: 9000 }],
};

test("Daily Cash: the three scopes are independent, and none on = the old default", () => {
  assert.deepEqual(cashScopedTotals(cur, "2026-12"), cashAfterRepayReceive(cur, "2026-12"));
  assert.deepEqual(cashScopedTotals(cur, "2026-12"), { repayShownSen: 30000, recvShownSen: 20000, tfShownSen: 4000, netAfterSen: 100000 - 30000 - 4000 + 20000 });
  assert.deepEqual(cashScopedTotals(cur, "2026-12", { repayAll: true }), { repayShownSen: 35000, recvShownSen: 20000, tfShownSen: 4000, netAfterSen: 100000 - 35000 - 4000 + 20000 });
  assert.deepEqual(cashScopedTotals(cur, "2026-12", { recvAll: true }), { repayShownSen: 30000, recvShownSen: 27000, tfShownSen: 4000, netAfterSen: 100000 - 30000 - 4000 + 27000 });
  assert.deepEqual(cashScopedTotals(cur, "2026-12", { tfAll: true }), { repayShownSen: 30000, recvShownSen: 20000, tfShownSen: 13000, netAfterSen: 100000 - 30000 - 13000 + 20000 });
});

test("Daily Cash: planned payments reduce the cash available on a FUTURE day only, and only those due by then", () => {
  const planned = [{ expectedDate: "2026-12-10", amountSen: 2500 }, { expectedDate: "2026-12-30", amountSen: 9000 }];
  const future = plannedDueByDate(planned, "2026-12-15", "2026-12-04");
  assert.deepEqual(future, { count: 1, sen: 2500, future: true });
  assert.equal(cashAvailableForDate(100000, future), 97500);
  const today = plannedDueByDate(planned, "2026-12-04", "2026-12-04");
  assert.equal(today.future, false);
  assert.equal(cashAvailableForDate(100000, today), 100000, "today and past days are not projections");
  assert.equal(cashAvailableForDate(100000, plannedDueByDate(undefined, "2027-01-01", "2026-12-04")), 100000);
});

test("Daily Cash screen: three toggles, tick warnings, the planned deduction, the as-at line", () => {
  const src = read(dir + "CashScreen.tsx");
  for (const a of ["To repay range", "To receive range", "Trade finance range"]) assert.ok(src.includes(a), a);
  assert.match(src, /cashAvailableForDate\(cur\.totalAvailableSen, planned\)/);
  assert.match(src, /const tickWarnings = cur\?\.tickWarnings \?\? \[\];/);
  assert.match(src, /Ticked as cleared, but the bank statement for that month has no such transaction/);
  assert.match(src, /<FinFresh url=\{url\}/);
  assert.doesNotMatch(src, /method: "(POST|PUT|DELETE)"/, "still read-only");
  const ui = read("src/pages/accounting/index.tsx");
  assert.match(ui, /formatCurrency\(cur\.totalAvailableSen \+ \(isFuture \? -plannedDueSen : 0\)\)/, "the desktop's own rule");
  assert.match(ui, /const plannedDue = \(cur\?\.planned \?\? \[\]\)\.filter\(\(p\) => p\.expectedDate <= date\);/);
});

// ---- freshness -------------------------------------------------------------------------------------------------
const NOW = Date.parse("2026-12-04T06:30:00Z"); // 14:30 in Malaysia

test("freshness: real timestamps, MY time, today as a clock and another day with its date", () => {
  assert.equal(fmtStamp(Date.parse("2026-12-04T06:05:00Z"), NOW), "14:05");
  assert.equal(fmtStamp("2026-12-03T10:00:00Z", NOW), "3 Dec, 18:00");
  assert.equal(fmtStamp("not a date", NOW), "");
  assert.equal(fmtStamp(null, NOW), "");
});

test("freshness: updating, failed refresh, stale copy, current copy, and nothing before there are figures", () => {
  const base = { hasData: true, fetchedAt: Date.parse("2026-12-04T06:05:00Z"), stale: null, updating: false, refreshFailed: false, nowMs: NOW };
  assert.equal(freshnessOf({ ...base, hasData: false }), null);
  assert.deepEqual(freshnessOf(base), { kind: "ok", title: "", text: "Updated 14:05" });
  assert.equal(freshnessOf({ ...base, updating: true, stale: { builtFrom: "2026-12-03T10:00:00Z" } }).kind, "updating", "updating wins while we are asking again");
  const failed = freshnessOf({ ...base, refreshFailed: true });
  assert.equal(failed.kind, "failed");
  assert.match(failed.text, /saved at 14:05/);
  const stale = freshnessOf({ ...base, stale: { builtFrom: "2026-12-03T10:00:00Z" } });
  assert.equal(stale.kind, "stale");
  assert.match(stale.text, /3 Dec, 18:00/, "the snapshot's own source watermark, not the phone's clock");
  assert.equal(freshnessOf({ ...base, fetchedAt: null }), null, "no timestamp known = no invented one");
});

test("every finance report screen asks again for a stale snapshot and shows the as-at line", () => {
  for (const f of ["PlScreen.tsx", "BalanceSheetScreen.tsx", "CashFlowScreen.tsx", "OverviewScreen.tsx", "DashScreen.tsx", "CashScreen.tsx"]) {
    assert.match(read(dir + f), /<FinFresh /, f);
  }
  for (const f of ["PlScreen.tsx", "BalanceSheetScreen.tsx", "CashFlowScreen.tsx", "OverviewScreen.tsx"]) assert.match(read(dir + f), /retryStale: true/, f);
  assert.match(read(dir + "fin-fresh.tsx"), /staleCopyOf\(resp\)/);
});

// ---- P&L -------------------------------------------------------------------------------------------------------
test("P&L: purchase basis sent as the desktop sends it, the levels one tap away, receipt shifts listed", () => {
  const pl = read(dir + "PlScreen.tsx");
  const data = read(dir + "pl-data.ts");
  assert.match(data, /const basisQs = \(b: PurchaseBasis\) => \(b === "received" \? "&basis=received" : ""\);/);
  assert.match(data, /pl-monthly\?line=\$\{line\}&anchor=\$\{[\w.]+\}\$\{\w+ \? "&forecast=1" : ""\}\$\{basisQs\(basis\)\}/);
  // Owner 2026-12-27: the phone opens on the short ladder; L1-L4 stay under the three dots.
  assert.match(pl, /levelItems\(/);
  assert.match(pl, /ReceiptShiftsCard shifts=/);
  const ui = read("src/pages/accounting/index.tsx");
  assert.match(ui, /\$\{basis === "received" \? "&basis=received" : ""\}/, "the desktop's own query");
  assert.match(ui, /const \[level, setLevel\] = useState\(4\);/);
});

// ---- Payment vouchers: bills settled ---------------------------------------------------------------------------
test("an AP voucher shows the bills it settled and any advance", () => {
  const r = { allocs: [{ docKind: "PI", docId: "x1", docNo: "PI-2610-004", docRef: "INV-77", amountSen: 1088597 }, { docKind: "AP", docId: "x2", docNo: "", docRef: "", amountSen: 500 }], advanceSen: 2500 };
  assert.deepEqual(pvAllocs(r), [
    { kind: "PI", docNo: "PI-2610-004", docRef: "INV-77", amountSen: 1088597 },
    { kind: "AP", docNo: "x2", docRef: "", amountSen: 500 },
  ]);
  assert.equal(pvAdvanceSen(r), 2500);
  assert.deepEqual(pvAllocs({}), []);
  assert.equal(pvAdvanceSen({}), 0);
  const src = read(dir + "VoucherScreens.tsx");
  assert.match(src, /title="Bills settled"/);
  assert.match(src, /kind === "AP" && lines\.length === 0 \? null/, "no empty Account lines card on an AP payment");
});

// ---- Older payments --------------------------------------------------------------------------------
const sp = [
  { paymentNo: "SP-1", supplierName: "Timber Co", date: "2026-09-02", totalBankSen: 10000, lifecycleState: "ACTIVE", bankAccount: "HLBB", lines: [{ piNo: "PI-1", purchaseInvoiceId: "p1", amountSen: 10000 }] },
  { paymentNo: "SP-2", supplierName: "Foam Co", date: "2026-10-26", totalBankSen: 5000, lifecycleState: "VOID", lines: [{ purchaseInvoiceId: "", amountSen: 5000 }] },
  { paymentNo: "HPV-2611-001", supplierName: "Same as a voucher", date: "2026-11-02", totalBankSen: 1, lines: [] },
  { paymentNo: "SP-3", supplierName: "Advance Co", date: "2026-10-01", totalBankSen: 7000, lines: [{ purchaseInvoiceId: "", amountSen: 7000 }] },
];
const ocp = [
  { paymentNo: "OCP-1", partyName: "Landlord", date: "2026-10-14", bankAccount: "CIMB", totalSen: 20000, reference: "TT99", lines: [{ billNo: "RENT-10", amountSen: 20000 }] },
  { paymentNo: "HPV-2611-001", partyName: "Same as a voucher", date: "2026-11-02", totalSen: 1, lines: [] },
];
const ft = [{ no: "FT-1", date: "2026-10-09", fromAccount: "HLBB", fromName: "HLBB main", toAccount: "CIMB", toName: "CIMB", amountSen: 30000, description: "Top up", lifecycleState: "ACTIVE" }];

test("older payments: merged as the desktop merges them, a payment that is also a voucher listed once, newest first", () => {
  const rows = buildOlderPayments(new Set(["HPV-2611-001"]), sp, ocp, ft);
  assert.deepEqual(rows.map((r) => r.no), ["SP-2", "OCP-1", "FT-1", "SP-3", "SP-1"]);
  assert.equal(rows.some((r) => r.no === "HPV-2611-001"), false, "not listed twice");
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length, "no duplicates");
  const without = buildOlderPayments(new Set(), sp, ocp, ft);
  assert.equal(without.filter((r) => r.no === "HPV-2611-001").length, 2, "only the voucher numbers are skipped");
});

test("older payments: type, state, advance and chips follow the desktop's rule", () => {
  const rows = buildOlderPayments(new Set(["HPV-2611-001"]), sp, ocp, ft);
  const by = Object.fromEntries(rows.map((r) => [r.no, r]));
  assert.equal(by["SP-1"].door, "SP");
  assert.equal(by["OCP-1"].door, "OCP");
  assert.equal(by["FT-1"].door, "FT");
  assert.equal(by["SP-2"].active, false, "void = Cancelled");
  assert.equal(by["SP-3"].advanceOpen, true, "a line with no invoice is an advance");
  assert.equal(by["SP-2"].advanceOpen, true, "(the advance flag alone; the chip also needs the payment to be live)");
  const chip = (c) => rows.filter((r) => olderChipMatches(r, c)).map((r) => r.no).sort();
  assert.deepEqual(chip("ALL"), ["FT-1", "OCP-1", "SP-1", "SP-2", "SP-3"]);
  assert.deepEqual(chip("APPROVED"), ["FT-1", "OCP-1", "SP-1", "SP-3"]);
  assert.deepEqual(chip("CANCELLED"), ["SP-2"]);
  assert.deepEqual(chip("ADVANCE_OPEN"), ["SP-3"], "a voided advance is not open");
  assert.equal(by["OCP-1"].reference, "TT99");
  assert.equal(by["FT-1"].party, "Transfer to CIMB");
});

test("older payments: the route id round-trips to the right record type, and rejects anything else", () => {
  const rows = buildOlderPayments(new Set(), sp, ocp, ft);
  for (const r of rows) assert.deepEqual(parseOlderRouteId(olderRouteId(r)), { door: r.door, no: r.no });
  assert.equal(parseOlderRouteId("c0ffee-voucher-id"), null, "a voucher id is not an older payment");
  assert.equal(parseOlderRouteId("pay:XX:1"), null);
  const route = read(dir + "FinanceRoute.tsx");
  assert.match(route, /id\.startsWith\("pay:"\) \? <Suspense fallback=\{<VoucherLoading onBack=\{back\} \/>\}><OlderPaymentDetailScreen id=\{id\} \/><\/Suspense> : <Suspense fallback=\{<VoucherLoading onBack=\{back\} \/>\}><VoucherDetailScreen id=\{id\} \/><\/Suspense>/);
  assert.match(route, /lazy\(\(\) => import\("\.\/OlderPayments"\)/, "loaded on demand, not in the Finance chunk");
});

test("older payments: void, delete and restore go to each document's own address, with its own right and the desktop's sources", () => {
  assert.deepEqual(olderActions("ACTIVE"), ["void", "delete"]);
  assert.deepEqual(olderActions("VOID"), ["unvoid", "delete"]);
  assert.deepEqual(olderActions("DELETED"), ["unvoid"]);
  assert.equal(olderActionUrl({ door: "SP", no: "SP-1" }), "/api/supplier-payments/SP-1/lifecycle");
  assert.equal(olderActionUrl({ door: "OCP", no: "OCP/1" }), "/api/accounting/other-party-payments/OCP%2F1/lifecycle");
  assert.equal(olderActionUrl({ door: "FT", no: "FT-1" }), "/api/accounting/fund-transfers/FT-1/lifecycle");
  assert.deepEqual(olderPerm("SP"), ["invoices", "update"]);
  assert.deepEqual(olderPerm("FT"), ["accounting", "update"]);
  const ui = read(dir + "OlderPayments.tsx");
  assert.match(ui, /const may = hasPermission\(\.\.\.olderPerm\(p\.door\)\);/, "no action without the server's own right");
  assert.doesNotMatch(read(dir + "older-data.ts").split("useOlderPayments")[1] ?? "", /method:|fetch\(/, "the hook only reads");
  const data = read(dir + "older-data.ts");
  assert.match(data, /SP_URL = "\/api\/supplier-payments"/);
  assert.match(data, /OCP_URL = "\/api\/accounting\/other-party-payments\?type=CREDITOR"/);
  assert.match(data, /FT_URL = "\/api\/accounting\/fund-transfers"/);
  assert.match(data, /const spBlocked = !hasPermission\("invoices", "read"\);/, "supplier payments are gated on invoices:read like their endpoint");
  const desk = read("src/pages/accounting/index.tsx");
  for (const u of ["/api/supplier-payments?", "/api/accounting/other-party-payments?type=CREDITOR&", "/api/accounting/fund-transfers?"]) assert.ok(desk.includes(u), u);
  // The voucher list's own count and total are scoped to payment vouchers and say so.
  const list = read(dir + "VoucherScreens.tsx");
  assert.match(list, /Payment vouchers only\./);
  assert.match(list, /tab === "older" \? <Suspense fallback=\{<FinSkel n=\{3\} h=\{108\} \/>\}><OlderPaymentsPane \/><\/Suspense>/);
  assert.match(list, /lazy\(\(\) => import\("\.\/OlderPayments"\)/);
});

// ---- Overview --------------------------------------------------------------------------------------------------
test("Overview: aging buckets list their parties; the AP card says suppliers only; orders ride over invoices", () => {
  const ar = [
    { customerId: "c1", customerName: "A", currentSen: 100, days30Sen: 0 },
    { customerId: "c2", customerName: "B", currentSen: 900, days30Sen: 50 },
    { customerId: "c3", customerName: "C", currentSen: 0, days30Sen: 0 },
  ];
  assert.deepEqual(agingPartiesInBucket(ar, "currentSen"), [{ id: "c2", name: "B", sen: 900 }, { id: "c1", name: "A", sen: 100 }]);
  assert.deepEqual(agingPartiesInBucket([{ supplierId: "s1", supplierName: "S", days30Sen: -5 }], "days30Sen"), [{ id: "s1", name: "S", sen: -5 }]);
  const ov = read(dir + "OverviewScreen.tsx");
  assert.match(ov, /Suppliers only · what we owe them/);
  assert.match(ov, /tick: \(m\) => m\.so\.sen,/);
  assert.match(ov, /topMonth\?\.top\?\.SOFA/);
});

// ---- the dashboard's second gate -------------------------------------------------------------------------------
test("the dashboard row needs both gates; the server's rule is accounting:read", () => {
  const menu = read("src/pages/m/finance-menu.ts");
  assert.match(menu, /alsoGate: "\/accounting"/);
  const server = read("src/api/routes/accounting.ts");
  assert.match(server, /app\.get\("\/dashboard", async \(c\) => \{\n  const denied = await requirePermission\(c, "accounting", "read"\);/);
});
