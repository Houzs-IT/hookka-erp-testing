// Goods that went out and were packed in the system only afterwards were put on the Floor, and
// no later delivery ever took them off (closed at the source on 27 Dec 2026: goods-left.ts).
// This takes such boxes off the Floor again. Only the Floor: a box on a real rack was put
// there by hand.
import { rackStatusStatement } from "./packing-rack-write";

/**
 * The whole order is on delivery orders that left, and nothing of it came back. An order
 * partly on a delivery, or on a return that was not cancelled, keeps its boxes.
 */
const LEFT = `
  SELECT r.id FROM rack_items r
    JOIN rack_locations l ON l.id = r.rackLocationId AND LOWER(l.rack) = 'floor'
    JOIN production_orders po ON po.id = r.productionOrderId
   WHERE (SELECT COALESCE(SUM(di.quantity), 0) FROM delivery_order_items di
            JOIN delivery_orders d ON d.id = di.deliveryOrderId
           WHERE di.productionOrderId = po.id AND d.status NOT IN ('DRAFT', 'CANCELLED')) >= COALESCE(po.quantity, 1)
     AND NOT EXISTS (SELECT 1 FROM delivery_return_items ri
                       JOIN delivery_returns dr ON dr.id = ri.delivery_return_id
                      WHERE ri.production_order_id = po.id AND dr.status <> 'CANCELLED')`;

/** How many boxes were taken off. */
export async function takeLeftGoodsOffFloor(db: D1Database): Promise<number> {
  const some = await db.prepare(`${LEFT} LIMIT 1`).first<{ id: number }>();
  if (!some) return 0;
  const floors = (await db.prepare("SELECT id FROM rack_locations WHERE LOWER(rack) = 'floor'").all<{ id: string }>()).results ?? [];
  const [gone] = await db.batch([
    db.prepare(`DELETE FROM rack_items WHERE id IN (${LEFT})`),
    rackStatusStatement(db, floors.map((f) => f.id)),
  ]);
  return Number(gone.meta?.changes ?? 0);
}
