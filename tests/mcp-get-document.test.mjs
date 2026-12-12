import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pickDocument, documentDigest, pdfResource, refsFromFileRows, refsFromLineFiles, refsFromDataUrls,
  dedupeRefs, planEmbeds, fileContent, decodeDataUrl, EMBED_FILES_MAX, EMBED_TOTAL_MAX_BYTES, DOCUMENT_KINDS, FILE_SOURCES,
} from "../src/api/lib/mcp-document.ts";

const search = { success: true, data: { groups: [
  { kind: "customer", group: "Customers", items: [{ id: "c1", label: "SO-2611-011 Trading", href: "/customers/c1" }] },
  { kind: "sales_order", group: "Sales Orders", items: [{ id: "so9", label: "SO-2611-0111", href: "/sales/so9" }, { id: "so1", label: "SO-2611-011", href: "/sales/so1" }] },
] } };

test("get_document: the exact number wins, case and spaces ignored; a near match is not taken", () => {
  assert.deepEqual(pickDocument(search, " so-2611-011 ", "https://erp"), { kind: "sales_order", id: "so1", label: "SO-2611-011", url: "https://erp/sales/so1" });
  assert.equal(pickDocument(search, "SO-2611-01"), null);
  assert.equal(pickDocument({ data: { groups: [{ kind: "lead", items: [{ id: "l", label: "X1" }] }] } }, "X1"), null, "a kind outside the list is not opened");
  assert.ok(DOCUMENT_KINDS.has("product") && DOCUMENT_KINDS.has("payment_voucher"));
});

test("get_document: digest keeps header scalars and lines, drops data URLs and huge text", () => {
  const d = documentDigest({ success: true, data: { soNo: "SO-1", totalSen: 100, signature: "data:image/png;base64,AAAA", note: "x".repeat(3000), items: [{ code: "A", qty: 1, nested: { a: 1 } }] } });
  assert.deepEqual(d, { soNo: "SO-1", totalSen: 100, items: [{ code: "A", qty: 1 }] });
});

test("get_document: the PDF is an embedded application/pdf resource (base64 of %PDF-)", () => {
  const r = pdfResource("https://x/y.pdf", new TextEncoder().encode("%PDF-1.7 test"));
  assert.equal(r.type, "resource");
  assert.equal(r.resource.mimeType, "application/pdf");
  assert.ok(r.resource.blob.startsWith("JVBERi0"));
});

test("files: stored rows, line files (own only), data-URL photos, dedupe", () => {
  const rows = refsFromFileRows({ data: [{ id: "f1", filename: "inv.pdf", contentType: "application/pdf", sizeBytes: 10 }] });
  assert.deepEqual(rows, [{ fileId: "f1", name: "inv.pdf", mimeType: "application/pdf", size: 10 }]);
  const lines = refsFromLineFiles({ data: { l1: { own: [{ id: "f2", filename: "a.jpg", contentType: "image/jpeg", sizeBytes: 5 }], inherited: [{ id: "f9" }] } } });
  assert.deepEqual(lines.map((r) => r.fileId), ["f2"]);
  const pod = refsFromDataUrls("pod-", [{ id: "p", dataUrl: "data:image/jpeg;base64,/9j/AA==" }]);
  assert.equal(pod[0].name, "pod-photo-1.jpg");
  assert.equal(pod[0].mimeType, "image/jpeg");
  const rec = refsFromDataUrls("", { issuePhotos: ["data:image/png;base64,iVBORw==", "not-a-photo"], signature: "data:image/png;base64,iVBORw==", name: "x" });
  assert.deepEqual(rec.map((r) => r.name), ["issuePhotos-1.png", "signature.png"]);
  assert.equal(dedupeRefs([...rows, ...rows]).length, 1);
  assert.deepEqual([...decodeDataUrl("data:text/plain;base64,aGk=")], [104, 105]);
});

test("files: at most 10 attached and 15 MB in all (the PDF counts); the rest as links", () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ fileId: `f${i}`, name: `f${i}`, mimeType: "image/png", size: 1000 }));
  const a = planEmbeds(many, 0);
  assert.equal(a.embed.length, EMBED_FILES_MAX);
  assert.equal(a.linkOnly.length, 2);
  const big = planEmbeds([{ fileId: "b", name: "b", mimeType: "video/mp4", size: EMBED_TOTAL_MAX_BYTES - 10 }, { fileId: "c", name: "c", mimeType: "image/png", size: 5 }], 20);
  assert.deepEqual(big.embed.map((f) => f.fileId), ["c"]);
  assert.deepEqual(big.linkOnly.map((f) => f.fileId), ["b"]);
});

test("files: an image goes back as MCP image content, anything else (PDF, Excel, video) as an embedded resource", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(fileContent("u", "image/jpeg", bytes), { type: "image", data: "AQID", mimeType: "image/jpeg" });
  assert.deepEqual(fileContent("u", "video/mp4", bytes), { type: "resource", resource: { uri: "u", mimeType: "video/mp4", blob: "AQID" } });
});

test("files: a sales order returns its customer PO original (Scan PO uploads are file_assets type SO); a DO its POD", () => {
  assert.ok(FILE_SOURCES.sales_order.types.includes("SO"));
  assert.ok(FILE_SOURCES.delivery_order.pod);
  assert.ok(FILE_SOURCES.purchase_invoice.types.includes("PI"));
  assert.ok(FILE_SOURCES.product.types.includes("PRODUCT"));
});
