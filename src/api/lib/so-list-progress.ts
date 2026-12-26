// ---------------------------------------------------------------------------
// so-list-progress.ts — how far each order on ONE page of the Sales list is.
//
// The page works this out in the browser from every production order and every
// delivered quantity on file. This gives the same figures for the orders asked
// for, from one grouped read of each table.
// ---------------------------------------------------------------------------

export type SoProgress = {
  /** Production orders behind the order, and how many are COMPLETED. 0 = none made yet. */
  poTotal: number;
  poDone: number;
  /** The same two, counted in pieces. */
  piecesTotal: number;
  piecesDone: number;
  /** Code of the earliest department still open; null when all are done or there are none. */
  currentDepartment: string | null;
  /** Whole percent, weighted by quantity; null when there is no production order. */
  progressPct: number | null;
  /** Pieces on a DELIVERED or INVOICED delivery order. */
  deliveredQty: number;
};

// The order the Sales page ranks departments in (SO_DEPT_ORDER in
// src/pages/sales/index.tsx), so both name the same department. It has no
// FOAM_CUTTING or FIBRE, which therefore rank last; lead-times.ts has all ten.
const DEPT_RANK = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
const rank = (dept: string) => {
  const i = DEPT_RANK.indexOf(dept.toUpperCase());
  return i >= 0 ? i : DEPT_RANK.length;
};

/**
 * Pieces delivered per Company SO number. Only DELIVERED or INVOICED delivery
 * orders count, and the order is found by the LINE's sales_order_no because one
 * delivery order can carry several sales orders. `soNos` null = every order.
 */
export async function deliveredQtyBySo(
  db: D1Database,
  orgId: string,
  soNos: string[] | null,
): Promise<Record<string, number>> {
  if (soNos?.length === 0) return {};
  const only = soNos ? `AND di.sales_order_no IN (${soNos.map(() => "?").join(",")})` : "";
  const res = await db
    .prepare(
      `SELECT di.sales_order_no AS "so", COALESCE(SUM(di.quantity), 0) AS "qty"
         FROM delivery_order_items di
        WHERE di.orgId = ?
          AND di.sales_order_no IS NOT NULL
          AND di.sales_order_no <> ''
          ${only}
          AND EXISTS (
                SELECT 1 FROM delivery_orders d
                 WHERE d.id = di.deliveryOrderId
                   AND d.orgId = ?
                   AND d.status IN ('DELIVERED', 'INVOICED')
              )
        GROUP BY di.sales_order_no`,
    )
    .bind(orgId, ...(soNos ?? []), orgId)
    .all<{ so: string; qty: number }>();
  const delivered: Record<string, number> = {};
  for (const r of res.results ?? []) {
    if (r.so) delivered[r.so] = Number(r.qty) || 0;
  }
  return delivered;
}

/** One progress block per order, keyed by the order's id. */
export async function loadSoProgress(
  db: D1Database,
  orgId: string,
  orders: Array<{ id: string; companySOId: string }>,
): Promise<Map<string, SoProgress>> {
  const out = new Map<string, SoProgress>();
  if (orders.length === 0) return out;
  const [groups, delivered] = await Promise.all([
    db
      .prepare(
        `SELECT salesOrderId AS "soId", status AS "status", currentDepartment AS "dept",
                COUNT(*) AS "orders",
                SUM(COALESCE(NULLIF(quantity,0),1)) AS "pieces",
                SUM(COALESCE(progress,0) * COALESCE(NULLIF(quantity,0),1)) AS "weighted"
           FROM production_orders
          WHERE orgId = ? AND salesOrderId IN (${orders.map(() => "?").join(",")})
          GROUP BY salesOrderId, status, currentDepartment`,
      )
      .bind(orgId, ...orders.map((o) => o.id))
      .all<{ soId: string; status: string; dept: string | null; orders: number; pieces: number; weighted: number }>(),
    deliveredQtyBySo(db, orgId, orders.map((o) => o.companySOId).filter(Boolean)),
  ]);
  const weighted = new Map<string, number>();
  for (const o of orders) {
    out.set(o.id, {
      poTotal: 0, poDone: 0, piecesTotal: 0, piecesDone: 0,
      currentDepartment: null, progressPct: null, deliveredQty: delivered[o.companySOId] ?? 0,
    });
  }
  for (const g of groups.results ?? []) {
    const p = out.get(g.soId);
    if (!p) continue;
    p.poTotal += Number(g.orders);
    p.piecesTotal += Number(g.pieces);
    weighted.set(g.soId, (weighted.get(g.soId) ?? 0) + Number(g.weighted));
    if (g.status === "COMPLETED") {
      p.poDone += Number(g.orders);
      p.piecesDone += Number(g.pieces);
    } else if (g.dept && (p.currentDepartment === null || rank(g.dept) < rank(p.currentDepartment))) {
      p.currentDepartment = g.dept;
    }
  }
  for (const [id, p] of out) {
    if (p.poTotal === 0) continue;
    p.progressPct = p.poDone === p.poTotal ? 100 : Math.round((weighted.get(id) ?? 0) / p.piecesTotal);
  }
  return out;
}
