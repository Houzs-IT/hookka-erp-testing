// Sixteen sales orders of before 29 Dec 2026 that read SHIPPED or INVOICED while
// some of their pieces are still in the factory: the first delivery order used to
// mark the whole order. The owner looked at the list and said yes to setting them
// back. Only these; invoices stay as they are. Runs in the five-minute job and
// writes nothing once they are right, so it can go in a later release.
import { reopenOrders } from "./order-pieces-out";
import { marks } from "./sql-values";

export const SET_BACK = [
  "2610-361", "2611-401", "2611-430", "2612-003", "2612-019", "2612-071", "2612-086", "2612-093",
  "2612-121", "2612-122", "2612-130", "2612-134", "2612-208", "2612-241", "2612-245", "2612-295",
].map((n) => `SO-${n}`);

/** How many were set back now. */
export async function setBackOrders(db: D1Database): Promise<number> {
  const rows = await db
    .prepare(
      `SELECT id AS "id" FROM sales_orders
        WHERE companySOId IN (${marks(SET_BACK)}) AND status IN ('SHIPPED','DELIVERED','INVOICED')`,
    )
    .bind(...SET_BACK)
    .all<{ id: string }>();
  return reopenOrders(db, (rows.results ?? []).map((r) => r.id), undefined, "Some pieces are still in the factory");
}
