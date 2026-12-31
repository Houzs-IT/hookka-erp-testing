// ---------------------------------------------------------------------------
// The sales order written on top of a delivery order.
//
// A DO made for one order copies that order onto its header (number, customer PO,
// references). Lines can be changed until the lorry leaves, and the header stayed: a DO
// made for one order and dispatched with only another order's goods kept the first one's
// customer PO, its invoice copied it, and the first order could not change its hub
// although nothing of it had left (BUG-2026-12-30, DO header).
// ---------------------------------------------------------------------------

export type HeaderOrder = {
  salesOrderId: string | null;
  companySO: string | null;
  companySOId: string | null;
  customerPOId: string | null;
  customerSOId: string | null;
  customerSO: string | null;
  reference: string | null;
  hookkaExpectedDD: string;
};

/** What a DO for several orders carries: nothing, its lines say it. */
const NO_ORDER: HeaderOrder = {
  salesOrderId: null, companySO: null, companySOId: null, customerPOId: null,
  customerSOId: null, customerSO: null, reference: null, hookkaExpectedDD: "",
};

/**
 * True for a DO `d` whose header order still means something: one of its lines is of that
 * order, or a line (or the whole DO) has no production order that could say otherwise.
 */
export const HEADER_ORDER_STANDS_SQL = `(
  NOT EXISTS (SELECT 1 FROM delivery_order_items hi WHERE hi.deliveryOrderId = d.id)
  OR EXISTS (
    SELECT 1 FROM delivery_order_items hi
      LEFT JOIN production_orders hp ON hp.id = hi.productionOrderId
     WHERE hi.deliveryOrderId = d.id
       AND (hp.salesOrderId IS NULL OR hp.salesOrderId = '' OR hp.salesOrderId = d.salesOrderId)
  )
)`;

/**
 * True for an invoice `i` whose own order number still means something: the same rule, on the
 * goods of the delivery order it was raised from.
 */
export const INVOICE_ORDER_STANDS_SQL = `(
  NOT EXISTS (SELECT 1 FROM delivery_order_items hi WHERE hi.deliveryOrderId = i.deliveryOrderId)
  OR EXISTS (
    SELECT 1 FROM delivery_order_items hi
      LEFT JOIN production_orders hp ON hp.id = hi.productionOrderId
     WHERE hi.deliveryOrderId = i.deliveryOrderId
       AND (hp.salesOrderId IS NULL OR hp.salesOrderId = '' OR hp.salesOrderId = i.salesOrderId
            OR hp.companySOId = i.companySOId)
  )
)`;

/** Which of these DOs still have a line that may be of the order on their header. */
export async function headerOrderStands(db: D1Database, doIds: string[]): Promise<Set<string>> {
  const rows = await db
    .prepare(
      `SELECT d.id AS "doId" FROM delivery_orders d
        WHERE d.id IN (${doIds.map(() => "?").join(",")}) AND ${HEADER_ORDER_STANDS_SQL}`,
    )
    .bind(...doIds)
    .all<{ doId: string }>();
  return new Set((rows.results ?? []).map((r) => r.doId));
}

async function headerOf(db: D1Database, soIds: string[]): Promise<HeaderOrder> {
  if (soIds.length !== 1) return NO_ORDER;
  const so = await db
    .prepare(
      `SELECT id AS "salesOrderId", companySO, companySOId, customerPOId, customerSOId, customerSO,
              reference, hookkaExpectedDD
         FROM sales_orders WHERE id = ?`,
    )
    .bind(soIds[0])
    .first<HeaderOrder>();
  return so ? { ...so, hookkaExpectedDD: so.hookkaExpectedDD ?? "" } : NO_ORDER;
}

/**
 * The new header when a save replaces the lines and none of them is of the header's order
 * any more. Null = leave the header as it is.
 */
export async function headerAfterLineChange(
  db: D1Database,
  headerSoId: string | null | undefined,
  productionOrderIds: string[],
): Promise<HeaderOrder | null> {
  if (!headerSoId || productionOrderIds.length === 0 || productionOrderIds.some((id) => !id)) return null;
  const ids = [...new Set(productionOrderIds)];
  const rows = await db
    .prepare(`SELECT id, salesOrderId FROM production_orders WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: string; salesOrderId: string | null }>();
  const orders = (rows.results ?? []).map((r) => r.salesOrderId);
  // An unknown line could be of the header's order.
  if (orders.length < ids.length || orders.some((o) => !o) || orders.includes(headerSoId)) return null;
  return headerOf(db, [...new Set(orders as string[])]);
}

/** The order an invoice of this DO is headed with: the DO's own, unless none of its goods is of it. */
export async function invoiceHeaderOrder(
  db: D1Database,
  doRow: { salesOrderId: string | null; companySOId: string | null; customerPOId: string | null },
  /** From resolveDoSalesOrderIds: the orders of the goods on the DO. */
  soIds: string[],
): Promise<Pick<HeaderOrder, "salesOrderId" | "companySOId" | "customerPOId">> {
  if (!doRow.salesOrderId || soIds.length === 0 || soIds.includes(doRow.salesOrderId)) return doRow;
  return headerOf(db, soIds);
}
