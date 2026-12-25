// PR L: propose_from_document (a photo / PDF -> a DRAFT document) and
// propose_attachment (one photo / PDF -> one record, high tier, its own fence).
// ZZTEST fixtures only.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const at = await import("../src/api/lib/mcp-attachments.ts");
const di = await import("../src/api/lib/mcp-doc-intake.ts");

// Tiny real files (headers only), base64.
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
// Minimal well-formed files: JPEG = SOI, APP0, SOS + scan data (with a stuffed FF00), EOI; PNG = signature, IHDR, IEND.
const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd9];
const JPEG = b64(JPEG_BYTES);
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return [...len, ...Buffer.from(type), ...data, 0, 0, 0, 0];
};
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]), ...chunk("IDAT", [1, 2, 3]), ...chunk("IEND", [])];
const PNG = b64(PNG_BYTES);
const pdfOf = (body) => b64([...Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R ${body} >> endobj\n%%EOF\n`)]);
const PDF = pdfOf("");
const EXE = b64([...Buffer.from("MZ"), ...new Array(60).fill(4)]);
const HTML = b64([...Buffer.from("<html><script>x</script>"), ...new Array(40).fill(32)]);

const SEED = {
  "/api/suppliers": [{ id: "zz-s-1", code: "ZZTEST-S-1", name: "ZZTEST Supplier X" }, { id: "zz-s-2", code: "ZZTEST-S-2", name: "ZZTEST Supplier Y" }],
  "/api/customers": [{ id: "zz-c-1", code: "ZZTEST-C-1", name: "ZZTEST Customer A", deliveryHubs: [] }],
  "/api/purchase-orders": [{ id: "zz-po-1", poNo: "ZZTEST-PO-1", supplierId: "zz-s-1", status: "SUBMITTED" }],
  "/api/purchase-orders/zz-po-1": { id: "zz-po-1", poNo: "ZZTEST-PO-1", supplierId: "zz-s-1", items: [{ id: "zz-poi-1", materialCode: "ZZTEST-RM-1", materialName: "ZZTEST foam", supplierSku: "SKU-1" }] },
  "/api/raw-materials": [{ id: "zz-rm-2", code: "ZZTEST-RM-2", name: "ZZTEST fabric" }],
  "/api/products": [{ id: "zz-p-1", code: "ZZTEST-P-1", name: "ZZTEST bedframe", category: "BEDFRAME" }],
  "/api/delivery-orders": [{ id: "zz-do-1", doNo: "ZZTEST-DO-1", status: "DISPATCHED" }, { id: "zz-do-2", doNo: "ZZTEST-DO-2", status: "CANCELLED" }],
  "/api/purchase-invoices": [{ id: "zz-pi-1", piNo: "ZZTEST-PI-1", status: "DRAFT" }],
  "/api/accounting/payment-vouchers": [{ id: "zz-pv-1", pvNo: "ZZTEST-PV-1", status: "DRAFT" }],
};

function read(path, query) {
  const v = SEED[path];
  if (v === undefined) return Promise.resolve({ status: 404, body: { success: false } });
  if (!Array.isArray(v)) return Promise.resolve({ status: 200, body: { success: true, data: v } });
  const q = String(query?.search ?? "").toLowerCase();
  const rows = q ? v.filter((r) => Object.values(r).some((x) => String(x).toLowerCase().includes(q))) : v;
  return Promise.resolve({ status: 200, body: { success: true, data: rows } });
}

async function harness() {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ch.catalogModules()) {
    db.kv.set(ch.moduleSwitchKey(m.module, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m.module, true), JSON.stringify({ enabled: true }));
  }
  for (const m of ["accounting", "purchase-orders", "purchase-invoices", "delivery-orders", "grn"]) {
    db.kv.set(ch.moduleSwitchKey(m, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m, true), JSON.stringify({ enabled: true }));
  }
  const writes = [];
  const deps = {
    db,
    tokenId: "t1",
    userId: "zztest-u1",
    userName: "ZZTEST Clerk",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-17T02:00:00Z"),
    can: async () => true,
    read,
    write: async (_id, req) => {
      writes.push(req);
      return { status: 201, body: { success: true, data: { id: "zz-new-1" } } };
    },
  };
  return { deps, writes };
}

// ── propose_from_document ───────────────────────────────────────────────────

test("supplier invoice: party, PO and lines matched; a DRAFT purchase invoice proposed at HIGH tier", async () => {
  const { deps, writes } = await harness();
  const args = { kind: "supplier_invoice", party: "ZZTEST Supplier X", document_no: "ZZTEST-INV-77", date: "2026-12-15", po_number: "ZZTEST-PO-1", lines: [{ code: "SKU-1", qty: 4, unit_price_rm: 12.5 }, { code: "ZZTEST-RM-2", qty: 2, unit_price_rm: 3 }] };
  const d = await di.draftFromDocument(read, args);
  assert.equal(d.ok, true);
  assert.equal(d.draft.ready, true);
  assert.deepEqual(d.draft.unmatched, []);
  assert.equal(d.draft.lines[0].matched.materialCode, "ZZTEST-RM-1", "matched on the PO by supplier SKU");
  const p = await wa.proposeChange(deps, "propose_from_document", args);
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high", "money: waits for the in-app Approve");
  assert.match(p.summary, /Draft purchase invoice/);
  assert.equal(writes.length, 0, "nothing written at propose");
  const pend = [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).find((x) => x.name === "propose_from_document");
  assert.equal(pend.requests[0].path, "/api/purchase-invoices");
  assert.equal(pend.requests[0].body.status, "DRAFT");
  assert.equal(pend.requests[0].body.purchaseOrderId, "zz-po-1");
});

test("unmatched supplier, PO or line: listed, nothing proposed", async () => {
  const { deps, writes } = await harness();
  const d = await di.draftFromDocument(read, { kind: "supplier_do", party: "ZZTEST Nobody", po_number: "ZZTEST-PO-9", lines: [{ code: "ZZTEST-RM-404", qty: 1 }] });
  assert.equal(d.draft.ready, false);
  assert.equal(d.draft.unmatched.length, 3);
  assert.match(d.draft.unmatched.join("|"), /No supplier matches/);
  const p = await wa.proposeChange(deps, "propose_from_document", { kind: "supplier_invoice", party: "ZZTEST Supplier X", lines: [{ code: "ZZTEST-RM-2", qty: 1 }] });
  assert.equal(p.ok, false, "an invoice line without a price is unmatched");
  assert.match(p.text, /unit price/);
  // The PO of another supplier is refused.
  const other = await di.draftFromDocument(read, { kind: "supplier_do", party: "ZZTEST Supplier Y", po_number: "ZZTEST-PO-1", lines: [{ code: "ZZTEST-RM-2", qty: 1 }] });
  assert.match(other.draft.unmatched.join("|"), /another supplier/);
  assert.equal(writes.length, 0);
});

test("supplier DO -> DRAFT GRN; skip_unmatched_lines leaves the rest out with a warning", async () => {
  const { deps } = await harness();
  const p = await wa.proposeChange(deps, "propose_from_document", { kind: "supplier_do", party: "ZZTEST-S-1", document_no: "ZZTEST-DO-S1", po_number: "ZZTEST-PO-1", skip_unmatched_lines: true, lines: [{ code: "ZZTEST-RM-1", qty: 5 }, { code: "ZZTEST-RM-404", qty: 1 }] });
  assert.equal(p.ok, true, p.text);
  assert.ok(p.warnings.some((w) => /left out/.test(w)));
  const pend = [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).find((x) => x.name === "propose_from_document");
  assert.equal(pend.requests[0].path, "/api/grn");
  assert.equal(pend.requests[0].body.status, "DRAFT");
  assert.deepEqual(pend.requests[0].body.items.map((i) => [i.materialCode, i.receivedQty, i.poItemId]), [["ZZTEST-RM-1", 5, "zz-poi-1"]]);
});

test("customer PO -> DRAFT sales order through propose_sales_order's builder", async () => {
  const { deps } = await harness();
  const d = await di.draftFromDocument(read, { kind: "customer_po", party: "ZZTEST Customer A", document_no: "ZZTEST-CPO-1", lines: [{ code: "ZZTEST-P-1", qty: 2 }, { code: "ZZTEST-P-404", qty: 1 }] });
  assert.deepEqual(d.draft.unmatched, ["line 2: no product with code ZZTEST-P-404"]);
  const p = await wa.proposeChange(deps, "propose_from_document", { kind: "customer_po", party: "ZZTEST Customer A", document_no: "ZZTEST-CPO-1", lines: [{ code: "ZZTEST-P-1", qty: 2 }] });
  assert.equal(p.ok, true, p.text);
  const pend = [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).find((x) => x.name === "propose_from_document");
  assert.equal(pend.requests[0].path, "/api/sales-orders");
  assert.equal(pend.requests[0].body.customerPOId, "ZZTEST-CPO-1");
});

// ── propose_attachment ──────────────────────────────────────────────────────

test("file checks: allowlisted types whose content matches, 5 MB cap, nothing executable", () => {
  assert.equal(at.attachmentFileError("image/jpeg", JPEG, "pod.jpg"), null);
  assert.equal(at.attachmentFileError("image/png", PNG, "x.png"), null);
  assert.equal(at.attachmentFileError("application/pdf", PDF, "inv.pdf"), null);
  assert.match(at.attachmentFileError("application/pdf", PDF, "inv.pdf", true), /photos only/);
  assert.match(at.attachmentFileError("image/jpeg", PNG, "x.jpg"), /not the image\/jpeg/);
  assert.match(at.attachmentFileError("image/jpeg", EXE, "x.jpg"), /program/);
  assert.match(at.attachmentFileError("image/jpeg", HTML, "x.jpg"), /program|web page/);
  assert.match(at.attachmentFileError("image/jpeg", JPEG, "x.exe"), /program or script/);
  assert.match(at.attachmentFileError("text/html", HTML, "x.html"), /Only JPEG/);
  assert.match(at.attachmentFileError("image/svg+xml", JPEG, "x.svg"), /Only JPEG/);
  const big = Buffer.alloc(5 * 1024 * 1024 + 10, 1);
  big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff;
  assert.match(at.attachmentFileError("image/jpeg", big.toString("base64"), "big.jpg"), /at most 5 MB/);
  assert.equal(at.safeFileName("../../etc/passwd", "application/pdf"), "passwd.pdf");
  // Active PDF content is refused, also with #xx-encoded names; a plain PDF passes.
  for (const bad of ["/OpenAction 3 0 R", "/AA << /O 4 0 R >>", "/Names << /JavaScript 5 0 R >>", "/S /JS (app.alert(1))", "/S /Launch /F (cmd.exe)", "/J#61vaScript 6 0 R", "/Names << /EmbeddedFiles 7 0 R >>", "/S /GoToR /F (ZZTEST.pdf)"]) {
    assert.match(at.attachmentFileError("application/pdf", pdfOf(bad), "x.pdf"), /active content/, bad);
  }
  assert.equal(at.attachmentFileError("application/pdf", pdfOf("/Title (ZZTEST JSON AAA invoice) /JSONish 1"), "x.pdf"), null, "only the exact names");
  // Data after the image's end marker is refused (a file hidden behind a photo); zero padding is fine.
  assert.match(at.attachmentFileError("image/jpeg", b64([...JPEG_BYTES, ...Buffer.from("PK\x03\x04hidden")]), "x.jpg"), /after the end of the JPEG/);
  assert.match(at.attachmentFileError("image/png", b64([...PNG_BYTES, ...Buffer.from("<script>")]), "x.png"), /after the end of the PNG/);
  assert.equal(at.attachmentFileError("image/jpeg", b64([...JPEG_BYTES, 0, 0, 0]), "x.jpg"), null);
  assert.match(at.attachmentFileError("image/jpeg", b64(JPEG_BYTES.slice(0, -2)), "x.jpg"), /no end marker/);
  assert.match(at.attachmentFileError("image/png", b64(PNG_BYTES.slice(0, -12)), "x.png"), /no end marker|cut short/);
  const webp = (extra) => {
    const body = [...Buffer.from("WEBPVP8 "), 4, 0, 0, 0, 1, 2, 3, 4];
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    return b64([...Buffer.from("RIFF"), ...size, ...body, ...extra]);
  };
  assert.equal(at.attachmentFileError("image/webp", webp([]), "x.webp"), null);
  assert.match(at.attachmentFileError("image/webp", webp([...Buffer.from("MZhidden")]), "x.webp"), /after the end of the WebP/);
});

test("propose_attachment: POD photo is HIGH, one upload request, nothing written; the raw routes stay never", async () => {
  const { deps, writes } = await harness();
  const p = await wa.proposeChange(deps, "propose_attachment", { target: "pod", number: "ZZTEST-DO-1", file_name: "pod.jpg", mime_type: "image/jpeg", base64: JPEG });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.doesNotMatch(p.summary, new RegExp(JPEG.slice(0, 20).replace(/[+/]/g, "\\$&")), "the file content is never in the summary");
  assert.equal(writes.length, 0);
  for (const [m, path] of [["POST", "/api/delivery-orders/zz-do-1/pod-photos"], ["POST", "/api/accounting/payment-vouchers/zz-pv-1/attachments"], ["POST", "/api/files"]]) {
    assert.equal(ch.matchRoute(m, path).route.tier, "never", path);
    const g = await wa.proposeChange(deps, "propose_change", { method: m, path, body: { dataUrl: `data:image/jpeg;base64,${JPEG}` } });
    assert.equal(g.ok, false, `generic ${path}`);
  }
  // A POD takes photos only; a cancelled DO takes none; an exe is refused.
  assert.equal((await wa.proposeChange(deps, "propose_attachment", { target: "pod", number: "ZZTEST-DO-1", mime_type: "application/pdf", base64: PDF })).ok, false);
  assert.equal((await wa.proposeChange(deps, "propose_attachment", { target: "pod", number: "ZZTEST-DO-2", mime_type: "image/jpeg", base64: JPEG })).ok, false);
  assert.equal((await wa.proposeChange(deps, "propose_attachment", { target: "pv", number: "ZZTEST-PV-1", mime_type: "application/pdf", base64: EXE })).ok, false);
});

test("propose_attachment: PV / PO / PI go to their own upload shapes; the fence refuses any other shape", async () => {
  const { deps } = await harness();
  for (const [target, number, path] of [["pv", "ZZTEST-PV-1", "/api/accounting/payment-vouchers/zz-pv-1/attachments"], ["po", "ZZTEST-PO-1", "/api/files"], ["pi", "ZZTEST-PI-1", "/api/files"]]) {
    const p = await wa.proposeChange(deps, "propose_attachment", { target, number, file_name: "doc.pdf", mime_type: "application/pdf", base64: PDF });
    assert.equal(p.ok, true, `${target}: ${p.text}`);
    const pend = [...deps.db.rows.values()].map((r) => JSON.parse(r.payload_json ?? "{}")).filter((x) => x.name === "propose_attachment").pop();
    assert.equal(pend.requests[0].path, path);
  }
  const up = { as: "multipart", fileName: "a.pdf", mime: "application/pdf", b64: PDF, fields: { resourceType: "SO", resourceId: "x" } };
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/files", body: {}, upload: up }).ok, true, "SO files are an AI attachment target");
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/files", body: {}, upload: { ...up, fields: { resourceType: "equipment", resourceId: "x" } } }).ok, false, "a file type that is not a target");
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/products/zz/image", body: {}, upload: { ...up, fields: undefined } }).ok, false);
  assert.equal(ch.changeRequestAllowed({ method: "POST", path: "/api/files", body: {}, upload: { ...up, fields: { resourceType: "PO", resourceId: "x", extra: "1" } } }).ok, false);
  // Only propose_attachment may carry a file.
  const smuggled = await wa.proposeChange(deps, "propose_change", { method: "POST", path: "/api/files", body: {}, upload: up });
  assert.equal(smuggled.ok, false);
});

test("execute: the approved attachment reaches the writer with its file; a tampered file is refused before any write", async () => {
  const { deps, writes } = await harness();
  const run = (upload) => ch.runChange({ ...deps, audit: async () => {} }, "mcpa_x", { name: "propose_attachment", module: "delivery-orders", tier: "high", requests: [{ method: "POST", path: "/api/delivery-orders/zz-do-1/pod-photos", body: {}, upload }], docs: [], title: "t" });
  const ok = await run({ as: "dataUrl", fileName: "pod.jpg", mime: "image/jpeg", b64: JPEG });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].upload.mime, "image/jpeg");
  const bad = await run({ as: "dataUrl", fileName: "pod.jpg", mime: "image/jpeg", b64: EXE });
  assert.equal(bad.ok, false);
  assert.equal(writes.length, 1);
  // The writer builds the route's own body: a data URL for a POD, a multipart form otherwise.
  assert.match(at.uploadBody({ as: "dataUrl", fileName: "p.jpg", mime: "image/jpeg", b64: JPEG }).json.dataUrl, /^data:image\/jpeg;base64,/);
  const form = at.uploadBody({ as: "multipart", fileName: "a.pdf", mime: "application/pdf", b64: PDF, fields: { resourceType: "PO", resourceId: "zz-po-1" } }).form;
  assert.equal(form.get("resourceType"), "PO");
  assert.equal(form.get("file").type, "application/pdf");
});
