// Which production orders a derived list can show at all. The planning lists and the
// finished goods count read every order ever made with all its job cards, on every
// change of any card, to keep a few hundred of them. Each clause here is WIDER than
// the rule in the shared code that follows it (delivery-pipeline.ts, fg-stock.ts):
// an order it leaves out is one that code drops, so the rows are the same.
// tests/pg/orders-needed.test.mjs compares both ways of reading.

/** A condition on production_orders, in the shape fetchFilteredPOs takes last. */
export type PoClause = { clause: string; binds: string[] };

const also = (own: PoClause, scope?: PoClause | null): PoClause =>
  scope?.clause ? { clause: `${own.clause} AND ${scope.clause}`, binds: [...own.binds, ...scope.binds] } : own;

/** Delivery's Planning, Pending Delivery and set figures: a sales order's piece that is not finished, or on no delivery order. */
export function ordersToDeliver(orgId: string, scope?: PoClause | null): PoClause {
  return also({
    clause: `status <> 'CANCELLED' AND (consignmentOrderId IS NULL OR consignmentOrderId = '')
      AND (status <> 'COMPLETED' OR id NOT IN (
        SELECT doi.productionOrderId FROM delivery_order_items doi
          JOIN delivery_orders d ON d.id = doi.deliveryOrderId
         WHERE doi.orgId = ? AND doi.productionOrderId IS NOT NULL AND d.status <> 'CANCELLED'))`,
    binds: [orgId],
  }, scope);
}

/** The consignment page: orders from a consignment order, and any order a note names (its number, fabric and rack are shown). */
export function ordersToConsign(orgId: string): PoClause {
  return {
    clause: `((consignmentOrderId IS NOT NULL AND consignmentOrderId <> '') OR id IN (
        SELECT productionOrderId FROM consignment_items WHERE orgId = ? AND productionOrderId IS NOT NULL))`,
    binds: [orgId],
  };
}

/** Finished goods and the stock take: whatever no delivery order or consignment note has taken out of the factory. */
export function ordersStillHere(orgId: string): PoClause {
  return {
    clause: `id NOT IN (
        SELECT doi.productionOrderId FROM delivery_order_items doi
          JOIN delivery_orders d ON d.id = doi.deliveryOrderId
         WHERE doi.orgId = ? AND doi.productionOrderId IS NOT NULL AND d.status NOT IN ('CANCELLED', 'DRAFT'))
      AND id NOT IN (
        SELECT ci.productionOrderId FROM consignment_items ci
          JOIN consignment_notes cn ON cn.id = ci.consignmentNoteId
         WHERE ci.orgId = ? AND ci.productionOrderId IS NOT NULL AND cn.status NOT IN ('CANCELLED', 'ACTIVE'))`,
    binds: [orgId, orgId],
  };
}
