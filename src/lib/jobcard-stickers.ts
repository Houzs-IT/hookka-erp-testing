// ---------------------------------------------------------------------------
// jobcard-stickers.ts — the job-card stickers ONE department prints for a set
// of Production Sheet rows. Shared by the Production page (dept-tab Print, and
// Fab Sew stickers pulled from the Fab Cut tab) and the AI connector's
// get_sticker_pdf, so the sticker the connector draws carries exactly the
// fields and QR payload the page prints (owner 2026-12-12).
// ---------------------------------------------------------------------------
import { travelsWithBaseSticker } from "../pages/production/baserows-core";
import type { DeptRow } from "../pages/production/types";
import { generateCompartmentStickerData, generateStickerData } from "./qr-utils";
import { specialWords } from "./special-order-surcharge";

export type DeptSticker = {
  key: string;
  poNo: string;
  deptCode: string;
  jobCardId: string;
  wipName: string;
  wipCode: string;
  sizeLabel: string;
  qty: number;
  customerPOId: string;
  customerState: string;
  customerName: string;
  customerRef: string;
  salesOrderNo: string;
  model: string;
  wipType: string;
  category: string;
  colour: string;
  gap: string;
  divan: string;
  leg: string;
  totalHeight: string;
  specialOrder: string;
  pieceNo: number;
  totalPieces: number;
  qrPayload: string;
};

/** Departments printed on the 100x150mm card; every other job-card dept prints 50x75mm. */
export const LARGE_STICKER_DEPTS: ReadonlySet<string> = new Set(["FAB_CUT", "FAB_SEW"]);

/**
 * The stickers `dept` prints for `rows` (that dept's Production Sheet rows).
 * `baseUrl` = the ERP origin the QR links to (the page passes nothing and the
 * QR helpers use the browser origin). `keyPrefix` only keeps React keys apart.
 */
export function stickersForDeptRows(
  rows: readonly DeptRow[],
  poNoById: ReadonlyMap<string, string>,
  dept: string,
  opts: { keyPrefix?: string; baseUrl?: string } = {},
): DeptSticker[] {
  const stickers: DeptSticker[] = [];
  const prefix = opts.keyPrefix ?? "";
  for (const row of rows) {
    const poNo = poNoById.get(row.poId);
    if (poNo === undefined) continue;
    // A sofa's Back Cushion / Armrest / Headrest is sewn with the base: the
    // BASE sticker travels with the assembly (Wei Siang 2026-05-15).
    if ((dept === "FAB_SEW" || dept === "FAB_CUT") && travelsWithBaseSticker(row)) continue;
    // FAB_CUT / FAB_SEW: the FG-<DEPT> sentinel completes the whole variant in
    // one scan (Wei Siang 2026-06-03); other depts scan their own job card.
    const opId = dept === "FAB_SEW" ? "FG-FAB_SEW" : dept === "FAB_CUT" ? "FG-FAB_CUT" : row.jobCardId;
    // One sticker per piece to cut (BUG-2026-06-01-001), except FAB_CUT (one
    // per variant) and a sofa BASE on FAB_SEW (the whole variant, 2026-06-06).
    const pieceCount = dept === "FAB_CUT" || (dept === "FAB_SEW" && row.wipType === "BASE") ? 1 : Math.max(1, row.piecesToCut || 1);
    const displayQty = pieceCount > 1 ? 1 : Math.max(1, row.piecesToCut || 1);
    // FAB_SEW BASE shows the variant-qualified product code (5540-1A(LHF)).
    const wipName = dept === "FAB_SEW" && row.wipType === "BASE" ? row.productCode || row.model || row.wip || "" : row.wip;
    // FAB_SEW: the short compartment subtype keeps the QR low-density (v5).
    const fsCompartment = dept === "FAB_SEW" ? (row.wipKey || "").split("::")[2] || "" : "";
    for (let p = 1; p <= pieceCount; p++) {
      const piece = pieceCount > 1 ? p : undefined;
      const total = pieceCount > 1 ? pieceCount : undefined;
      const qrPayload =
        dept !== "FAB_SEW"
          ? generateStickerData(poNo, dept, opId, "/worker/scan", piece, total, opts.baseUrl)
          : fsCompartment
            ? generateCompartmentStickerData(poNo, fsCompartment, "/worker/scan", piece, total, opts.baseUrl)
            : generateStickerData(poNo, "FAB_SEW", row.jobCardId, "/worker/scan", piece, total, opts.baseUrl);
      stickers.push({
        key: `${prefix}${pieceCount > 1 ? `${row.id}:${p}` : row.id}`,
        poNo,
        deptCode: dept,
        jobCardId: opId,
        wipName,
        wipCode: "",
        sizeLabel: row.size || "",
        qty: displayQty,
        customerPOId: row.customerPOId || "",
        customerState: row.customerState || "",
        customerName: row.customerName || "",
        customerRef: row.customerRef || "",
        salesOrderNo: row.salesOrderNo || "",
        model: row.model || "",
        wipType: row.wipType || "",
        category: row.category || "",
        colour: row.colour || "",
        gap: row.gap || "",
        divan: row.divan || "",
        leg: row.leg || "",
        totalHeight: row.totalHeight || "",
        specialOrder: specialWords(row.specialOrder),
        pieceNo: p,
        totalPieces: pieceCount,
        qrPayload,
      });
    }
  }
  return stickers;
}

/** OEM Tag / Label for a sticker: the customer's marking for this product category, or "". */
export function oemMarkForSticker(
  s: { customerName?: string; category?: string },
  marks: ReadonlyMap<string, { bedframe: string; sofa: string; accessory: string }>,
): string {
  const cat = (s.category || "").toUpperCase();
  const key = cat === "BEDFRAME" ? "bedframe" : cat === "SOFA" ? "sofa" : cat === "ACCESSORY" ? "accessory" : "";
  if (!key) return "";
  const v = marks.get(s.customerName || "")?.[key];
  return v === "TAG" || v === "LABEL" ? v : "";
}
