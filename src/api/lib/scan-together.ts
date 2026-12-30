// ---------------------------------------------------------------------------
// scan-together — what ONE scan finishes, saved in one go.
//
// A Sewing or Upholstery sticker finishes several cards. Card by card each is a
// transaction of its own, 25 trips to the database and more; scan-bulk.ts, which
// "Scan many" has used since 25 Dec 2026, saves them in one, and a single card with
// fewer questions too. The route has asked
// everything before it comes here (sign-in, department, earlier steps, outsource).
// What is not plain, or was moved by somebody else this very moment, is left to the
// caller, who finishes it card by card as before.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import type { JobCardRow, ProductionOrderRow } from "../routes/production-orders/_helpers";
import { fewTrips } from "./db-reads";
import { throwIfCanTryAgain } from "./saved-whole";
import { openBulkScan } from "./scan-bulk";

export type Together = {
  /** The cards that are finished now. */
  done: Set<string>;
  /** Their order (department, status, sales order) is worked out as well. */
  settled: boolean;
};

export async function finishTogether(
  c: Context<Env>,
  p: {
    orgId: string; workerId: string; dept: string; po: ProductionOrderRow; cards: JobCardRow[]; pieceNo?: number;
    /** The sticker stands for the whole step, not for one piece. */
    wholeStep?: boolean;
  },
): Promise<Together> {
  const none: Together = { done: new Set(), settled: false };
  // An extra piece is offered to other orders the moment it is finished: card by card.
  if (p.cards.length === 0 || p.po.isStock) return none;
  // A sticker for a piece the card does not have: its own way says so.
  if (p.pieceNo != null && p.cards.some((x) => p.pieceNo! > Math.max(1, Math.floor(x.wipQty || 1)))) return none;
  try {
    const bulk = await openBulkScan(c, fewTrips(c.var.DB), {
      orgId: p.orgId, dept: p.dept, workerIds: [p.workerId], wholeStep: p.wholeStep,
      cards: p.cards.map((x) => ({ id: x.id, poId: p.po.id, scanned: p.pieceNo == null ? undefined : [p.pieceNo] })),
    });
    const ready = p.cards.filter((x) => bulk.verdict(x.id).kind === "ready").map((x) => x.id);
    if (ready.length === 0) return none;
    return { done: new Set(await bulk.complete(ready, () => [])), settled: bulk.settled() };
  } catch (err) {
    // Nothing was saved, or it is not known: the phone tries again.
    throwIfCanTryAgain(err);
    console.warn("[scan-together] not in one go, card by card instead", p.po.id, err instanceof Error ? err.message : err);
    return none;
  }
}
