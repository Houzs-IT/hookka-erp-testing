import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { renderPurchaseOrderPdf } from "../src/api/lib/mcp-pdf.ts";
import { buildJobCardStickerPdf, qrMatrix } from "../src/api/lib/jobcard-sticker-pdf.ts";
import { planStickers, NOT_JOB_CARD_STICKER_DEPTS } from "../src/api/lib/mcp-stickers.ts";
import { stickersForDeptRows, oemMarkForSticker } from "../src/lib/jobcard-stickers.ts";

const isPdf = (bytes) => new TextDecoder().decode(bytes.slice(0, 5)) === "%PDF-";

test("get_pdf purchase-order: the page's own template renders on the server", () => {
  const po = {
    id: "p1", poNo: "PO-2612-001", supplierName: "ACME Foam", supplierId: "s1", status: "SUBMITTED",
    orderDate: "2026-12-01", expectedDate: "2026-12-10", totalSen: 200000, subtotalSen: 200000,
    items: [{ materialCode: "M1", materialName: "Foam 2in", quantity: 2, unitPriceSen: 100000, totalSen: 200000, unit: "PCS" }],
  };
  const r = renderPurchaseOrderPdf(po, "HOOKKA", undefined);
  assert.ok(isPdf(r.bytes));
  const text = new TextDecoder("latin1").decode(r.bytes);
  assert.ok(!/NaN/.test(text), "amounts are real numbers");
  assert.match(r.filename, /PO-2612-001/);
  const cancelled = renderPurchaseOrderPdf({ ...po, status: "CANCELLED" }, "HOOKKA", undefined);
  assert.ok(isPdf(cancelled.bytes));
});

const row = (over) => ({
  id: "po1:jc1", poId: "po1", jobCardId: "jc1", rowNo: 1, soId: "SO-1-01", salesOrderNo: "SO-1", salesOrderId: "so1",
  consignmentOrderId: "", customerPOId: "CPO-9", customerRef: "", customerSO: "", customerName: "Houzs Century",
  customerState: "SEL", model: "1030", productCode: "1030", wipKey: "", wip: "Divan 5FT", category: "BEDFRAME",
  wipType: "DIVAN", size: "5FT", colour: "GD8371-02", gap: '4"', divan: '10"', leg: '2"', totalHeight: '16"',
  qty: 1, piecesToCut: 1, specialOrder: "", ...over,
});
const poNos = new Map([["po1", "SO-2612-001-01"]]);

test("stickers: one per piece, FG sentinel on FAB_CUT, own job card elsewhere, QR to the given origin", () => {
  const wood = stickersForDeptRows([row({ piecesToCut: 2 })], poNos, "WOOD_CUT", { baseUrl: "https://erp.example" });
  assert.equal(wood.length, 2);
  assert.equal(wood[0].qrPayload, "https://erp.example/worker/scan?op=jc1&dept=WOOD_CUT&po=SO-2612-001-01&p=1&t=2");
  assert.deepEqual([wood[0].qty, wood[1].pieceNo, wood[1].totalPieces], [1, 2, 2]);
  const cut = stickersForDeptRows([row({ piecesToCut: 3 })], poNos, "FAB_CUT", { baseUrl: "https://erp.example" });
  assert.equal(cut.length, 1);
  assert.equal(cut[0].qrPayload, "https://erp.example/worker/scan?op=FG-FAB_CUT&po=SO-2612-001-01");
  const sofaCushion = stickersForDeptRows([row({ category: "SOFA", wipType: "CUSHION" })], poNos, "FAB_SEW", {});
  assert.equal(sofaCushion.length, 0, "a sofa cushion travels with the base sticker");
  const sew = stickersForDeptRows([row({ wipKey: "a::b::DIVAN" })], poNos, "FAB_SEW", { baseUrl: "https://erp.example" });
  assert.equal(sew[0].qrPayload, "https://erp.example/worker/scan?po=SO-2612-001-01&c=DIVAN");
});

test("OEM mark follows the customer's marking for the category", () => {
  const marks = new Map([["Houzs Century", { bedframe: "NONE", sofa: "TAG", accessory: "LABEL" }]]);
  assert.equal(oemMarkForSticker({ customerName: "Houzs Century", category: "SOFA" }, marks), "TAG");
  assert.equal(oemMarkForSticker({ customerName: "Houzs Century", category: "BEDFRAME" }, marks), "");
  assert.equal(oemMarkForSticker({ customerName: "Nobody", category: "SOFA" }, marks), "");
});

test("sticker PDF: one page per sticker, 50x75mm and 100x150mm pages", async () => {
  const small = stickersForDeptRows([row({ piecesToCut: 2 })], poNos, "WOOD_CUT", { baseUrl: "https://erp.example" });
  const large = stickersForDeptRows([row({ specialOrder: "no piping" })], poNos, "FAB_CUT", { baseUrl: "https://erp.example" });
  const bytes = await buildJobCardStickerPdf([...small, ...large], new Map(), undefined, oemMarkForSticker, null);
  assert.ok(isPdf(bytes));
  const pdf = await PDFDocument.load(bytes);
  const sizes = pdf.getPages().map((p) => p.getSize()).map(({ width, height }) => `${Math.round(width / 2.8346)}x${Math.round(height / 2.8346)}`);
  assert.deepEqual(sizes, ["50x75", "50x75", "100x150"]);
});

test("QR matrix: error correction Q with a 2-module quiet zone", () => {
  const m = qrMatrix("https://erp.example/worker/scan?op=jc1&dept=WOOD_CUT&po=SO-2612-001-01");
  assert.equal(m.dark(0, 0), false);
  assert.equal(m.dark(2, 2), true, "finder pattern starts after the quiet zone");
  assert.equal((m.size - 4 - 21) % 4, 0, "a real QR version size");
});

function fakeRead(order, { lookupStatus = 200 } = {}) {
  const asked = [];
  const read = async (path, query) => {
    asked.push({ path, query });
    if (path === "/api/production-orders/scan-lookup") {
      if (lookupStatus === 403) return { ok: false, status: 403, message: "Not available to your role." };
      return { ok: true, value: { success: true, data: order ? [{ id: order.id }] : [] } };
    }
    if (path === `/api/production-orders/${order?.id}`) return { ok: true, value: { success: true, data: order } };
    return { ok: false, status: 404, message: "nope" };
  };
  return { read, asked };
}

test("planStickers: refused lookup passes through; unknown code is 404", async () => {
  const denied = await planStickers(fakeRead(null, { lookupStatus: 403 }).read, "SO-1-01", null, "https://erp.example", "2026-12-12");
  assert.deepEqual([denied.ok, denied.status], [false, 403]);
  const none = await planStickers(fakeRead(null).read, "nope", null, "https://erp.example", "2026-12-12");
  assert.deepEqual([none.ok, none.status], [false, 404]);
});

test("planStickers: reads the order as the person with fresh=1 and skips FG / fibre depts", async () => {
  const order = {
    id: "po1", poNo: "SO-2612-001-01", productCode: "1030", productName: "1030 Bed", itemCategory: "BEDFRAME", quantity: 1,
    sizeLabel: "5FT", customerName: "Houzs Century", jobCards: [
      { id: "jc1", departmentCode: "WOOD_CUT", status: "WAITING", wipQty: 1, dueDate: "2026-12-20" },
      { id: "jc2", departmentCode: "PACKING", status: "WAITING", wipQty: 1, dueDate: "2026-12-21" },
    ],
  };
  const { read, asked } = fakeRead(order);
  const plan = await planStickers(read, "SO-2612-001-01", null, "https://erp.example", "2026-12-12");
  assert.equal(plan.ok, true);
  assert.deepEqual(asked[1], { path: "/api/production-orders/po1", query: { fresh: "1" } });
  assert.deepEqual(plan.skipped, ["PACKING"]);
  assert.ok(NOT_JOB_CARD_STICKER_DEPTS.has("FIBRE"));
  assert.ok(plan.stickers.every((s) => s.deptCode === "WOOD_CUT"));
});
