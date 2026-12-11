// ---------------------------------------------------------------------------
// invoice-pdf-line-refs — BUG-22 (INV-2609-067). Invoice print-extras
// (computeInvoicePrintExtras) name each line's refs customerSOLine /
// customerRefLine / companySO; the DO extras call them customerSO / customerRef
// / salesOrderNo. The unified invoice builder read only the DO names, so every
// line printed the invoice-level SO/REF ("FAIR ITEM PG") and a blank CO SO,
// while the PO — named customerPOId on both sides — was correct.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { buildUnifiedInvoiceData } = await load("src/lib/build-unified-doc-data.ts");

test("each invoice line prints its OWN SO / REF / CO SO, falling back only when unresolved", () => {
  const data = buildUnifiedInvoiceData({
    invoiceNo: "INV-TEST-002", docDate: "2026-09-22", customerName: "Houzs",
    fallbackCustomerSO: "FAIR ITEM PG", fallbackCustomerRef: "FAIR ITEM PG",
    items: [
      { id: "a", productCode: "1007-(K)", productName: "CODY", quantity: 1, priceSen: 55000, lineTotalSen: 55000,
        extra: { customerPOId: "HC-PO-2609-078", customerSOLine: "HC-SO-078", customerRefLine: "REF-A", companySO: "SO-2609-010" } },
      { id: "b", productCode: "1013-(SS)", productName: "JAGER", quantity: 1, priceSen: 28750, lineTotalSen: 28750,
        extra: { customerPOId: "HC-PO-2609-020" } },
    ],
    subtotalSen: 83750, totalSen: 83750,
  });
  const [a, b] = data.groups.flatMap((g) => g.items);
  assert.deepEqual(a.orderRefs, ["PO: HC-PO-2609-078", "SO: HC-SO-078", "REF: REF-A", "CO SO: SO-2609-010"]);
  assert.deepEqual(b.orderRefs, ["PO: HC-PO-2609-020", "SO: FAIR ITEM PG", "REF: FAIR ITEM PG", "CO SO: -"]);
});

// HK-0216 (INV-2612-032, Siti 9 Dec 2026): an invoice converted from a
// consignment note keeps deliveryOrderId / salesOrderId null, so print-extras
// found no refs and every line printed PO / SO / REF / CO SO as "-". The lines
// must name the consignment order they were taken from.
const { computeInvoicePrintExtras } = await load("src/api/lib/invoice-print-extras.ts");

function stubDb(tables) {
  const pick = (sql) => {
    if (sql.includes("FROM invoices")) return tables.invoices;
    if (sql.includes("FROM consignment_items")) return tables.consignment_items;
    if (sql.includes("FROM invoice_items")) return tables.invoice_items;
    return [];
  };
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async all() { return { results: pick(sql) ?? [] }; },
            async first() { return (pick(sql) ?? [])[0] ?? null; },
          };
        },
      };
    },
  };
}

test("a consignment-note invoice prints each line's consignment order, every one when a product came from several", async () => {
  const db = stubDb({
    invoices: [{ id: "INV1", salesOrderId: null, deliveryOrderId: null, paidAmount: 0 }],
    consignment_items: [
      { productCode: "5539-CNR", companyCOId: "CO-2611-004", customerCOId: "2990-PCO-2611-007", reference: "LOT A" },
      { productCode: "5539-2A(RHF)", companyCOId: "CO-2611-004", customerCOId: "2990-PCO-2611-007", reference: "LOT A" },
      { productCode: "5539-2A(RHF)", companyCOId: "CO-2611-009", customerCOId: "2990-PCO-2611-012", reference: null },
    ],
    invoice_items: [
      { id: "a", productCode: "5539-CNR", fabricCode: "", sizeLabel: "", unitPriceSen: 81400, priceEdited: 0 },
      { id: "b", productCode: "5539-2A(RHF)", fabricCode: "", sizeLabel: "", unitPriceSen: 99500, priceEdited: 0 },
      { id: "c", productCode: "NOT-ON-CN", fabricCode: "", sizeLabel: "", unitPriceSen: 100, priceEdited: 0 },
    ],
  });
  const extras = await computeInvoicePrintExtras(db, "INV1");
  const data = buildUnifiedInvoiceData({
    invoiceNo: "INV-2612-032", docDate: "2026-12-09", customerName: "2990 HOME SDN BHD",
    items: ["a", "b", "c"].map((id) => ({
      id, productCode: id, productName: id, quantity: 1, priceSen: 1, lineTotalSen: 1, extra: extras.items[id],
    })),
    subtotalSen: 3, totalSen: 3,
  });
  const [a, b, c] = data.groups.flatMap((g) => g.items);
  assert.deepEqual(a.orderRefs, ["PO: 2990-PCO-2611-007", "SO: -", "REF: LOT A", "CO SO: CO-2611-004"]);
  assert.deepEqual(b.orderRefs, [
    "PO: 2990-PCO-2611-007, 2990-PCO-2611-012", "SO: -", "REF: LOT A", "CO SO: CO-2611-004, CO-2611-009",
  ]);
  assert.deepEqual(c.orderRefs, ["PO: -", "SO: -", "REF: -", "CO SO: -"]);
});

test("a failed consignment-note lookup still prints the invoice, with blank refs", async () => {
  const db = stubDb({
    invoices: [{ id: "INV1", salesOrderId: null, deliveryOrderId: null, paidAmount: 0 }],
    invoice_items: [{ id: "a", productCode: "5539-CNR", fabricCode: "", sizeLabel: "", unitPriceSen: 81400, priceEdited: 0 }],
  });
  const prepare = db.prepare;
  db.prepare = (sql) => sql.includes("FROM consignment_items")
    ? { bind: () => ({ all: async () => { throw new Error("relation missing"); } }) }
    : prepare(sql);
  const extras = await computeInvoicePrintExtras(db, "INV1");
  assert.equal(extras.items.a, undefined);
});
