import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  pickDocument, documentDigest, pdfResource, refsFromFileRows, refsFromLineFiles, refsFromDataUrls,
  dedupeRefs, fileContent, decodeDataUrl, DOCUMENT_KINDS, FILE_SOURCES, fileList, fileRefId, parseFileRefId, findFile,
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

test("get_document lists files (no bytes); get_file ids name the record and the file", () => {
  const refs = [{ fileId: "f1", name: "PO scan.pdf", mimeType: "application/pdf", size: 2048 }, { name: "pod-photo-1.jpg", mimeType: "image/jpeg", size: 10, dataUrl: "data:image/jpeg;base64,AA==" }];
  const list = fileList("sales_order", "so1", refs);
  assert.deepEqual(list, [
    { fileId: "sales_order:so1:ff1", name: "PO scan.pdf", mimeType: "application/pdf", sizeKB: 2 },
    { fileId: "sales_order:so1:dpod-photo-1.jpg", name: "pod-photo-1.jpg", mimeType: "image/jpeg", sizeKB: 0 },
  ]);
  assert.ok(list.every((f) => !("dataUrl" in f) && !("blob" in f)));
  const p = parseFileRefId("sales_order:so1:ff1");
  assert.deepEqual(p, { kind: "sales_order", recordId: "so1", key: "ff1" });
  assert.equal(findFile(refs, p.key), refs[0]);
  assert.equal(findFile(refs, "ff999"), null, "a file not on the record is refused");
  assert.equal(parseFileRefId("f1"), null);
  assert.equal(parseFileRefId("sales_order:so1:../x"), null);
  assert.equal(fileRefId("delivery_order", "do1", refs[1]), "delivery_order:do1:dpod-photo-1.jpg");
});

test("get_file re-reads the owning record as the person before any file, and serves only a file on its list", () => {
  const src = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("async function getFileTool"), src.indexOf("async function getDocumentTool"));
  assert.ok(block.indexOf("readValue(c, token, `${api}/") < block.indexOf("documentFiles("));
  assert.match(block, /if \(!read\.ok\) return/);
  assert.match(block, /findFile\(/);
  const doc = src.slice(src.indexOf("async function getDocumentTool"), src.indexOf("function structured("));
  assert.doesNotMatch(doc, /fileBytes\(|fileContent\(/, "get_document never sends file bytes");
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
