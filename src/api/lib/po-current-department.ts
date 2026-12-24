// Ranking by DEPT_ORDER (not DB row order, which has no ORDER BY) keeps
// currentDepartment moving monotonically down the chain.
import { DEPT_ORDER } from "./lead-times";
import { freshAll } from "./worker-penalties";

type CardState = { departmentCode: string | null; status: string };
type OrderCard = CardState & { productionOrderId: string; wipKey: string | null };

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

const marks = (values: unknown[]) => values.map(() => "?").join(", ");

/** Store each order's current department, read from its own cards. */
async function storeDepartments(db: D1Database, poIds: string[], nowIso: string, read?: OrderCard[]) {
  const cards = new Map<string, OrderCard[]>(poIds.map((id) => [id, []]));
  const rows =
    read ??
    (await freshAll<OrderCard>(
      db,
      db
        .prepare(`SELECT productionOrderId, departmentCode, status, wipKey FROM job_cards WHERE productionOrderId IN (${marks(poIds)})`)
        .bind(...poIds),
    ));
  for (const row of rows) cards.get(row.productionOrderId)?.push(row);

  const values = [...cards].flatMap(([id, own]) => [id, frontierDept(own)]);
  await db
    .prepare(
      `UPDATE production_orders SET currentDepartment = v.column2, updated_at = ?
         FROM (VALUES ${poIds.map(() => "(?, ?)").join(", ")}) AS v WHERE production_orders.id = v.column1`,
    )
    .bind(nowIso, ...values)
    .run();
  return cards;
}

/** Recompute and store currentDepartment for this order and, when it holds a
 *  SOFA set's merged FAB_CUT card, for every order that card cuts for. */
export async function refreshCurrentDepartment(
  db: D1Database,
  poId: string,
  nowIso: string,
): Promise<string> {
  const cards = await refreshCurrentDepartments(db, [poId], nowIso);
  return frontierDept(cards.get(poId) ?? []);
}

/** The same for many orders at once (each id once). `read`: their cards, when the
 *  caller has them fresh. Returns the cards by order. */
export async function refreshCurrentDepartments(
  db: D1Database,
  poIds: string[],
  nowIso: string,
  read?: OrderCard[],
): Promise<Map<string, OrderCard[]>> {
  const cards = await storeDepartments(db, poIds, nowIso, read);

  // aggregateFcSlots (production-builder.ts) puts ONE FAB_CUT card on a sofa
  // set's anchor order, keyed `{SO}::{baseModel}::{fabric}::FAB_CUT`; the
  // siblings have none. They start at FAB_CUT (builder) and move on here once
  // that card is done. While it is open they are left alone.
  const anchors: string[][] = [];
  for (const [id, own] of cards) {
    const fc = own.find((c) => c.departmentCode === "FAB_CUT" && (c.wipKey ?? "").split("::").length === 4);
    if (!fc || !isDone(fc)) continue;
    const [, baseModel, fabricCode] = (fc.wipKey ?? "").split("::");
    anchors.push([id, fabricCode, baseModel]);
  }
  if (anchors.length === 0) return cards;
  // Sibling = same SO/CO, SOFA, same fabric, same baseModel (resolved the way
  // the builder does: newest ACTIVE BOM first, else productCode), no FC card.
  const sibs = await db
    .prepare(
      `SELECT DISTINCT po.id
         FROM (VALUES ${anchors.map(() => "(?, ?, ?)").join(", ")}) AS v
         JOIN production_orders a ON a.id = v.column1
         JOIN production_orders po ON po.id <> a.id
        WHERE po.fabricCode = v.column2
          AND a.itemCategory = 'SOFA' AND po.itemCategory = 'SOFA'
          AND COALESCE(po.salesOrderId, po.consignmentOrderId) = COALESCE(a.salesOrderId, a.consignmentOrderId)
          AND po.status NOT IN ('COMPLETED', 'CANCELLED')
          AND COALESCE((SELECT bt.baseModel FROM bom_templates bt
                         WHERE bt.productCode = po.productCode
                         ORDER BY CASE WHEN bt.versionStatus = 'ACTIVE' THEN 0 ELSE 1 END, bt.effectiveFrom DESC
                         LIMIT 1), po.productCode) = v.column3
          AND NOT EXISTS (SELECT 1 FROM job_cards j
                           WHERE j.productionOrderId = po.id AND j.departmentCode = 'FAB_CUT')`,
    )
    .bind(...anchors.flat())
    .all<{ id: string }>();
  const sibIds = (sibs.results ?? []).map((s) => s.id);
  if (sibIds.length > 0) await storeDepartments(db, sibIds, nowIso);
  return cards;
}
