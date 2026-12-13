// Owner 2026-12-13: every connector file reply is the file itself, never a link;
// over 10 MB it comes in parts (PDF by pages, anything else by bytes); over 100 MB refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { FILE_MAX_BYTES, filePart, fileUri, PART_MAX_BYTES, partArg, safeName } from "../src/api/lib/mcp-file-parts.ts";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const fromB64 = (b64) => Uint8Array.from(Buffer.from(b64, "base64"));
const sameBytes = (a, b) => a.byteLength === b.byteLength && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
function patterned(size) {
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) out[i] = (i * 31) % 253;
  return out;
}
const input = (over) => ({ bytes: new Uint8Array(8), fileName: "f.bin", mimeType: "application/octet-stream", uriKind: "grn", uriId: "g-1", part: 1, callFor: (k) => `get_file {id: "x", part: ${k}}`, ...over });
const blobOf = (r) => (r.ok && r.item.type === "resource" ? fromB64(r.item.resource.blob) : new Uint8Array());
const noUrl = (r) => assert.doesNotMatch(JSON.stringify(r), /https?:\/\//);

async function manyPagePdf(pages, bytesPerPage) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage([200, 200]);
    const filler = new TextEncoder().encode(`% page ${i + 1}\n${"%".padEnd(bytesPerPage, String.fromCharCode(97 + (i % 26)))}\n`);
    page.node.addContentStream(doc.context.register(doc.context.stream(filler)));
  }
  return doc.save();
}

test("filePart: a small image is an MCP image item, no URL anywhere", async () => {
  const png = fromB64(PNG_B64);
  const r = await filePart(input({ bytes: png, fileName: "pod.png", mimeType: "image/png" }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.item, { type: "image", data: PNG_B64, mimeType: "image/png" });
  assert.deepEqual({ ...r.meta, partSize: 0 }, { fileName: "pod.png", mimeType: "image/png", size: png.byteLength, parts: 1, part: 1, partName: "pod.png", partSize: 0 });
  noUrl(r);
});

test("filePart: a small PDF and a small xlsx are resources carrying the bytes under a stable non-secret uri", async () => {
  const pdf = await manyPagePdf(2, 100);
  const p = await filePart(input({ bytes: pdf, fileName: "SO-2611-011.pdf", mimeType: "application/pdf" }));
  assert.equal(p.item.type, "resource");
  assert.equal(p.item.resource.uri, "hookka-file://grn/g-1/SO-2611-011.pdf");
  assert.equal(p.item.resource.mimeType, "application/pdf");
  assert.ok(sameBytes(blobOf(p), pdf));
  const x = await filePart(input({ bytes: new Uint8Array([0x50, 0x4b, 3, 4]), fileName: "list.xlsx", mimeType: XLSX }));
  assert.equal(x.item.type, "resource");
  assert.equal(x.item.resource.mimeType, XLSX);
  noUrl(p);
  noUrl(x);
  assert.equal(fileUri("so", "SO 1/2", "a b.pdf"), "hookka-file://so/SO-1-2/a-b.pdf");
});

test("filePart: a 25 MB PDF of many pages comes as whole PDFs by pages; part 2 re-parses and the page counts add up", { timeout: 120_000 }, async () => {
  const pdf = await manyPagePdf(25, 1024 * 1024);
  assert.ok(pdf.byteLength > 25 * 1024 * 1024);
  const first = await filePart(input({ bytes: pdf, fileName: "big.pdf", mimeType: "application/pdf" }));
  assert.equal(first.ok, true, first.message);
  assert.ok(first.meta.parts >= 3, `parts ${first.meta.parts}`);
  assert.match(first.meta.next, /part: 2/);
  let pages = 0;
  for (let k = 1; k <= first.meta.parts; k += 1) {
    const r = await filePart(input({ bytes: pdf, fileName: "big.pdf", mimeType: "application/pdf", part: k }));
    assert.equal(r.ok, true, r.message);
    const bytes = blobOf(r);
    assert.ok(bytes.byteLength <= PART_MAX_BYTES);
    const doc = await PDFDocument.load(bytes);
    assert.equal(r.meta.partName, `big-pages-${r.meta.pages}-of-25.pdf`);
    assert.equal(r.item.resource.mimeType, "application/pdf");
    if (k === 2) assert.ok(doc.getPageCount() > 0);
    pages += doc.getPageCount();
    noUrl(r);
  }
  assert.equal(pages, 25);
});

test("filePart: a 25 MB binary comes in byte parts; joining them in order gives the original bytes", { timeout: 120_000 }, async () => {
  const bin = patterned(25 * 1024 * 1024);
  const parts = [];
  for (let k = 1; k <= 3; k += 1) {
    const r = await filePart(input({ bytes: bin, fileName: "video.mp4", mimeType: "video/mp4", part: k }));
    assert.equal(r.ok, true, r.message);
    assert.equal(r.meta.parts, 3);
    assert.equal(r.meta.part, k);
    assert.equal(r.meta.partName, `video.mp4.part${k}of3`);
    assert.equal(r.meta.size, bin.byteLength);
    assert.ok(r.meta.howToJoin.includes('copy /b "video.mp4.part1of3"+"video.mp4.part2of3"+"video.mp4.part3of3" "video.mp4"'));
    assert.equal(r.item.resource.mimeType, "application/octet-stream");
    parts.push(blobOf(r));
    noUrl(r);
  }
  assert.ok(sameBytes(Buffer.concat(parts), bin));
  const past = await filePart(input({ bytes: bin, part: 4 }));
  assert.equal(past.ok, false);
  assert.equal(past.status, 400);
});

test("filePart: a PDF over 10 MB that pdf-lib cannot read falls back to byte parts", async () => {
  const broken = new Uint8Array(PART_MAX_BYTES + 10);
  broken.set(new TextEncoder().encode("%PDF-1.7 not really"));
  const r = await filePart(input({ bytes: broken, fileName: "scan.pdf", mimeType: "application/pdf" }));
  assert.equal(r.ok, true);
  assert.equal(r.meta.parts, 2);
  assert.equal(r.meta.partName, "scan.pdf.part1of2");
});

test("names and uris: only letters, digits, - _ . ; spaces, %, slashes and Chinese become one '-', never percent-encoded", async () => {
  assert.equal(safeName("HC-SO-2611-068-Qi Qi Chong.pdf"), "HC-SO-2611-068-Qi-Qi-Chong.pdf");
  assert.equal(safeName("HC-SO-2611-068-Qi%20Qi%20Chong.pdf"), "HC-SO-2611-068-Qi-20Qi-20Chong.pdf");
  assert.equal(safeName(" /a b%c\\d/ 陈 小明 .xlsx"), "a-b-c-d.xlsx");
  assert.equal(safeName("陈小明.pdf"), "file.pdf");
  assert.equal(safeName(""), "file");
  assert.equal(safeName(`${"x".repeat(300)}.pdf`), `${"x".repeat(120)}.pdf`);
  assert.equal(fileUri("sales_order", "SO-2611-068", "SO-2611-068 Qi Qi Chong.pdf"), "hookka-file://sales_order/SO-2611-068/SO-2611-068-Qi-Qi-Chong.pdf");
  const r = await filePart(input({ bytes: new Uint8Array([1, 2, 3]), fileName: "PO scan / 陈 100%.pdf", mimeType: "application/pdf", uriKind: "purchase_order", uriId: "po 1" }));
  assert.equal(r.meta.fileName, "PO-scan-100.pdf");
  assert.equal(r.meta.partName, "PO-scan-100.pdf");
  assert.equal(r.item.resource.uri, "hookka-file://purchase_order/po-1/PO-scan-100.pdf");
  const big = await filePart(input({ bytes: new Uint8Array(PART_MAX_BYTES + 1), fileName: "clip 陈 1.mp4", part: 2 }));
  assert.equal(big.meta.partName, "clip-1.mp4.part2of2");
  assert.ok(big.meta.howToJoin.includes('copy /b "clip-1.mp4.part1of2"+"clip-1.mp4.part2of2" "clip-1.mp4"'));
  for (const v of [r, big]) assert.doesNotMatch(JSON.stringify(v.meta) + JSON.stringify(v.item.resource.uri), /%|\s(?=[^"]*\.(pdf|mp4))/);
});

test("filePart: over 100 MB nothing is sent; a part past the end is refused; part must be a whole number", async () => {
  assert.deepEqual(await filePart(input({ bytes: new Uint8Array(FILE_MAX_BYTES + 1), fileName: "huge.mov" })), { ok: false, status: 413, message: "huge.mov is 100.0 MB, over the 100.0 MB the connector can send. It is not sent." });
  const r = await filePart(input({ part: 2 }));
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
  assert.deepEqual([partArg(undefined), partArg(2), partArg("3"), partArg(0), partArg(1.5), partArg("x")], [1, 2, 3, null, null, null]);
});

test("connector: no file tool stores a temporary copy or hands out a download link any more", () => {
  const src = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /uploadPdfAndSign|uploadExportAndSign|signedDownloadUrl|putFile\(|downloadUrl|expiresInMinutes: 15|15-minute/);
  for (const tool of ["get_pdf", "get_file", "get_sticker_pdf", "export_excel"]) {
    const at = src.indexOf(`name: "${tool}"`);
    const entry = src.slice(at, src.indexOf("annotations:", at));
    assert.match(entry, /part: PART_PARAM/, `${tool} takes part`);
    assert.match(entry, /never a link/, `${tool} says it returns the file itself`);
  }
  for (const fn of ["async function getFileTool", "async function stickerPdfTool", "async function getDocumentTool", "async function exportExcel"]) {
    const at = src.indexOf(fn);
    assert.ok(at > 0, fn);
    const body = src.slice(at, src.indexOf("\n}\n", at));
    assert.match(body, /filePart\(|fileStep\(/, `${fn} sends through filePart`);
  }
  const pdf = readFileSync(new URL("../src/api/lib/mcp-pdf.ts", import.meta.url), "utf8");
  assert.doesNotMatch(pdf, /signedDownloadUrl|putFile/);
});
