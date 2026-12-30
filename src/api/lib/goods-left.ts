// ---------------------------------------------------------------------------
// goods-left.ts: one rule for "are this order's goods still in the factory?".
//
// A step scanned late can finish an order after its goods went out. Those goods
// must not be put in stock or on the Floor then: nothing would ever take them
// off again.
// ---------------------------------------------------------------------------

/** For a query with `production_orders po`: nothing of the order left on a
 *  delivery order, a consignment note or a lorry. A draft and a cancelled
 *  document do not count, and neither does a note that has not left yet. */
export const GOODS_STILL_HERE = `
  NOT EXISTS (SELECT 1 FROM delivery_order_items di JOIN delivery_orders d ON d.id = di.deliveryOrderId
               WHERE di.productionOrderId = po.id AND d.status NOT IN ('DRAFT', 'CANCELLED'))
  AND NOT EXISTS (SELECT 1 FROM consignment_items ci JOIN consignment_notes n ON n.id = ci.consignmentNoteId
                   WHERE ci.productionOrderId = po.id AND n.status NOT IN ('ACTIVE', 'CANCELLED'))
  AND NOT EXISTS (SELECT 1 FROM fg_units u
                   WHERE u.poId = po.id AND u.status IN ('LOADED', 'DELIVERED', 'RETURNED'))`;
