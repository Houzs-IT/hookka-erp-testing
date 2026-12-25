// "Print Invoice" on the invoice list prints the full invoice, and a bulk print
// names what it left out. BUG-2026-12-25-964.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { loadInvoiceForPrint } = await import("../src/lib/print-invoice.ts");

function fakeFetch(invoice, extras) {
  globalThis.fetch = async (url) => {
    const r = String(url).endsWith("/print-extras") ? extras : invoice;
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
}
const INVOICE = { status: 200, body: { data: { id: "i1", invoiceNo: "INV-1" } } };
const EXTRAS = { status: 200, body: { success: true, data: { lines: [] } } };

test("the invoice and its print details are loaded", async () => {
  fakeFetch(INVOICE, EXTRAS);
  assert.deepEqual(await loadInvoiceForPrint("i1"), { invoice: INVOICE.body.data, extras: EXTRAS.body.data });
});

test("an invoice that cannot be read throws", async () => {
  for (const bad of [{ status: 404, body: {} }, { status: 503, body: {} }, { status: 200, body: { data: null } }]) {
    fakeFetch(bad, EXTRAS);
    await assert.rejects(loadInvoiceForPrint("i1"), /invoice not loaded/);
  }
});

test("print details that fail do not stop the print", async () => {
  fakeFetch(INVOICE, { status: 500, body: { success: false } });
  assert.deepEqual(await loadInvoiceForPrint("i1"), { invoice: INVOICE.body.data, extras: undefined });
});

test("the list prints the full invoice and says when it could not", () => {
  const src = readFileSync("src/pages/invoices/index.tsx", "utf8").replace(/\r\n/g, "\n");
  assert.doesNotMatch(src, /label: "Print Invoice", action: \(\) => navigate/);
  assert.match(src, /printInvoiceById\(row\.id, "view"\)/);
  assert.doesNotMatch(src, /InvoicePdf\(row\b/);
  for (const [from, to] of [["const printRow", "const invoiceGridContextMenu"], ["const downloadSelectedPdf", "const recordPayment"]]) {
    const body = src.slice(src.indexOf(from), src.indexOf(to));
    assert.match(body.slice(body.indexOf("catch (e)")), /toast\.error\(/);
  }
});
