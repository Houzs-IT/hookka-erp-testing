// ---------------------------------------------------------------------------
// wip-cost — what one piece of work in progress has cost so far.
//
// Owner-approved formula (2026-12-23): the BOM materials of the departments
// already done, at the purchase price, plus the BOM minutes of those
// departments at the product-costing labour rate. Walked through every
// department it adds up to the product costing's labour total.
//
// Everything is PER PIECE of the job card (a divan is 2 pieces). BOM minutes
// are per piece in every department, as product-costing.ts reads them.
//
// "Departments done" comes from the BOM's own branches, not from which cards
// were scanned: a webbed frame has a cut and framed frame inside it either way.
//   - inside a branch: this step and every step before it
//   - Foam Bonding on a sofa part: the frame AND the cut foam
//   - Foam Cutting: only itself
//   - Upholstery / Packing (the BOM root): every branch of the part
// Fab Cut has no card per part (one merged card per set), so its share is only
// visible in the BOM; the merged card itself is worth every Fab Cut step of
// the orders it covers.
//
// A material with no price, or a part whose BOM lists no material, is reported
// as incomplete. It is never a cost of 0.
// ---------------------------------------------------------------------------
import { LABOUR_RATE_PER_MIN_SEN } from "../../lib/product-costing";
import { inBranchOrder, isSideStart } from "./branch-upstream";
import type { ExpectedJc } from "./expected-job-cards";

/** One BOM step for ONE finished good; `pieces` = pieces per finished good. */
export type CostStep = Pick<ExpectedJc, "wipKey" | "branchKey" | "deptCode" | "sequence" | "estMinutes"> & {
  pieces: number;
};

/** One BOM material line for ONE finished good. amountSen null = no price. */
export type CostLine = { wipKey: string; deptCode: string; name: string; amountSen: number | null };

export type ProductSpec = { steps: CostStep[]; lines: CostLine[] };

export type MaterialStatus = "complete" | "partial" | "none";

export type PieceCost = {
  labourSen: number;
  materialSen: number;
  materialStatus: MaterialStatus;
  missing: string[];
};

const FAB_CUT = "FAB_CUT";

export const isMergedFabCut = (card: { departmentCode?: string | null; wipKey?: string | null }): boolean =>
  card.departmentCode === FAB_CUT && String(card.wipKey ?? "").endsWith("::FAB_CUT");

function costOf(minutes: number, lines: { line: CostLine; per: number }[]): PieceCost {
  const missing = [...new Set(lines.filter((l) => l.line.amountSen === null).map((l) => l.line.name))];
  return {
    labourSen: minutes * LABOUR_RATE_PER_MIN_SEN,
    materialSen: lines.reduce((sum, l) => sum + (l.line.amountSen ?? 0) / l.per, 0),
    materialStatus: lines.length === 0 || missing.length === lines.length ? "none" : missing.length > 0 ? "partial" : "complete",
    missing,
  };
}

/** The BOM steps inside a piece that `deptCode` of `wipKey` has finished. */
export function stepsInPiece(steps: readonly CostStep[], wipKey: string, deptCode: string): CostStep[] | null {
  const chain = inBranchOrder(
    steps.filter((s) => s.wipKey === wipKey).map((s) => ({ ...s, departmentCode: s.deptCode })),
  );
  const own = chain.find((s) => s.deptCode === deptCode);
  if (!own) return null;
  if (isSideStart(own)) return [own];
  return chain.filter((s) => s.sequence <= own.sequence && (!own.branchKey || s.branchKey === own.branchKey));
}

/** Cost of one piece of a normal card; null when the BOM has no such step. */
export function pieceCost(spec: ProductSpec, wipKey: string, deptCode: string): PieceCost | null {
  const steps = stepsInPiece(spec.steps, wipKey, deptCode);
  if (!steps) return null;
  const depts = new Set(steps.map((s) => s.deptCode));
  const per = Math.max(1, steps[0].pieces);
  return costOf(
    steps.reduce((sum, s) => sum + s.estMinutes, 0),
    spec.lines.filter((l) => l.wipKey === wipKey && depts.has(l.deptCode)).map((line) => ({ line, per })),
  );
}

/**
 * Cost of one set on a merged Fab Cut card. A bedframe card covers one order;
 * a sofa card covers every order of the same model and fabric, and its
 * quantity counts all of them, so the unit is the average order.
 */
export function fabCutSetCost(orders: readonly { spec: ProductSpec; quantity: number }[]): PieceCost | null {
  const qty = orders.reduce((sum, o) => sum + o.quantity, 0);
  const cut = orders.flatMap((o) => o.spec.steps.filter((s) => s.deptCode === FAB_CUT).map((s) => ({ s, q: o.quantity })));
  if (qty <= 0 || cut.length === 0) return null;
  return costOf(
    cut.reduce((sum, { s, q }) => sum + s.estMinutes * s.pieces * q, 0) / qty,
    orders.flatMap((o) =>
      o.spec.lines.filter((l) => l.deptCode === FAB_CUT).map((line) => ({ line, per: qty / o.quantity })),
    ),
  );
}

/**
 * The finished cards today's stock is made of: the newest ones, up to the
 * quantity on hand. Older ones have been used up by the next department.
 */
export function cardsOnHand<T extends { completedDate: string; quantity: number }>(
  cards: readonly T[],
  stockQty: number,
): { card: T; qty: number }[] {
  const out: { card: T; qty: number }[] = [];
  let left = stockQty;
  for (const card of [...cards].sort((a, b) => b.completedDate.localeCompare(a.completedDate))) {
    if (left <= 0) break;
    const qty = Math.min(left, card.quantity);
    if (qty <= 0) continue;
    out.push({ card, qty });
    left -= qty;
  }
  return out;
}

export type StockCost = {
  labourUnitCostSen: number;
  materialUnitCostSen: number;
  estUnitCostSen: number;
  estTotalValueSen: number;
  materialStatus: MaterialStatus;
  missingMaterials: string[];
};

export const NO_COST: StockCost = {
  labourUnitCostSen: 0,
  materialUnitCostSen: 0,
  estUnitCostSen: 0,
  estTotalValueSen: 0,
  materialStatus: "none",
  missingMaterials: [],
};

/** Average cost of a piece (weighted by quantity) times the stock on hand. */
export function stockCost(parts: readonly { cost: PieceCost | null; qty: number }[], stockQty: number): StockCost {
  const known = parts.flatMap((p) => (p.cost && p.qty > 0 ? [{ cost: p.cost, qty: p.qty }] : []));
  const qty = known.reduce((sum, p) => sum + p.qty, 0);
  if (qty <= 0 || stockQty <= 0) return NO_COST;
  const avg = (pick: (c: PieceCost) => number) =>
    Math.round(known.reduce((sum, p) => sum + pick(p.cost) * p.qty, 0) / qty);
  const labourUnitCostSen = avg((c) => c.labourSen);
  const materialUnitCostSen = avg((c) => c.materialSen);
  const estUnitCostSen = labourUnitCostSen + materialUnitCostSen;
  const has = (s: MaterialStatus) => known.some((p) => p.cost.materialStatus === s);
  const allCosted = known.length === parts.length;
  return {
    labourUnitCostSen,
    materialUnitCostSen,
    estUnitCostSen,
    estTotalValueSen: Math.round(estUnitCostSen * stockQty),
    materialStatus:
      allCosted && !has("partial") && !has("none") ? "complete" : !has("partial") && !has("complete") ? "none" : "partial",
    missingMaterials: [...new Set(known.flatMap((p) => p.cost.missing))].slice(0, 10),
  };
}
