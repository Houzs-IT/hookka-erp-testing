// P&L purchases by goods received (owner 2026-12-02): an invoice dated in the
// month after its goods arrived can be counted in the arrival month.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { purchaseDateFor, parsePurchaseBasis, normReceivedDate, PI_RECEIVED_DATE_SQL } from "../src/api/lib/pi-received-date.ts";

const acct = readFileSync(new URL("../src/api/routes/accounting.ts", import.meta.url), "utf8");
const pis = readFileSync(new URL("../src/api/routes/purchase-invoices.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../src/pages/accounting/index.tsx", import.meta.url), "utf8");
const piPage = readFileSync(new URL("../src/pages/procurement/PurchaseInvoiceDetail.tsx", import.meta.url), "utf8");

test("purchaseDateFor: invoice basis ignores the received date", () => {
  assert.equal(purchaseDateFor("invoice", "2026-11-02", "2026-10-31"), "2026-11-02");
});

test("purchaseDateFor: received basis uses the received date, else the invoice date", () => {
  assert.equal(purchaseDateFor("received", "2026-11-02", "2026-10-31"), "2026-10-31");
  assert.equal(purchaseDateFor("received", "2026-11-02", null), "2026-11-02");
  assert.equal(purchaseDateFor("received", "2026-11-02", ""), "2026-11-02");
  assert.equal(purchaseDateFor("received", "2026-11-02T00:00:00Z", "junk"), "2026-11-02");
});

test("parsePurchaseBasis: only 'received' switches", () => {
  assert.equal(parsePurchaseBasis("received"), "received");
  assert.equal(parsePurchaseBasis(" Received "), "received");
  assert.equal(parsePurchaseBasis(undefined), "invoice");
  assert.equal(parsePurchaseBasis("grn"), "invoice");
});

test("normReceivedDate: real dates pass, empty clears, junk refuses", () => {
  assert.deepEqual(normReceivedDate("2026-10-31"), { ok: true, value: "2026-10-31" });
  assert.deepEqual(normReceivedDate(""), { ok: true, value: null });
  assert.deepEqual(normReceivedDate(null), { ok: true, value: null });
  assert.deepEqual(normReceivedDate("2026-02-30"), { ok: false });
  assert.deepEqual(normReceivedDate("31/10/2026"), { ok: false });
});

test("the column is snake_case and self-applied", () => {
  assert.deepEqual(PI_RECEIVED_DATE_SQL, ["ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS received_date TEXT"]);
});

test("material loader builds a received-date purchase map beside the invoice one", () => {
  assert.match(acct, /piPurchaseCumReceived: Map<string, Map<string, number>>;/);
  assert.match(acct, /purchaseDateFor\("received", r\.invoiceDate, r\.receivedDate\)/);
  assert.match(acct, /to_jsonb\(pi\) ->> 'received_date'\) AS "receivedDate"/);
});

test("pl-statement swaps only the purchase map on basis=received and lists the moved invoices", () => {
  assert.match(acct, /parsePurchaseBasis\(c\.req\.query\("basis"\)\)/);
  assert.match(acct, /\{ \.\.\.matLoaded, piPurchaseCum: matLoaded\.piPurchaseCumReceived \}/);
  assert.match(acct, /purchaseBasis,\n\s+receiptShifts,/);
});

test("PUT /:id/received-date is permission-gated, org-scoped and audited", () => {
  const i = pis.indexOf('app.put("/:id/received-date"');
  assert.ok(i > 0);
  const body = pis.slice(i, i + 2200);
  assert.match(body, /requirePermission\(c, "purchase-invoices", "update"\)/);
  assert.match(body, /WHERE id = \? AND orgId = \?/);
  assert.match(body, /action: "set-received-date"/);
  assert.match(body, /updated_at = \?/); // refreshes the stored P&L copy
});

test("P&L page has the purchase basis switch and sends basis=received", () => {
  assert.match(page, /data-pl-purchase-basis/);
  assert.match(page, /By goods received/);
  assert.match(page, /basis === "received" \? "&basis=received" : ""/);
  assert.match(page, /\[period, line, edit, basis\]/);
  assert.match(page, /data-pl-receipt-shifts/);
});

test("PI detail shows and sets the goods received date", () => {
  assert.match(piPage, /data-pi-received-date/);
  assert.match(piPage, /\/received-date`/);
});

test("Monthly P&L: same purchase basis switch, server swaps only the purchase map", () => {
  const i = acct.indexOf("async function plMonthlyResponse");
  const body = acct.slice(i, i + 9000);
  assert.match(body, /parsePurchaseBasis\(c\.req\.query\("basis"\)\)/);
  assert.match(body, /\{ \.\.\.matLoaded, piPurchaseCum: matLoaded\.piPurchaseCumReceived \}/);
  assert.match(body, /loadReceiptShifts\(c\.var\.DB, orgId, fyStartYm, lastYm\)/);
  assert.match(page, /pl-monthly\?line=\$\{line\}&anchor=\$\{anchor\}\$\{fcOn \? "&forecast=1" : ""\}\$\{basis === "received" \? "&basis=received" : ""\}/);
  assert.match(page, /\[line, anchor, fcOn, basis, reload\]/);
  assert.equal((page.match(/<PurchaseBasisSwitch /g) || []).length, 2, "the statement and the monthly P&L");
});
