import {
  ensureProductionOrderPriceColumns,
  FINISHED_PRODUCTION_ORDERS_CTE,
  PRODUCTION_ORDER_PRICE_JOINS_SQL,
  PRODUCTION_ORDER_UNIT_PRICE_SQL,
} from "./production-revenue";

export type FinishedOrdersDay = {
  /** YYYY-MM-DD the orders' last Upholstery card finished. */
  day: string;
  cat: string | null;
  customerName: string | null;
  units: number;
  /** null for a category that books no production revenue. */
  revenueSen: number | null;
};

/**
 * Finished production orders per day, category and customer, for all dates.
 *
 * No date filter on purpose: with one, Postgres expects a single finished order
 * and re-reads production_orders for each (BUG-2026-12-25-941). Callers filter.
 *
 * Grouped per order first: the price joins can repeat an order, which revenue
 * has always counted and units must not.
 */
export async function loadFinishedOrdersByDay(db: D1Database, orgId: string): Promise<FinishedOrdersDay[]> {
  await ensureProductionOrderPriceColumns(db);
  const res = await db
    .prepare(
      `WITH ${FINISHED_PRODUCTION_ORDERS_CTE},
       per_order AS (
         SELECT po.id,
                substr(per_po.unit_completed_at::text, 1, 10) AS day,
                po.itemCategory AS cat,
                po.customerName AS customer,
                po.quantity AS units,
                CASE WHEN po.itemCategory IN ('SOFA','BEDFRAME','ACCESSORY')
                     THEN SUM(${PRODUCTION_ORDER_UNIT_PRICE_SQL} * po.quantity) END AS revenue
           FROM per_po
           JOIN production_orders po ON po.id = per_po.productionOrderId
           ${PRODUCTION_ORDER_PRICE_JOINS_SQL}
          WHERE po.orgId = ?
          GROUP BY po.id, per_po.unit_completed_at, po.itemCategory, po.customerName, po.quantity
       )
       SELECT day AS "day", cat AS "cat", customer AS "customerName",
              COALESCE(SUM(units), 0) AS "units",
              SUM(revenue) AS "revenueSen"
         FROM per_order
        WHERE day <> ''
        GROUP BY day, cat, customer
        ORDER BY day, cat, customer`,
    )
    .bind(orgId)
    .all<FinishedOrdersDay>();
  return (res.results ?? []).map((r) => ({
    ...r,
    units: Number(r.units) || 0,
    revenueSen: r.revenueSen === null ? null : Number(r.revenueSen) || 0,
  }));
}
