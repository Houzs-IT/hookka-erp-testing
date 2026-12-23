// sequence-lock-scope — WHICH of the BOM's dependencies the lock enforces, and
// WHO may release it. Kept out of sequence-lock.ts on purpose: that file is the
// BOM-derived rule and must never name a department (tests/sequence-lock.test.mjs
// "no hardcoded department order lives here"). This file names departments, but
// only to switch edges ON — the order itself still comes from the BOM.
import { sequenceBlockers, type SequenceBlocker, type SequenceCard } from "./sequence-lock";

// ---------------------------------------------------------------------------
// Which upstream departments the lock ENFORCES today (owner 2026-12-15).
//
// 「我已经弄好 fabric cutting、sewing 和 wood cutting 了，这三个部门要 100%
//   跟着流程」 — the owner cleaned the scan records of these three, so only a
// step that is waiting on one of them is held back. The step right after Fab
// Cut, Fab Sew or Wood Cut cannot complete until that step is done; a step that
// waits only on another department is not held, unless a category set below
// switches that edge on.
//
// The DEPENDENCY GRAPH is still the BOM's (sequenceBlockers above, untouched);
// this only chooses which of its edges are switched on. Adding a department is
// one line here once its records are clean — the UI padlock, the server gate,
// the write-time guard and the race re-check all read this same filter.
// ---------------------------------------------------------------------------
export const SEQUENCE_LOCK_ENFORCED_UPSTREAM: ReadonlySet<string> = new Set([
  "FAB_CUT",
  "FAB_SEW",
  "WOOD_CUT",
]);

// Owner 2026-12-18: bedframe Framing is locked too. FRAMING is NOT in the set
// above because sofas have a FRAMING step as well (bom-wip-breakdown.ts:281-284),
// and the owner asked for bedframes only. So FRAMING is enforced only when the
// WAITING card is a bedframe (wipType DIVAN or HEADBOARD). Edge chosen: the step
// after Framing waits for it (WEBBING <- FRAMING, bom-wip-breakdown.ts:275-277);
// Framing's own upstream, WOOD_CUT, was already enforced by the set above.
//
// Owner 2026-12-23: 「bedframe 也lock」 — the rest of the bedframe line too, now
// that every open bedframe order's skipped steps are back-filled. Edges added:
//   UPHOLSTERY <- WEBBING (divan and headboard) and FOAM (headboard)
//   FOAM       <- FOAM_CUTTING, on headboard BOMs that have that step
// The divan and the headboard are separate wipKeys, so neither waits for the
// other. UPHOLSTERY is not in the set, so Packing is not held by it.
export const SEQUENCE_LOCK_BEDFRAME_ONLY_UPSTREAM: ReadonlySet<string> = new Set([
  "FRAMING",
  "WEBBING",
  "FOAM_CUTTING",
  "FOAM",
]);
const BEDFRAME_WIP_TYPES: ReadonlySet<string> = new Set(["DIVAN", "HEADBOARD"]);

// Owner 2026-12-23: the whole sofa line is locked, now that every sofa order's
// skipped steps are back-filled. Edges this switches on (the order is the BOM's):
//   WEBBING    <- FRAMING
//   FOAM       <- WEBBING and FOAM_CUTTING (Foam Cutting itself waits for
//                 nothing, see branch-upstream.ts)
//   the step after Foam Bonding (FIBRE, else UPHOLSTERY) <- FOAM
// UPHOLSTERY is not in the set, so Packing is not held by it.
//
// Decided by the ORDER's itemCategory, never by the card's wipType: accessory
// BOMs (pillows) are rooted at SOFA_CUSHION / SOFA_BASE too, and accessories are
// not part of this.
export const SEQUENCE_LOCK_SOFA_ONLY_UPSTREAM: ReadonlySet<string> = new Set([
  "FRAMING",
  "WEBBING",
  "FOAM_CUTTING",
  "FOAM",
]);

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
 * The merged Fab Cut card(s), among `candidates`, that cut this order's fabric.
 * Bedframe / accessory: the card keyed by this order's own id. Sofa: the card
 * keyed by its SO (or CO) with the same fabric and base model.
 */
export function coveringFabCut(order: FabCutOrder, candidates: SequenceCard[]): SequenceCard[] {
  const fabric = String(order.fabricCode ?? "");
  const docs = new Set(
    [order.companySOId, order.salesOrderId, order.companyCOId, order.consignmentOrderId]
      .map((v) => String(v ?? ""))
      .filter(Boolean),
  );
  const product = String(order.productCode ?? "");
  const base = String(order.baseModel ?? "") || product.split("-")[0];
  return candidates.filter((fc) => {
    if (!isMergedFabCut(fc)) return false;
    const [scope, fcBase, fcFabric] = String(fc.wipKey).split("::");
    if (scope === order.id) return true;
    if (!docs.has(scope) || fcFabric !== fabric) return false;
    // Same base model. The key falls back to the joined product codes when a
    // BOM has no base model, so accept a key that starts with this product too.
    return fcBase === base || (product !== "" && fcBase.startsWith(product));
  });
}

/** `sequenceBlockers`, limited to the departments the lock enforces today,
 *  plus the merged Fab Cut card(s) in `allCards` for a Fab Sew card.
 *  `itemCategory` is the production order's (BEDFRAME / SOFA / ACCESSORY). */
export function enforcedSequenceBlockers(
  card: SequenceCard,
  allCards: SequenceCard[],
  itemCategory: string | null | undefined,
): SequenceBlocker[] {
  // The waiting card's wipType decides the bedframe-only edges. Read it from the
  // card, else from its row in allCards (callers that pass a narrow row).
  const selfRow = allCards.find((c) => c.id === card.id);
  const wipType = String(card.wipType ?? selfRow?.wipType ?? "").toUpperCase();
  const bedframe = BEDFRAME_WIP_TYPES.has(wipType);
  const sofa = String(itemCategory ?? "").toUpperCase() === "SOFA";
  const out = sequenceBlockers(card, allCards).filter((b) => {
    const dept = String(b.departmentCode ?? "").toUpperCase();
    return (
      SEQUENCE_LOCK_ENFORCED_UPSTREAM.has(dept) ||
      (bedframe && SEQUENCE_LOCK_BEDFRAME_ONLY_UPSTREAM.has(dept)) ||
      (sofa && SEQUENCE_LOCK_SOFA_ONLY_UPSTREAM.has(dept))
    );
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
