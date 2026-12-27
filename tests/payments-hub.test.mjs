// ---------------------------------------------------------------------------
// payments-hub.test.mjs — owner 2026-09-28 「other creditor 的 payment 没出现在
// payment voucher?」: the Payment Vouchers list merges every money-out door.
//
// Measured on prod that day: 96 vouchers on the page, 42 other-creditor
// payments (RM 338,498.00) and 113 supplier payments invisible on it — all
// minted from the same counter (HPV-YYMM-nnn). One numbering book, three
// lists. The hub is READ-SIDE: no engine, no write path, no recorded entry
// touched; each foreign row prints / voids through its own document's endpoint.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const ui = readFileSync("src/pages/accounting/index.tsx", "utf8").replace(/\r\n/g, "\n");
const spPage = readFileSync("src/pages/invoices/supplier-payments.tsx", "utf8").replace(/\r\n/g, "\n");
const lib = readFileSync("src/lib/supplier-payment-voucher.ts", "utf8").replace(/\r\n/g, "\n");
const block = (from, to) => { const a = ui.indexOf(from); assert.notEqual(a, -1, from); const b = ui.indexOf(to, a + 1); return ui.slice(a, b === -1 ? undefined : b); };
const merge = block("function buildPayRows(", "// The settled-bills detail block");
const tab = block("function PaymentsTab(", "// =============== TAB: OFFICIAL RECEIPT");

test("the three doors are read and merged into one list, newest first", () => {
  // The two foreign doors load with the vouchers, cache-busted like the Receipts hub.
  assert.match(tab, /fetch\(`\/api\/supplier-payments\?\$\{bust\}`, \{ cache: "no-store" \}\)/);
  assert.match(tab, /fetch\(`\/api\/accounting\/other-party-payments\?type=CREDITOR&\$\{bust\}`, \{ cache: "no-store" \}\)/);
  assert.match(tab, /const payRows = useMemo\(\(\) => buildPayRows\(rows, spRows, ocpRows, ftRows, olderApNos\), \[rows, spRows, ocpRows, ftRows, olderApNos\]\);/);
  // The old Fund Transfer page's entries are listed too (2026-10-01).
  assert.match(tab, /fetch\(`\/api\/accounting\/fund-transfers\?\$\{bust\}`, \{ cache: "no-store" \}\)/);
  assert.match(merge, /return rows\.sort\(\(a, b\) => b\.date\.localeCompare\(a\.date\) \|\| b\.no\.localeCompare\(a\.no\)\);/);
  // The list waits for all three — a half-loaded merge would read as "missing".
  assert.match(tab, /const payLoading = rows === null \|\| spRows === null \|\| ocpRows === null \|\| ftRows === null \|\| pvList\.countsLoading;/);
});

test("an AP voucher's settlement document is listed once, as the voucher", () => {
  // The settlement written at APPROVE carries paymentNo = pvNo — the same
  // payment seen from the other side. Skip it in both foreign loops.
  assert.match(merge, /const pvNos = new Set\(\[\.\.\.\(pv \?\? \[\]\)\.map\(\(r\) => r\.pvNo\)\.filter\(Boolean\), \.\.\.olderApNos\]\);/);
  assert.equal((merge.match(/if \(pvNos\.has\(g\.paymentNo\)\) continue;/g) ?? []).length, 2, "supplier AND other-creditor loops both dedupe");
});

test("foreign rows carry their door badge and read as Approved / Cancelled on the existing chips", () => {
  assert.match(ui, /type PayDoor = "PV" \| "AP" \| "TR" \| "SP" \| "OCP" \| "FT";/);
  assert.match(merge, /door: r\.pvKind === "AP" \? "AP" : r\.pvKind === "TRANSFER" \? "TR" : "PV",/);
  assert.match(merge, /door: "FT", key: `f:\$\{t\.no\}`/);
  assert.match(merge, /door: "SP", key: `s:\$\{g\.paymentNo\}`/);
  assert.match(merge, /door: "OCP", key: `o:\$\{g\.paymentNo\}`/);
  // No new chip set: a foreign door posts on save → Approved; voided → Cancelled.
  assert.match(tab, /return \(row\.state !== "ACTIVE" \? "CANCELLED" : row\.pv \? chipOf\(row\.pv\) : "APPROVED"\) === chip;/);
  // Advance open covers a supplier payment's unapplied advance too.
  assert.match(ui, /const spAdvanceOpenSen = \(g: SupplierPaymentGroup\) =>\s*\n\s*g\.lines\.filter\(\(l\) => !l\.purchaseInvoiceId && l\.amountSen > 0\)/);
});

test("a foreign row prints, opens and voids through ITS OWN document — never the voucher endpoints", () => {
  // Each door its own builder; the doors that pay bills load the print detail
  // first (print design 1a, owner 2026-10-17).
  assert.match(tab, /: row\.sp \? buildSupplierPaymentVoucher\(\{ \.\.\.row\.sp, bankLabel: [^\n]+\}, \(await fetchApPrintDetail\(row\.sp\.paymentNo\)\) \?\? undefined\)\s*\n\s*: row\.ft \? buildFundTransferVoucher\(row\.ft, accounts\)\s*\n\s*: buildOtherPartyPaymentVoucher\(row\.ocp!, accounts, \(await fetchApPrintDetail\(row\.ocp!\.paymentNo\)\) \?\? undefined\);/);
  assert.match(tab, /\? `\/api\/supplier-payments\/\$\{encodeURIComponent\(row\.no\)\}\/lifecycle`\s*\n\s*: row\.ft\s*\n\s*\? `\/api\/accounting\/fund-transfers\/\$\{encodeURIComponent\(row\.no\)\}\/lifecycle`\s*\n\s*: `\/api\/accounting\/other-party-payments\/\$\{encodeURIComponent\(row\.no\)\}\/lifecycle`;/);
  assert.match(tab, /const foreignHref = \(row: PayRow\) => row\.sp \? "\/invoices\/supplier-payments" : row\.ft \? "\/accounting\?tab=transfer" : "\/accounting\?tab=ocreditorpay";/);
  // Double-click opens the shared shell; single click does nothing (owner 2026-10-01).
  // Right-click (2026-10-02) opens the row's menu: print / its page / void.
  // Since finance v2 the list is a DataGrid (checkboxSelectOnly = no click select).
  assert.match(tab, /onDoubleClick=\{\(r\) => \(r\.pv \? setDetailPvId\(r\.pv\.id\) : setDetailPayKey\(r\.key\)\)\}/);
  assert.match(tab, /contextMenuItems=\{\(r\) => rowMenuItems\(r\.pv \? pvRowMenu\(r\.pv\) : payRowMenu\(r\)\)\}/);
  assert.match(tab, /\n\s+checkboxSelectOnly\n/);
  assert.match(tab, /title=\{`\$\{PAY_DOOR_LABEL\[g\.door\]\} \$\{g\.no\}`\}/);
});

test("the ladder, edit and attachments stay voucher-only; batch print / export cover every door", () => {
  // A ticked foreign row never reaches the approval batch. The ticks are the
  // grid's (finance v2), mirrored into `picked`.
  assert.match(tab, /const ids = picked\.map\(\(r\) => r\.pv\?\.id\)\.filter\(\(id\): id is string => !!id\);/);
  assert.match(tab, /const sel = picked\.map\(\(x\) => x\.pv\)\.filter\(\(x\): x is PvRow => !!x\);/);
  // Batch print loads every row's detail too (BUG-2026-10-17-311).
  assert.match(tab, /const printPayRows = async \(list: PayRow\[\]\) => \{ printVouchers\(await Promise\.all\(list\.map\(payVoucherOf\)\)\); \};/);
  assert.match(tab, /onPrint=\{\(\) => void printPayRows\(picked\)\}/);
  assert.match(tab, /\["Door", "PV No", "Date", "Pay To", "Paid From", "Status", "Remarks", "Product Line", "Voucher Total \(RM\)"/);
  // Selection is keyed by the hub row, so a voucher and a foreign row never collide.
  assert.match(tab, /data=\{gridRows\}\s*\n\s*keyField="key"/);
  assert.match(tab, /onSelectionChange=\{setPicked\}/);
});

// Owner 2026-09-28 「supplier payment 也没记银行户口?那怎么对账」: the table
// keeps no bank column; the ledger's CR leg is the record (reconciliation
// already reads it). GET /api/supplier-payments now surfaces that leg as
// `bankAccount`, and the hub shows it as "Paid From".
test("a supplier payment's bank is read from its ledger CR leg — newest, never the AP control / FX account", () => {
  const api = readFileSync("src/api/routes/supplier-payments.ts", "utf8").replace(/\r\n/g, "\n");
  const get = api.slice(api.indexOf('app.get("/", async (c) => {'), api.indexOf("\napp.post(", api.indexOf('app.get("/", async (c) => {')));
  assert.match(get, /SELECT sourceId, accountCode, postedAt FROM ledger_journal_entries\s*\n\s*WHERE orgId = \? AND hidden = 0 AND creditSen > 0\s*\n\s*AND sourceType LIKE 'supplier_payment%'\s*\n\s*AND accountCode NOT IN \(\$\{skip\.map\(\(\) => "\?"\)\.join\(", "\)\}\)\s*\n\s*ORDER BY postedAt DESC/);
  // Never the AP control, nor any account an FX leg sits on (Setup › Currency & FX, 2026-10-20).
  assert.match(get, /const skip = \[AP_CONTROL, \.\.\.fxLegAccounts\(await getFxSettings\(c\.var\.DB\)\)\];/);
  assert.match(get, /\.bind\(orgId, \.\.\.skip\)/);
  // First seen per payment = newest leg (a restate re-posts; a void reverses with a DR leg, which creditSen > 0 excludes).
  assert.match(get, /if \(no && !bankByNo\.has\(no\)\) bankByNo\.set\(no, String\(l\.accountCode \?\? l\.account_code \?\? ""\)\);/);
  assert.match(get, /for \(const g of groups\) g\.bankAccount = bankByNo\.get\(g\.paymentNo\) \?\? null;/);
  assert.match(merge, /via: g\.bankAccount \?\? ""/);
  // A payment with no bank leg (contra) is never hidden without a word: the
  // Paid From funnel lists it as "(no bank leg)" and the cell explains the dash
  // (finance v2: the bank filter is that column's funnel).
  assert.match(tab, /filterAccessor: \(r\) => r\.viaLabel \|\| \(r\.door === "SP" \? "\(no bank leg\)" : "—"\)/);
  assert.match(tab, /title="No bank leg on this payment's ledger posting \(contra settlement\)"/);
});

test("one supplier-payment voucher builder, in a lib, used by both pages", () => {
  assert.match(lib, /export function buildSupplierPaymentVoucher\(p: SupplierPaymentVoucherInput, detail\?: ApPrintDetail\): VoucherSpec/);
  assert.match(lib, /"SUPPLIER PAYMENT VOUCHER — VOID"/);
  // An advance line has no PI — it prints as such, never as a blank cell.
  assert.match(lib, /l\.piNo \|\| "Advance \/ unallocated"/);
  assert.match(spPage, /import \{ buildSupplierPaymentVoucher \} from "@\/lib\/supplier-payment-voucher";/);
  assert.doesNotMatch(spPage, /function buildSupplierPaymentVoucher\(/, "the page's local copy is gone");
  assert.match(ui, /import \{ buildSupplierPaymentVoucher \} from "@\/lib\/supplier-payment-voucher";/);
});
