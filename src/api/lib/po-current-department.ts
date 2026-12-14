// Ranking by DEPT_ORDER (not DB row order, which has no ORDER BY) keeps
// currentDepartment moving monotonically down the chain.
import { DEPT_ORDER } from "./lead-times";

type CardState = { departmentCode: string | null; status: string };

const isDone = (c: CardState) => c.status === "COMPLETED" || c.status === "TRANSFERRED";

const deptRank = (code: string | null): number => {
  const idx = DEPT_ORDER.indexOf((code ?? "") as (typeof DEPT_ORDER)[number]);
  return idx >= 0 ? idx : DEPT_ORDER.length; // unknown depts sort last
};

export function frontierDept(cards: CardState[]): string {
  let frontier: CardState | null = null;
  for (const c of cards) {
    if (isDone(c)) continue;
    if (!frontier || deptRank(c.departmentCode) < deptRank(frontier.departmentCode)) frontier = c;
  }
  return frontier?.departmentCode || "PACKING";
}

async function cardsOf(db: D1Database, poId: string) {
  const res = await db
    .prepare("SELECT departmentCode, status, wipKey FROM job_cards WHERE productionOrderId = ?")
    .bind(poId)
    .all<CardState & { wipKey: string | null }>();
  return res.results ?? [];
}

async function writeDept(db: D1Database, poId: string, dept: string, nowIso: string) {
  await db
    .prepare("UPDATE production_orders SET currentDepartment = ?, updated_at = ? WHERE id = ?")
    .bind(dept, nowIso, poId)
    .run();
}

/** Recompute and store currentDepartment for this order and, when it holds a
 *  SOFA set's merged FAB_CUT card, for every order that card cuts for. */
export async function refreshCurrentDepartment(
  db: D1Database,
  poId: string,
  nowIso: string,
): Promise<string> {
  const cards = await cardsOf(db, poId);
  const dept = frontierDept(cards);
  await writeDept(db, poId, dept, nowIso);

  // aggregateFcSlots (production-builder.ts) puts ONE FAB_CUT card on a sofa
  // set's anchor order, keyed `{SO}::{baseModel}::{fabric}::FAB_CUT`; the
  // siblings have none. They start at FAB_CUT (builder) and move on here once
  // that card is done. While it is open they are left alone.
  const fc = cards.find((c) => c.departmentCode === "FAB_CUT" && (c.wipKey ?? "").split("::").length === 4);
  if (!fc || !isDone(fc)) return dept;
  const [, baseModel, fabricCode] = (fc.wipKey ?? "").split("::");
  // Sibling = same SO/CO, SOFA, same fabric, same baseModel (resolved the way
  // the builder does: newest ACTIVE BOM first, else productCode), no FC card.
  const sibs = await db
    .prepare(
      `SELECT po.id FROM production_orders po
         JOIN production_orders a ON a.id = ?
        WHERE po.id <> a.id
          AND a.itemCategory = 'SOFA' AND po.itemCategory = 'SOFA'
          AND COALESCE(po.salesOrderId, po.consignmentOrderId) = COALESCE(a.salesOrderId, a.consignmentOrderId)
          AND po.status NOT IN ('COMPLETED', 'CANCELLED')
          AND po.fabricCode = ?
          AND COALESCE((SELECT bt.baseModel FROM bom_templates bt
                         WHERE bt.productCode = po.productCode
                         ORDER BY CASE WHEN bt.versionStatus = 'ACTIVE' THEN 0 ELSE 1 END, bt.effectiveFrom DESC
                         LIMIT 1), po.productCode) = ?
          AND NOT EXISTS (SELECT 1 FROM job_cards j
                           WHERE j.productionOrderId = po.id AND j.departmentCode = 'FAB_CUT')`,
    )
    .bind(poId, fabricCode, baseModel)
    .all<{ id: string }>();
  for (const sib of sibs.results ?? []) {
    await writeDept(db, sib.id, frontierDept(await cardsOf(db, sib.id)), nowIso);
  }
  return dept;
}
