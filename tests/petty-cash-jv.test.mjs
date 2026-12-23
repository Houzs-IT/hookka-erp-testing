// ---------------------------------------------------------------------------
// petty-cash-jv.test.mjs — Scan Petty Cash (owner 2026-12-11): the petty cash
// book + its receipts → one draft journal (src/lib/petty-cash-jv.ts). Rows are
// shaped like the owner's sheet: Date · (payee, blank header) · Name · In ·
// Out (negative) · Balance, opening balance on its own row.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }
const m = await import(pathToFileURL(resolve(process.cwd(), "src/lib/petty-cash-jv.ts")).href);

const SHEET = [
  ["Date", "", "Name", "In", "Out", "Balance"],
  ["", "", "", "", "", "5000.00"],
  ["10.11.2026", "INNOVATEX", "FABRIC 301579", "", "-459.00", "4541.00"],
  ["10.11.2026", "LALAMOVE", "FROM INNOVATEX 24.50+2 TOLL", "", "-26.50", "4514.50"],
  ["26.11.2026", "CLAUDE", "", "", "-90.90", "4423.60"],
  ["08.10.2026", "", "WORKER HOSTEL OCT", "", "-450.00", "3973.60"],
  ["01.12.2026", "MR DIY", "ARCH FILE", "", "-31.80", "3941.80"],
  ["", "", "", "", "", ""],
];

test("reads the owner's sheet: opening row, blank payee header, negative Out", () => {
  const l = m.listingFromAoa(SHEET);
  assert.equal(l.openingSen, 500000);
  assert.equal(l.rows.length, 5);
  assert.deepEqual(l.rows[0], { date: "2026-11-10", payee: "INNOVATEX", name: "FABRIC 301579", inSen: 0, outSen: 45900, balanceSen: 454100 });
  assert.equal(l.rows[2].name, "");
  assert.equal(l.rows[3].payee, "");
});

test("a sheet with no Date header is refused in words", () => {
  assert.ok(m.listingFromAoa([["a", "b"], [1, 2]]).error);
});

test("cells: day-first dates, Excel serials, money with commas / brackets", () => {
  assert.equal(m.parseDateLoose("08.10.2026"), "2026-10-08");
  assert.equal(m.parseDateLoose("8/10/26"), "2026-10-08");
  assert.equal(m.parseDateLoose(46336), "2026-11-10");
  assert.equal(m.moneySen("-1,234.50"), -123450);
  assert.equal(m.moneySen("(7.90)"), -790);
  assert.equal(m.moneySen("abc"), null);
});

test("balance check: totals, closing, and the one row whose balance does not follow", () => {
  const l = m.listingFromAoa(SHEET);
  const c = m.checkListing(l);
  assert.equal(c.totalOutSen, 45900 + 2650 + 9090 + 45000 + 3180);
  assert.equal(c.expectedClosingSen, 500000 - c.totalOutSen);
  assert.equal(c.listedClosingSen, 394180);
  assert.deepEqual(c.breaks, []);
  // A misread amount breaks exactly that row, not every row after it.
  l.rows[1].outSen = 2560;
  assert.deepEqual(m.checkListing(l).breaks, [1]);
});

test("In rows (top-ups) are kept apart from Out", () => {
  const l = m.listingFromAoa([["Date", "", "Name", "In", "Out", "Balance"], ["", "", "", "", "", "100"], ["1.11.2026", "", "TOP UP", "400", "", "500"], ["2.11.2026", "X", "Y", "", "-10", "490"]]);
  const c = m.checkListing(l);
  assert.equal(c.totalInSen, 40000);
  assert.equal(c.totalOutSen, 1000);
  assert.deepEqual(c.breaks, []);
});

test("journal date: last day of the month most rows fall in; July wording", () => {
  const l = m.listingFromAoa(SHEET);
  assert.equal(m.jvDateFor(l.rows), "2026-11-30");
  assert.equal(m.jvDescriptionFor("2026-11-30"), "Petty Cash Reimburse 30 November 2026");
  assert.equal(m.lineDescription({ payee: "DJ HARDWARE", name: "TORX KEY" }), "DJ HARDWARE - TORX KEY");
  assert.equal(m.lineDescription({ payee: "CLAUDE", name: "" }), "CLAUDE");
});

test("OCR answer in ringgit → the same listing", () => {
  const l = m.listingFromOcr({ openingBalance: 5000, rows: [{ date: "10.11.2026", payee: "LALAMOVE", name: "TO HQ", in: null, out: -18.3, balance: 4981.7 }, { date: "x", out: 0 }] });
  assert.equal(l.openingSen, 500000);
  assert.equal(l.rows.length, 1);
  assert.equal(l.rows[0].outSen, 1830);
});

test("account: earlier petty cash journal first, then the vouchers' payee", () => {
  const jv = [
    { payee: "JE-2607-0002", description: "LALAMOVE TO HQ", accountCode: "900-T003", date: "2026-07-30" },
    { payee: "JE-2607-0002", description: "WORKER HOSTEL", accountCode: "900-H002", date: "2026-07-30" },
    { payee: "JE-2607-0002", description: "A4 PAPER", accountCode: "900-P002", date: "2026-07-30" },
  ];
  const pv = [{ payee: "INNOVATEX", description: "FABRIC", accountCode: "700-0010", date: "2026-10-01" }];
  assert.equal(m.guessPettyAccount(jv, pv, { payee: "LALAMOVE", name: "SEND TO BALAKONG" }).accountCode, "900-T003");
  assert.equal(m.guessPettyAccount(jv, pv, { payee: "", name: "WORKER HOSTEL NOV" }).accountCode, "900-H002");
  assert.equal(m.guessPettyAccount(jv, pv, { payee: "INNOVATEX", name: "FABRIC 301579" }).accountCode, "700-0010");
  assert.equal(m.guessPettyAccount(jv, pv, { payee: "SOMEONE", name: "ZZZ" }), null);
});

test("receipts: same amount → ok, same payee near date → amount differs, rest extra", () => {
  const rows = m.listingFromAoa(SHEET).rows;
  const r = m.matchReceipts(rows, [
    { key: "a", payee: "LALAMOVE", date: "2026-11-10", totalSen: 2650 },
    { key: "b", payee: "INNOVATEX SDN BHD", date: "2026-11-10", totalSen: 45000 },
    { key: "c", payee: "TESCO", date: "2026-11-02", totalSen: 1234 },
  ]);
  assert.deepEqual(r.rows[1], { status: "ok", receiptKey: "a" });
  assert.deepEqual(r.rows[0], { status: "amount", receiptKey: "b", receiptSen: 45000 });
  assert.equal(r.rows[3].status, "none");
  assert.deepEqual(r.extra, ["c"]);
});

test("two rows of the same amount each take their own receipt, nearest date first", () => {
  const rows = [
    { date: "2026-11-11", payee: "DJ HARDWARE", name: "TORX KEY", inSen: 0, outSen: 2200, balanceSen: null },
    { date: "2026-11-14", payee: "DJ HARDWARE", name: "HEX KEY", inSen: 0, outSen: 2200, balanceSen: null },
  ];
  const r = m.matchReceipts(rows, [
    { key: "x", payee: "DJ HARDWARE", date: "2026-11-14", totalSen: 2200 },
    { key: "y", payee: "DJ HARDWARE", date: "2026-11-11", totalSen: 2200 },
  ]);
  assert.deepEqual(r.rows.map((s) => s.receiptKey), ["y", "x"]);
});
