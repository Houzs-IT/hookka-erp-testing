// BUG-2026-12-02-701 (BUG-CLASSES C23): GET /api/purchase-returns returns the
// row camelCase (the pg driver camelizes columns), so the list page must read
// camelCase. Reading r.return_no / r.purchase_invoice_id got undefined: blank
// Return No + Supplier, "Confirm undefined", and no Issue Debit Note button.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync("src/pages/purchase-returns/index.tsx", "utf8");
const snake = ["return_no", "pi_no", "purchase_invoice_id", "grn_no", "grn_id", "supplier_name", "created_at"];

test("purchase returns list reads the row camelCase, never snake_case", () => {
  for (const k of snake) assert.doesNotMatch(src, new RegExp(`\\br\\.${k}\\b`), `r.${k} is always undefined`);
  const type = src.slice(src.indexOf("type PurchaseReturn = {"), src.indexOf("};", src.indexOf("type PurchaseReturn = {")));
  for (const k of ["returnNo", "piNo", "purchaseInvoiceId", "grnId", "supplierName"]) assert.match(type, new RegExp(`\\b${k}\\??:`));
});

test("Issue Debit Note keys off purchaseInvoiceId", () => {
  assert.match(src, /=== "STOCK_OUT" && \(r\.purchaseInvoiceId \?/);
});
