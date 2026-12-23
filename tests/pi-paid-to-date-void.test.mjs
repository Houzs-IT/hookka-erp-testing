// BUG-2026-12-02-695 — the PI page's "Paid to date" added a VOIDED supplier
// payment (its row is kept so unvoid can re-read it): pay RM 100, void, pay
// again → "Paid to date RM 200" on a RM 100 invoice. GET /api/purchase-invoices/:id
// now returns each linked payment's lifecycle state (DELETED dropped, as the
// Supplier Payments list does) and the page sums ACTIVE payments only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("GET /:id linked payments carry their lifecycle state and skip DELETED", () => {
  const route = read("src/api/routes/purchase-invoices.ts");
  const a = route.indexOf('app.get("/:id"');
  const handler = route.slice(a, route.indexOf("linkedGRNs", route.indexOf("Promise.all", a) + 40));
  assert.match(handler, /LEFT JOIN document_lifecycle dl\s+ON dl\.sourceType = 'supplier_payment'\s+AND dl\.sourceId = sp\.payment_no\s+AND dl\.orgId = sp\.org_id/);
  assert.match(handler, /dl\.state IS NULL OR dl\.state <> 'DELETED'/);
  assert.match(handler, /lifecycleState: String\(p\.lifecycleState \?\? "ACTIVE"\)/);
});

test("the PI page counts only ACTIVE payments in Paid to date and tags VOID", () => {
  const page = read("src/pages/procurement/PurchaseInvoiceDetail.tsx");
  const isVoid = /const isVoidPayment = \(p: LinkedSupplierPayment\) => \(p\.lifecycleState \?\? "ACTIVE"\) !== "ACTIVE";/;
  assert.match(page, isVoid);
  assert.match(page, /const paidToDateSen = relatedPayments\.reduce\(\(s, p\) => s \+ \(isVoidPayment\(p\) \? 0 : p\.amountSen \|\| 0\), 0\);/);
  assert.match(page, /\{isVoidPayment\(p\) && \(\s*<Badge[^>]*>VOID<\/Badge>/);

  // The same rule, run: pay 100, void it, pay 100 again → 100 paid, not 200.
  const isVoidPayment = (p) => (p.lifecycleState ?? "ACTIVE") !== "ACTIVE";
  const rows = [
    { amountSen: 10000, lifecycleState: "VOID" },
    { amountSen: 10000, lifecycleState: "ACTIVE" },
    { amountSen: 2500 }, // a payment with no lifecycle row is live
  ];
  assert.equal(rows.reduce((s, p) => s + (isVoidPayment(p) ? 0 : p.amountSen || 0), 0), 12500);
});
