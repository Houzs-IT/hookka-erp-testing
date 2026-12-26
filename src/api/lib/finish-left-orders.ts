// ---------------------------------------------------------------------------
// finish-left-orders — orders whose every step is done, but whose finished goods
// were never put in stock.
//
// Boxes, lot, ledger rows and the Floor place are written once, right after the
// scan or save that finishes an order (fg-completion.ts). When that write failed,
// nothing looked at the order again (BUG-2026-12-27-060015). The five-minute job
// does now (POST /api/internal/warm-lists), and the report to the IT Hub counts
// those that stay out.
//
// Every write behind it says "only if it is not there yet", so an order somebody
// is finishing at this very moment is safe to pick up too.
// ---------------------------------------------------------------------------
import { mytWallClock } from "../../lib/utils";
import { loadDeadStockOrderIds } from "./dead-stock-marks";
import { loadPartStockOrderIds } from "./work-order-tables";
import { freshAll } from "./worker-penalties";

/** Long enough for a holiday, short enough to leave last month's stock alone. */
const DAYS_BACK = 7;
/** Few, because an order whose material is refused is tried again on its own:
 *  ten of those are some hundred questions to the database. The next run goes on. */
const ORDERS_A_TIME = 10;

type LeftOrder = {
  id: string;
  completedDate: string;
  salesOrderId: string | null;
  consignmentOrderId: string | null;
};

/**
 * Orders finished in the last days without an FG_COMPLETED row, newest first.
 *
 * Goods that already left on a delivery order or a consignment note are not
 * among them: putting them in stock now would show them on the Floor for ever.
 */
export async function findOrdersLeft(db: D1Database): Promise<LeftOrder[]> {
  const from = mytWallClock();
  from.setUTCDate(from.getUTCDate() - DAYS_BACK);
  const rows = await freshAll<LeftOrder>(
    db,
    db
      .prepare(
        `SELECT po.id AS "id", po.completedDate AS "completedDate",
                po.salesOrderId AS "salesOrderId", po.consignmentOrderId AS "consignmentOrderId"
           FROM production_orders po
          WHERE po.status = 'COMPLETED' AND po.completedDate >= ?
            AND NOT EXISTS (SELECT 1 FROM cost_ledger cl
                             WHERE cl.refType = 'PRODUCTION_ORDER' AND cl.refId = po.id AND cl.type = 'FG_COMPLETED')
            AND NOT EXISTS (SELECT 1 FROM delivery_order_items di JOIN delivery_orders d ON d.id = di.deliveryOrderId
                             WHERE di.productionOrderId = po.id AND d.status NOT IN ('DRAFT', 'CANCELLED'))
            AND NOT EXISTS (SELECT 1 FROM consignment_items ci JOIN consignment_notes n ON n.id = ci.consignmentNoteId
                             WHERE ci.productionOrderId = po.id AND n.status NOT IN ('ACTIVE', 'CANCELLED'))
            AND NOT EXISTS (SELECT 1 FROM fg_units u
                             WHERE u.poId = po.id AND u.status IN ('LOADED', 'DELIVERED', 'RETURNED'))
          ORDER BY po.completedDate DESC, po.id`,
      )
      .bind(from.toISOString().slice(0, 10)),
  );
  if (rows.length === 0) return [];
  // These two kinds have no completion to post (see finishOrders in fg-completion.ts).
  const [parts, dead] = await Promise.all([loadPartStockOrderIds(db), loadDeadStockOrderIds(db)]);
  return rows.filter((po) => !parts.has(po.id) && !dead.has(po.id));
}

/** Puts the goods of those orders in stock and readies their sales order or
 *  consignment, as the scan that finished them would have done. */
export async function finishOrdersLeft(db: D1Database): Promise<{ left: number; done: number; failed: number }> {
  const left = await findOrdersLeft(db);
  const batch = left.slice(0, ORDERS_A_TIME);
  if (batch.length === 0) return { left: 0, done: 0, failed: 0 };
  // Loaded here: the health report asks findOrdersLeft only and needs neither.
  const [{ postProductionOrdersCompletion }, { cascadePoCompletionToCO, cascadePoCompletionToSO }] = await Promise.all([
    import("./fg-completion"),
    import("../routes/production-orders/_helpers"),
  ]);
  const { failed } = await postProductionOrdersCompletion(db, batch.map((po) => po.id));
  for (const [poId, err] of failed) console.error("[finish-left-orders] still not in stock", poId, err);
  const done = batch.filter((po) => !failed.has(po.id));
  await cascadePoCompletionToSO(db, done.map((po) => po.salesOrderId));
  await cascadePoCompletionToCO(db, done.map((po) => po.consignmentOrderId));
  return { left: left.length, done: done.length, failed: failed.size };
}
