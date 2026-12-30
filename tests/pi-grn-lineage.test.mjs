// ---------------------------------------------------------------------------
// pi-grn-lineage.test.mjs — BUG-2026-12-01-711.
//
// An invoice whose auto stock-in CREATED a GRN ("grn-pi-<piId>") left
// purchase_invoices.grn_id empty, so mobile GRN detail said "Purchase
// Invoice: Not created — Create from this GRN" on a billed receipt, still
// offered Create Invoice (duplicate risk), and the invoice list card said
// "No GRN". The PI page side (linkedGRNs) was fixed upstream (c9b33815c).
// The mobile link is derived from what is already stored — no backfill.
// A receipt is judged billed from ITS OWN lines, so a PO with several
// receipts and partial invoicing never hides Create Invoice on the receipt
// that still has something to bill. Made-up data.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const src = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const m = await import(src("src/pages/m/lib/procurement-mobile.ts"));
const { autoGrnIdForPi: serverAutoId } = await import(src("src/api/lib/pi-auto-grn.ts"));

const line = (id, acceptedQty, invoicedQty) => ({ id, acceptedQty, invoicedQty, materialCode: id });

// One PO, two receipts. GRN-1 is fully billed by PI-A; GRN-2 is half billed by PI-B.
const GRN1 = { id: "g1", grnNumber: "GRN-1", poId: "po-1", status: "POSTED", items: [line("a", 10, 10), line("b", 5, 5)] };
const GRN2 = { id: "g2", grnNumber: "GRN-2", poId: "po-1", status: "POSTED", items: [line("a", 6, 3), line("b", 4, 0)] };
const GRN3 = { id: "g3", grnNumber: "GRN-3", poId: "po-1", status: "POSTED", items: [line("a", 2, 0)] };
const AUTO = { id: "grn-pi-pi-c", grnNumber: "GRN-4", poId: "po-2", status: "POSTED", items: [line("c", 4, 4)] };
const PIS = [
  { id: "pi-a", piNo: "PI-A", grnId: "g1", purchaseOrderId: "po-1", status: "CONFIRMED" },
  { id: "pi-b", piNo: "PI-B", grnId: "g2", purchaseOrderId: "po-1", status: "CONFIRMED" },
  { id: "pi-x", piNo: "PI-X", grnId: "g2", purchaseOrderId: "po-1", status: "CANCELLED" },
  // Auto stock-in invoice: grn_id empty, the GRN id is derived from the PI id.
  { id: "pi-c", piNo: "PI-C", grnId: "", purchaseOrderId: "po-2", status: "CONFIRMED" },
];

test("BUG-711: mobile and server agree on the auto stock-in GRN id", () => {
  assert.equal(m.autoGrnIdForPi("pi-c"), serverAutoId("pi-c"));
});

test("BUG-711: a fully billed receipt hides Create Invoice; the PO's other receipts keep it", () => {
  assert.equal(m.grnFullyInvoiced(GRN1), true);
  assert.equal(m.grnActions(GRN1).primary, null, "nothing left to bill on GRN-1");
  assert.ok(!m.grnActions(GRN1).menu.includes("CREATE_INVOICE"));
  // GRN-2 shares the PO and an invoice, but still has 3 + 4 to bill.
  assert.equal(m.grnFullyInvoiced(GRN2), false);
  assert.equal(m.grnPartlyInvoiced(GRN2), true);
  assert.equal(m.grnActions(GRN2).primary, "CREATE_INVOICE");
  // GRN-3 has no invoice at all.
  assert.equal(m.grnPartlyInvoiced(GRN3), false);
  assert.equal(m.grnActions(GRN3).primary, "CREATE_INVOICE");
});

test("BUG-711: a receipt with nothing accepted is not 'fully invoiced'; draft/cancelled rules unchanged", () => {
  assert.equal(m.grnFullyInvoiced({ status: "POSTED", items: [line("a", 0, 0)] }), false);
  assert.equal(m.grnFullyInvoiced({ status: "POSTED", items: [] }), false);
  assert.equal(m.grnActions({ status: "DRAFT", arrival_state: "ARRIVED", items: GRN1.items }).primary, "POST");
  assert.equal(m.grnActions({ status: "CANCELLED", items: GRN1.items }).primary, null);
  // Snake-keyed rows (raw / mock) read the same.
  assert.equal(m.grnFullyInvoiced({ items: [{ acceptedQty: 2, invoiced_qty: 2 }] }), true);
});

test("BUG-711: lineage — raised-from, auto stock-in, and same-PO context; cancelled left out", () => {
  const g1 = m.grnLinkedInvoices(GRN1, PIS).map((x) => [x.pi.piNo, x.via]);
  assert.deepEqual(g1, [["PI-A", "grn"], ["PI-B", "po"]]);
  const g2 = m.grnLinkedInvoices(GRN2, PIS).map((x) => [x.pi.piNo, x.via]);
  assert.deepEqual(g2, [["PI-A", "po"], ["PI-B", "grn"]], "the cancelled PI-X is not shown");
  // The auto stock-in GRN finds the invoice that made it, though grn_id is empty.
  assert.deepEqual(m.grnLinkedInvoices(AUTO, PIS).map((x) => [x.pi.piNo, x.via]), [["PI-C", "grn"]]);
  assert.equal(m.grnActions(AUTO).primary, null);
  // No PO, no grn link → nothing.
  assert.deepEqual(m.grnLinkedInvoices({ id: "g9", poId: "" }, PIS), []);
});

// ---- server: PO ceiling with two receipts ---------------------------------------------------------------------------
// PO line A: 16 ordered, received as GRN-1 (10) + GRN-2 (6). PI-A billed GRN-1's 10.
// Billing GRN-2's 6 must pass; billing 7 must be refused (only 6 left on the PO).
const { checkPoRemaining } = await import(src("src/api/routes/purchase-invoices.ts"));
function ceilingDb() {
  return {
    prepare(sql) {
      const rowsFor = () =>
        /FROM purchase_order_items/i.test(sql)
          ? [{ id: "pl-a", material_code: "A", materialName: "Foam A", quantity: 16, receivedQty: 16 }]
          : /FROM purchase_invoice_items/i.test(sql)
            ? [{ poItemId: "pl-a", mc: "A", qty: 10 }]
            : /FROM purchase_orders/i.test(sql)
              ? [{ poNo: "PO-1" }]
              : [];
      const obj = {
        bind() { return obj; },
        async first() { return rowsFor()[0] ?? null; },
        async all() { return { results: rowsFor() }; },
        async run() { return {}; },
      };
      return obj;
    },
  };
}
const req = (qty) => [{ materialCode: "A", qty, poItemId: "pl-a", linked: true, name: "Foam A" }];

test("BUG-711: invoicing receipt 1 does not block receipt 2 on the same PO", async () => {
  assert.deepEqual(await checkPoRemaining(ceilingDb(), "po-1", req(6)), { ok: true });
});
test("BUG-711: …but the PO ceiling still refuses billing more than is left", async () => {
  const r = await checkPoRemaining(ceilingDb(), "po-1", req(7));
  assert.equal(r.ok, false);
  assert.match(r.error, /PO-1/);
});

test("BUG-711: the mobile invoice card names its auto stock-in GRN, not 'No GRN'", () => {
  const grns = new Map([
    ["g1", { id: "g1", grnNumber: "GRN-1", status: "POSTED" }],
    ["grn-pi-pi-c", { id: "grn-pi-pi-c", grnNumber: "GRN-4", status: "POSTED" }],
    ["grn-pi-pi-z", { id: "grn-pi-pi-z", grnNumber: "GRN-9", status: "CANCELLED" }],
  ]);
  assert.equal(m.piListGrn({ id: "pi-a", grnId: "g1" }, grns).grnNumber, "GRN-1", "header link first");
  assert.equal(m.piListGrn({ id: "pi-c", grnId: "" }, grns).grnNumber, "GRN-4", "auto stock-in GRN");
  assert.equal(m.piListGrn({ id: "pi-z", grnId: "" }, grns), null, "a cancelled auto GRN is not named");
  assert.equal(m.piListGrn({ id: "pi-q", grnId: "" }, grns), null, "no GRN → the card falls back to the PO ref");
  const SCREEN = readFileSync(resolve(process.cwd(), "src/pages/m/screens/procurement/ProcurementScreen.tsx"), "utf8");
  assert.match(SCREEN, /const grn = piListGrn\(r, grnById\);/);
});
