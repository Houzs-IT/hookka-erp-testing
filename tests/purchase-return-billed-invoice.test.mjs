// A return raised from a purchase invoice sends back BILLED goods. Its lines also name the goods-receipt line, whose
// unbilled part is zero once fully invoiced, and the unbilled cap refused it with "return billed goods from the invoice".
// Goods leave once: editing, voiding or re-billing an invoice gives its lines new ids, so returns count by receipt line.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { checkPurchaseReturnQty } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/purchase-return-create.ts")).href);

// One receipt line "g1" of 10, `billed` of it on invoice PI-1 (line "pil-1"). `returns` are the earlier ones:
// { pi: "" for a return off the receipt, line: its invoice line id, qty }.
function db({ billed = 10, returns = [] } = {}) {
  const total = (rows) => ({ qty: rows.reduce((n, r) => n + r.qty, 0) });
  return {
    prepare: (sql) => ({
      bind: (...a) => ({
        async first() {
          if (/^SELECT grn_item_id FROM purchase_invoice_items/.test(sql)) return a[0] === "pil-1" && a[1] === "PI-1" ? { grnItemId: "g1" } : null;
          if (/acceptedQty - COALESCE\(invoiced_qty, 0\) AS cap/.test(sql)) return { cap: 10 - billed };
          if (/SELECT acceptedQty AS cap/.test(sql)) return { cap: 10 };
          if (/SUM\(qty\), 0\) AS cap FROM purchase_invoice_items/.test(sql)) return { cap: a[0] === "PI-1" && a[1] === "g1" ? billed : 0 };
          if (/SELECT qty AS cap FROM purchase_invoice_items/.test(sql)) return a[0] === "pil-1" ? { cap: billed } : null;
          if (/WHERE grn_item_id = \? AND purchase_return_id IN .*purchase_invoice_id = \?\)/.test(sql)) return total(returns.filter((r) => r.pi === a[1]));
          if (/WHERE grn_item_id = \? AND purchase_return_id IN .*= ''\)/.test(sql)) return total(returns.filter((r) => !r.pi));
          if (/WHERE grn_item_id = \?$/.test(sql)) return total(returns);
          if (/WHERE purchase_invoice_item_id = \?$/.test(sql)) return total(returns.filter((r) => r.line === a[0]));
          throw new Error("unexpected: " + sql);
        },
        all: async () => ({ results: [] }), // no draft invoice in the way
      }),
    }),
  };
}
const line = (over = {}) => [{ grnItemId: "g1", purchaseInvoiceItemId: "pil-1", materialName: "Foam", quantity: 4, ...over }];
const offReceipt = (qty) => ({ pi: "", line: null, qty });
const offInvoice = (qty, pi = "PI-1", id = "pil-1") => ({ pi, line: id, qty });

test("goods billed in full can be returned from their invoice", async () => {
  assert.equal(await checkPurchaseReturnQty(db(), line(), "PI-1"), null);
});

test("never more than the invoice line billed, counting earlier returns", async () => {
  assert.match(await checkPurchaseReturnQty(db({ returns: [offInvoice(8)] }), line(), "PI-1"), /exceed what was/);
});

test("never more than was received, counting returns made off the receipt before billing", async () => {
  assert.match(await checkPurchaseReturnQty(db({ returns: [offReceipt(8)] }), line(), "PI-1"), /exceed what was received/);
});

test("an edited invoice has new line ids: what already went back still counts", async () => {
  const returns = [offInvoice(10, "PI-1", "pil-before-the-edit")];
  assert.match(await checkPurchaseReturnQty(db({ returns }), line({ quantity: 10 }), "PI-1"), /exceed what was received/);
});

test("an edited invoice that bills part of the receipt still allows no more than it billed", async () => {
  const returns = [offInvoice(6, "PI-1", "pil-before-the-edit")];
  assert.match(await checkPurchaseReturnQty(db({ billed: 6, returns }), line(), "PI-1"), /exceed what was invoiced/);
});

test("a voided invoice billed again: what went back off the first one still counts", async () => {
  const returns = [offInvoice(10, "PI-0", "pil-0")];
  assert.match(await checkPurchaseReturnQty(db({ returns }), line(), "PI-1"), /exceed what was received/);
  // ...and off the receipt, after the invoice was voided and nothing is billed.
  assert.match(await checkPurchaseReturnQty(db({ billed: 0, returns }), line({ purchaseInvoiceItemId: undefined }), null), /exceed what was received/);
});

test("a receipt return of billed goods is still refused, even if it names an invoice line", async () => {
  assert.match(await checkPurchaseReturnQty(db(), line(), null), /not yet billed/);
});

test("a line the source invoice does not hold gets no exemption", async () => {
  assert.match(await checkPurchaseReturnQty(db(), line(), "PI-2"), /not yet billed/);
  assert.match(await checkPurchaseReturnQty(db(), line({ grnItemId: "g2" }), "PI-1"), /not yet billed/);
});
