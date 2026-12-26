// What the phone posts to finish one scanned sticker. Single scan and the
// scanned list ("Scan many") use this one rule, so both finish the same cards.

export type ScanCtx = {
  order: { id: string };
  jobCard: { id: string; departmentCode: string; wipKey?: string; status?: string };
  piece?: { pieceNo: number; totalPieces: number };
  wipKey?: string;
  wholeCard?: boolean;
  outsource?: boolean;
};

export type ScanCall = {
  route: "scan-complete" | "scan-complete-dept" | "scan-complete-shared";
  body: { jobCardId?: string; pieceNo?: number; completeWholeCard?: boolean; deptCode?: string; wipKey?: string };
};

export function buildScanCall(ctx: ScanCtx): ScanCall {
  // Schedule code (Code 128): the exact card is known, so the whole card is
  // completed through /scan-complete, whatever its department.
  if (ctx.wholeCard) return { route: "scan-complete", body: { jobCardId: ctx.jobCard.id, completeWholeCard: true } };
  // FG-level merged sticker: the card id is the sentinel "FG-<DEPT>". FG-FAB_SEW
  // is the SHARED Sew/Uph sticker (the department is the scanning worker's);
  // a real card id is the per-piece route below.
  const cardDept = (ctx.jobCard.departmentCode || "").toUpperCase();
  const fgDept = /^FG-([A-Z_]+)$/.exec(ctx.jobCard.id)?.[1];
  // Route by the card's DEPARTMENT, not just the sticker shape, so a typed entry
  // also reaches the fan-out routes. A Sew/Uph card falls back to its own
  // wipKey; an FG sentinel keeps none (whole department).
  const wipKey =
    ctx.wipKey ?? (!fgDept && (cardDept === "FAB_SEW" || cardDept === "UPHOLSTERY") ? ctx.jobCard.wipKey : undefined);
  if (wipKey || fgDept === "FAB_SEW" || cardDept === "FAB_SEW" || cardDept === "UPHOLSTERY") {
    // wipKey: only THIS compartment. pieceNo: which physical piece (from p=).
    return { route: "scan-complete-shared", body: { ...(wipKey ? { wipKey } : {}), pieceNo: ctx.piece?.pieceNo } };
  }
  if (fgDept === "FAB_CUT" || cardDept === "FAB_CUT") return { route: "scan-complete-dept", body: { deptCode: "FAB_CUT" } };
  // pieceNo binds the sticker to its piece slot; the server takes 1 without it.
  return { route: "scan-complete", body: { jobCardId: ctx.jobCard.id, pieceNo: ctx.piece?.pieceNo } };
}

/**
 * One scan finishes the whole row, however many stickers it has (owner
 * 2026-12-26). Not in Packing, where every box gets its own rack, and not for an
 * outsource worker, who hands back every sticker they were given.
 */
export const oneScanFinishes = (dept: string, outsource?: boolean): boolean => dept !== "PACKING" && !outsource;

/** Two stickers that would finish the same thing have the same key: every sticker
 *  of a row, where one scan finishes the row. Once the row is finished a sticker
 *  only adds a name to its own piece, so there each piece counts by itself. */
export function scanKey(ctx: ScanCtx): string {
  const { route, body } = buildScanCall(ctx);
  const { departmentCode, status } = ctx.jobCard;
  const finished = status === "COMPLETED" || status === "TRANSFERRED";
  const piece = oneScanFinishes(departmentCode, ctx.outsource) && !finished ? "" : (body.pieceNo ?? "");
  return [ctx.order.id, route, body.wipKey ?? body.deptCode ?? body.jobCardId ?? "", piece].join("|");
}
