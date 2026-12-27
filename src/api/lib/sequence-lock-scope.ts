// sequence-lock-scope — WHICH of the BOM's dependencies the lock enforces, and
// WHO may release it. Kept out of sequence-lock.ts on purpose: that file is the
// BOM-derived rule and must never name a department (tests/sequence-lock.test.mjs
// "no hardcoded department order lives here"). This file names departments, but
// only to switch edges ON — the order itself still comes from the BOM.
import { inBranchOrder } from "./branch-upstream";
import { sequenceBlockers, type SequenceBlocker, type SequenceCard } from "./sequence-lock";

// ---------------------------------------------------------------------------
// Which upstream departments the lock ENFORCES: all of them, on every product,
// except Fibre, and except a divan's frame at Upholstery (below).
//
// Owner 2026-12-23: 「全套系统的WIP 都根据BOM 来lock」, 「upholstery要scan 必须
// 确保前面除了fibre 全部都是好的」, 「fibre 我也要lock」. Fibre waits for the steps
// before it like any other step; nothing waits for Fibre. (Departments were
// switched on one at a time from 2026-12-15 while their records were cleaned.)
//
// The DEPENDENCY GRAPH is still the BOM's (sequenceBlockers). The UI padlock, the
// server gate, the write-time guard and the race re-check all read this filter.
// ---------------------------------------------------------------------------
export const SEQUENCE_LOCK_NOT_ENFORCED_UPSTREAM: ReadonlySet<string> = new Set(["FIBRE"]);

// ---------------------------------------------------------------------------
// Divan Upholstery does not wait for the divan's frame.
//
// Owner 2026-12-23: 「我的divan for upholstery 是通用的 … 那个divan没有做好也ok
// 就是针对divan upholstery 那边不lock webbing」. A divan frame of one size fits any
// order, so Upholstery takes whichever is finished. "Not made yet" can stop at
// any frame step, so all three are let go, not only Webbing. Fab Sew still holds
// it (the fabric is this order's), and Wood Cut -> Framing -> Webbing keep their
// own order. Packing follows the same rule and waits for Upholstery.
// ---------------------------------------------------------------------------
const DIVAN_FRAME_STEPS: ReadonlySet<string> = new Set(["WOOD_CUT", "FRAMING", "WEBBING"]);
const TAKES_ANY_DIVAN_FRAME: ReadonlySet<string> = new Set(["UPHOLSTERY", "PACKING"]);

// ---------------------------------------------------------------------------
// Fabric Cutting -> Fabric Sewing across the Option C merge.
//
// In the BOM every fabric WIP (sofa Base / Back Cushion / Armrest, bedframe HB /
// Divan) passes through Fab Cut before Fab Sew. The order builder then MERGES
// those Fab Cut steps into ONE card (production-builder.ts aggregateFcSlots):
// per (SO, base model, fabric) for sofas -- living on the set's first order
// only -- and per order for bedframes / accessories. That merged card has its
// own wipKey `{SO or order id}::{base model}::{fabric}::FAB_CUT`, so it is no
// longer inside any WIP's (wipKey, branchKey) chain and sequenceBlockers never
// sees it. Measured 2026-12-15 on SO-2612-214: every Fab Sew card read "waits
// for nothing" while its Fab Cut was open.
//
// This puts the BOM's edge back: a Fab Sew card also waits for the merged Fab
// Cut card(s) that cut its fabric. Callers pass those cards in `allCards` next
// to the order's own (coveringFabCut finds them, the same recipe the grid's
// cross-order Fab Cut lookup and po-current-department.ts already use).
// ---------------------------------------------------------------------------
const FAB_CUT = "FAB_CUT";
const FAB_SEW = "FAB_SEW";
const NOT_OPEN: ReadonlySet<string> = new Set(["COMPLETED", "TRANSFERRED", "CANCELLED"]);

/** A merged Fab Cut card: `{scope}::{base model}::{fabric}::FAB_CUT`. */
export function isMergedFabCut(card: SequenceCard): boolean {
  if (String(card.departmentCode ?? "").toUpperCase() !== FAB_CUT) return false;
  const parts = String(card.wipKey ?? "").split("::");
  return parts.length === 4 && parts[3] === FAB_CUT;
}

/** The order fields coveringFabCut reads (server row or desktop row). */
export type FabCutOrder = {
  id: string;
  itemCategory?: string | null;
  companySOId?: string | null;
  salesOrderId?: string | null;
  companyCOId?: string | null;
  consignmentOrderId?: string | null;
  fabricCode?: string | null;
  productCode?: string | null;
  /** The BOM's base model when known (server); else derived from productCode. */
  baseModel?: string | null;
};

/**
 * The merged Fab Cut card(s), among `candidates`, that cut an order's fabric.
 * Bedframe / accessory: the card keyed by this order's own id. Sofa: the card
 * keyed by its SO (or CO) with the same fabric and base model.
 *
 * Sorts the candidates by the first part of their key once, so asking for every
 * order of a sheet does not read every card again for each (4 seconds of a
 * frozen Fab Sew sheet, BUG-2026-12-27-192034).
 */
export function fabCutFinder(candidates: SequenceCard[]): (order: FabCutOrder) => SequenceCard[] {
  const byScope = new Map<string, { fc: SequenceCard; at: number; base: string; fabric: string }[]>();
  candidates.forEach((fc, at) => {
    if (!isMergedFabCut(fc)) return;
    const [scope, base, fabric] = String(fc.wipKey).split("::");
    const same = byScope.get(scope);
    if (same) same.push({ fc, at, base, fabric });
    else byScope.set(scope, [{ fc, at, base, fabric }]);
  });
  return (order) => {
    const fabric = String(order.fabricCode ?? "");
    const product = String(order.productCode ?? "");
    const base = String(order.baseModel ?? "") || product.split("-")[0];
    const docs = new Set(
      [order.companySOId, order.salesOrderId, order.companyCOId, order.consignmentOrderId]
        .map((v) => String(v ?? ""))
        .filter((v) => v && v !== order.id),
    );
    const found = [...(byScope.get(order.id) ?? [])];
    for (const doc of docs) {
      for (const card of byScope.get(doc) ?? []) {
        // Same base model. The key falls back to the joined product codes when a
        // BOM has no base model, so accept a key that starts with this product too.
        const sameModel = card.base === base || (product !== "" && card.base.startsWith(product));
        if (card.fabric === fabric && sameModel) found.push(card);
      }
    }
    return found.sort((a, b) => a.at - b.at).map((card) => card.fc);
  };
}

/** `fabCutFinder` for one order. */
export const coveringFabCut = (order: FabCutOrder, candidates: SequenceCard[]): SequenceCard[] =>
  fabCutFinder(candidates)(order);

/** `sequenceBlockers`, minus the departments nothing waits for, plus the merged
 *  Fab Cut card(s) in `allCards` for a Fab Sew card. */
export function enforcedSequenceBlockers(
  card: SequenceCard,
  allCards: SequenceCard[],
): SequenceBlocker[] {
  // A step of the whole part (branchKey "": Upholstery, Packing) is told only the
  // LAST card of each branch. On a back cushion that is Fibre, which holds
  // nothing, so the rest of the branch was lost with it. Its earlier cards are
  // read as one line instead, which names every one still open.
  const self = allCards.find((c) => c.id === card.id);
  const wholePart = (card.branchKey ?? self?.branchKey ?? "") === "";
  const graph = wholePart ? inBranchOrder(allCards).map((c) => ({ ...c, branchKey: "" })) : allCards;
  const anyFrame =
    String(card.wipType ?? self?.wipType ?? "").toUpperCase() === "DIVAN" &&
    TAKES_ANY_DIVAN_FRAME.has(String(card.departmentCode ?? self?.departmentCode ?? "").toUpperCase());
  const out = sequenceBlockers(card, graph).filter((b) => {
    const dept = b.departmentCode.toUpperCase();
    if (SEQUENCE_LOCK_NOT_ENFORCED_UPSTREAM.has(dept)) return false;
    return !(anyFrame && DIVAN_FRAME_STEPS.has(dept));
  });
  if (String(card.departmentCode ?? "").toUpperCase() === FAB_SEW) {
    const seen = new Set(out.map((b) => b.id));
    for (const fc of allCards) {
      if (fc.id === card.id || seen.has(fc.id) || !isMergedFabCut(fc)) continue;
      const status = String(fc.status ?? "").toUpperCase();
      if (NOT_OPEN.has(status)) continue;
      out.push({ id: fc.id, departmentCode: FAB_CUT, status });
      seen.add(fc.id);
    }
  }
  return out;
}

/**
 * The ERP roles that may release the lock and read the unlock report (owner
 * 2026-12-15). Workers and operator leaders on the worker portal are not here:
 * the release must come from someone other than the bench that wants to skip.
 * Read by the server gate (canSequenceUnlock) AND the desktop, which only uses
 * it to hide the "Unlock report" button — the server still decides.
 */
export const SEQUENCE_UNLOCK_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "ADMIN",
  "OFFICE",
  "PRODUCTION",
]);
