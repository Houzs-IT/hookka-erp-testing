// ---------------------------------------------------------------------------
// backfill-skips-so-price-edited-after-invoice.test.mjs — HK-0221.
//
// HK-0221 lets sales change an SO line price after the SO is invoiced, and
// promises the issued invoice is never re-priced. The invoice-from-SO backfill
// re-derives non-hand-set invoice lines from the CURRENT SO price, so it would
// quietly break that promise. This runs the real route against an in-memory
// book: INV-A was issued before the SO edit (must be skipped and named), INV-B
// was issued after it (its SO price is the one it should carry, so it moves).
// INV-C was issued on the edit's own day, one hour after it: it must move too,
// which needs the invoice's time, not just its date. Rows use the camelCase
// keys the Postgres adapter returns (it camel-cases every column).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: priceBackfill } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/import-completion/price-backfill.ts")).href
);

const book = {
  invoices: [
    { id: "inv-a", invoiceNo: "INV-A", status: "SENT", invoiceDate: "2026-12-01", createdAt: "2026-12-01T03:00:00.000Z", deliveryOrderId: "do-a", customerId: "c1", customerName: "C1", totalSen: 50000 },
    { id: "inv-b", invoiceNo: "INV-B", status: "SENT", invoiceDate: "2026-12-10", createdAt: "2026-12-10T03:00:00.000Z", deliveryOrderId: "do-b", customerId: "c1", customerName: "C1", totalSen: 50000 },
    { id: "inv-c", invoiceNo: "INV-C", status: "SENT", invoiceDate: "2026-12-05", createdAt: "2026-12-05T09:00:00.000Z", deliveryOrderId: "do-c", customerId: "c1", customerName: "C1", totalSen: 50000 },
  ],
  soItems: [
    // Both SO lines were raised from RM 500 to RM 600 on 5 Dec (HK-0221 edit).
    { salesOrderId: "so-a", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1", basePriceSen: 60000, unitPriceSen: 60000 },
    { salesOrderId: "so-b", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1", basePriceSen: 60000, unitPriceSen: 60000 },
    { salesOrderId: "so-c", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1", basePriceSen: 60000, unitPriceSen: 60000 },
  ],
  prodOrders: [
    { id: "po-a", salesOrderId: "so-a", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1" },
    { id: "po-b", salesOrderId: "so-b", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1" },
    { id: "po-c", salesOrderId: "so-c", productCode: "BED-1", sizeCode: "Q", fabricCode: "F1" },
  ],
  doItems: [
    { deliveryOrderId: "do-a", productionOrderId: "po-a", productCode: "BED-1" },
    { deliveryOrderId: "do-b", productionOrderId: "po-b", productCode: "BED-1" },
    { deliveryOrderId: "do-c", productionOrderId: "po-c", productCode: "BED-1" },
  ],
  invItems: [
    { id: "ii-a", invoiceId: "inv-a", productCode: "BED-1", quantity: 1, unitPriceSen: 50000, priceEdited: 0 },
    { id: "ii-b", invoiceId: "inv-b", productCode: "BED-1", quantity: 1, unitPriceSen: 50000, priceEdited: 0 },
    { id: "ii-c", invoiceId: "inv-c", productCode: "BED-1", quantity: 1, unitPriceSen: 50000, priceEdited: 0 },
  ],
  overrides: [
    { soId: "so-a", timestamp: "2026-12-05T08:00:00.000Z" },
    { soId: "so-b", timestamp: "2026-12-05T08:00:00.000Z" },
    { soId: "so-c", timestamp: "2026-12-05T08:00:00.000Z" },
  ],
};

function fakeDb(b, seen) {
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    all: async () => {
      seen.push(q);
      if (/FROM invoices\b/.test(q)) return { results: b.invoices };
      if (/FROM sales_order_items soi/.test(q)) return { results: b.soItems };
      if (/FROM production_orders/.test(q)) return { results: b.prodOrders };
      if (/FROM delivery_order_items/.test(q)) return { results: b.doItems.filter((d) => args.includes(d.deliveryOrderId)) };
      if (/FROM invoice_items/.test(q)) return { results: b.invItems.filter((l) => args.includes(l.invoiceId)) };
      if (/FROM price_overrides/.test(q)) return { results: b.overrides.filter((o) => args.includes(o.soId)) };
      throw new Error("unexpected all(): " + q);
    },
  });
  return { prepare: (q) => stmt(q) };
}

test("an invoice issued before its SO price was edited is skipped and named; one issued after still moves", async () => {
  const seen = [];
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", fakeDb(book, seen)); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  app.route("/", priceBackfill);

  const res = await app.request("/backfill-invoice-prices-from-so", { method: "POST" });
  const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));

  assert.deepEqual(j.plan.map((p) => p.invoiceNo), ["INV-B", "INV-C"], "INV-A must not be re-priced; INV-C (same day, after the edit) must");
  assert.deepEqual(j.plan.map((p) => p.edits.map((e) => [e.oldUnitRM, e.newUnitRM])), [[[500, 600]], [[500, 600]]]);
  assert.deepEqual(j.unresolved, [
    { invoiceNo: "INV-A", product: "BED-1", why: "SO price edited after this invoice was issued (HK-0221)" },
  ]);
  // One price_overrides read for the whole scope, never one per invoice.
  assert.equal(seen.filter((q) => /FROM price_overrides/.test(q)).length, 1);
});
