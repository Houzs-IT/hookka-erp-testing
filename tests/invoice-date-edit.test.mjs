// Finance re-dates an unpaid sales invoice; a re-issue keeps the first issue's
// date (owner 2026-12-07, INV-2611-100 / INV-2611-092).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { invoiceDateEditBlock, normInvoiceDate, reissueInvoiceDate } from "../src/lib/invoice-date-edit.ts";

const open = { status: "SENT", paidAmountSen: 0, hasIssuedNotes: false, hasEInvoice: false };

test("normInvoiceDate takes real days only", () => {
  assert.equal(normInvoiceDate("2026-11-24"), "2026-11-24");
  assert.equal(normInvoiceDate(" 2026-11-21 "), "2026-11-21");
  for (const bad of ["2026-02-30", "2026-13-01", "24/11/2026", "", null, undefined]) {
    assert.equal(normInvoiceDate(bad), null, String(bad));
  }
});

test("an unpaid sent or draft invoice can be re-dated", () => {
  assert.equal(invoiceDateEditBlock(open), null);
  assert.equal(invoiceDateEditBlock({ ...open, status: "DRAFT" }), null);
});

test("paid, part-paid, noted, cancelled or e-invoiced keeps its date", () => {
  assert.match(invoiceDateEditBlock({ ...open, status: "PAID" }), /payment/);
  assert.match(invoiceDateEditBlock({ ...open, status: "PARTIAL_PAID" }), /payment/);
  assert.match(invoiceDateEditBlock({ ...open, paidAmountSen: 1 }), /payment/);
  assert.match(invoiceDateEditBlock({ ...open, hasIssuedNotes: true }), /note/);
  assert.match(invoiceDateEditBlock({ ...open, hasEInvoice: true }), /e-invoice/);
  assert.match(invoiceDateEditBlock({ ...open, status: "CANCELLED" }), /cancelled/);
});

test("a re-issue takes the first cancelled issue's date", () => {
  // INV-2611-100: V1 24 Nov, V2 27 Nov, re-issued 4 Dec → 24 Nov.
  assert.equal(reissueInvoiceDate(["2026-11-27", "2026-11-24T00:00:00Z"]), "2026-11-24");
  assert.equal(reissueInvoiceDate([]), null);
  assert.equal(reissueInvoiceDate([null, ""]), null);
});

const inv = readFileSync(new URL("../src/api/routes/invoices.ts", import.meta.url), "utf8");
const doh = readFileSync(new URL("../src/api/routes/delivery-orders/_helpers.ts", import.meta.url), "utf8");
const page = readFileSync(new URL("../src/pages/invoices/detail.tsx", import.meta.url), "utf8");

test("the route is gated, org-scoped, year-checked and audited", () => {
  const i = inv.indexOf('app.put("/:id/invoice-date"');
  assert.ok(i > 0 && i < inv.indexOf('app.put("/:id", '), "registered before PUT /:id");
  const body = inv.slice(i, inv.indexOf('app.put("/:id", '));
  assert.match(body, /requirePermission\(c, "invoices", "update"\)/);
  assert.match(body, /orgId = \?/);
  assert.match(body, /invoiceDateEditBlock\(/);
  assert.match(body, /closedYearError\(db, \[oldDate \|\| null, newDate\]\)/);
  assert.match(body, /dueDateForCustomer\(db, inv\.customerId, newDate\)/);
  assert.match(body, /action: "set-invoice-date"/);
});

test("both invoice-creating paths keep a re-issue's first date", () => {
  assert.match(doh, /const reissueDate = await cancelledInvoiceDateForDo\(db, doRow\.id\);\s*const shipDate =\s*reissueDate \|\|/);
  assert.match(inv, /\(await cancelledInvoiceDateForDo\(c\.var\.DB, doRow\.id\)\) \|\| now\.split\("T"\)\[0\]/);
});

test("the detail page offers Change only where the server would allow it", () => {
  assert.match(page, /data-invoice-date-edit/);
  assert.match(page, /\/api\/invoices\/\$\{encodeURIComponent\(invoiceId\)\}\/invoice-date/);
  assert.match(page, /canChangeInvoiceDate\(invoice, invResp\?\.lockReason \?\? null\)/);
});
