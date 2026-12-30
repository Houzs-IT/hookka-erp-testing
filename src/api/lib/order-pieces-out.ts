// ---------------------------------------------------------------------------
// order-pieces-out — has every piece of a sales order left the factory / reached
// the customer? (Owner 29 Dec 2026: an order is SHIPPED / DELIVERED / INVOICED
// only when its LAST piece is.)
//
//   piece      a production order of the sales order, not CANCELLED. It goes on
//              one delivery order, whole.
//   out        on a DO that is LOADED / IN_TRANSIT / SIGNED / DELIVERED / INVOICED.
//   delivered  on a DO that is DELIVERED / INVOICED.
//
// An order with no production order owes nothing here: its delivery order moves
// it, as before. So does a DO whose lines name no production order (made before
// DOs had to be built from them): it carries the whole order.
// ---------------------------------------------------------------------------
import { freshReads } from "./db-reads";

const OUT = new Set(["LOADED", "IN_TRANSIT", "SIGNED", "DELIVERED", "INVOICED"]);
const DELIVERED = new Set(["DELIVERED", "INVOICED"]);

export type Question = "out" | "delivered";
export type PieceOpts = {
  /** The DO this save moves: its row still shows the old status. */
  moved?: { id: string; status: string };
  /** Its pieces when the same save replaces the lines (the table still holds the old ones). */
  newPoIds?: (string | null)[] | null;
};
type Do = { id: string; status: string };
export type OrderPieces = {
  pieces: { id: string; completed: boolean; dos: Do[] }[];
  /** DOs that carry the order without naming a production order. */
  wholeDos: Do[];
};

const marks = (n: number): string => Array(n).fill("?").join(",");

/** Every order asked for is in the answer. One query. */
export async function loadOrderPieces(db: D1Database, soIds: string[]): Promise<Map<string, OrderPieces>> {
  const ids = [...new Set(soIds.filter(Boolean))];
  const map = new Map<string, OrderPieces>(ids.map((id) => [id, { pieces: [], wholeDos: [] }]));
  if (ids.length === 0) return map;
  const res = await freshReads(db)
    .prepare(
      `SELECT po.salesOrderId AS "soId", po.id AS "poId", po.status AS "poStatus", d.id AS "doId", d.status AS "doStatus"
         FROM production_orders po
         LEFT JOIN delivery_order_items di ON di.productionOrderId = po.id
         LEFT JOIN delivery_orders d ON d.id = di.deliveryOrderId
        WHERE po.salesOrderId IN (${marks(ids.length)}) AND po.status <> 'CANCELLED'
       UNION ALL
       SELECT w.salesOrderId, NULL, NULL, w.id, w.status
         FROM delivery_orders w
        WHERE w.salesOrderId IN (${marks(ids.length)})
          AND EXISTS (SELECT 1 FROM delivery_order_items i WHERE i.deliveryOrderId = w.id)
          AND NOT EXISTS (SELECT 1 FROM delivery_order_items i
                           WHERE i.deliveryOrderId = w.id AND i.productionOrderId IS NOT NULL AND i.productionOrderId <> '')`,
    )
    .bind(...ids, ...ids)
    .all<{ soId: string; poId: string | null; poStatus: string | null; doId: string | null; doStatus: string | null }>();
  for (const r of res.results ?? []) {
    const order = map.get(r.soId);
    if (!order) continue;
    const on = r.doId ? { id: r.doId, status: r.doStatus ?? "" } : null;
    if (!r.poId) {
      if (on) order.wholeDos.push(on);
      continue;
    }
    let piece = order.pieces.find((p) => p.id === r.poId);
    if (!piece) order.pieces.push((piece = { id: r.poId, completed: r.poStatus === "COMPLETED", dos: [] }));
    if (on) piece.dos.push(on);
  }
  return map;
}

/** Pieces that have not got there yet, as this save leaves things. */
function missing(order: OrderPieces | undefined, question: Question, o: PieceOpts = {}) {
  if (!order) return [];
  const set = question === "out" ? OUT : DELIVERED;
  const replaced = o.newPoIds != null;
  const there = (d: Do) => set.has(d.id === o.moved?.id ? o.moved.status : d.status);
  const onDo = (d: Do) => !(replaced && d.id === o.moved?.id) && there(d);
  const added = new Set(replaced && o.moved && set.has(o.moved.status) ? o.newPoIds : []);
  if (order.wholeDos.some(onDo)) return [];
  return order.pieces.filter((p) => !added.has(p.id) && !p.dos.some(onDo));
}

export const owes = (order: OrderPieces | undefined, question: Question, o?: PieceOpts): boolean =>
  missing(order, question, o).length > 0;

/** Some piece has left the factory: the order can no longer be cancelled or edited. */
export const hasPieceOut = (order: OrderPieces | undefined): boolean =>
  !!order &&
  (order.wholeDos.some((d) => OUT.has(d.status)) || order.pieces.some((p) => p.dos.some((d) => OUT.has(d.status))));

export async function orderHasPieceOut(db: D1Database, soId: string): Promise<boolean> {
  return hasPieceOut((await loadOrderPieces(db, [soId])).get(soId));
}

/** The statuses a part-delivered order now waits in: cancel, edit and re-dating must look at the pieces. */
const STILL_OPEN = new Set(["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "ON_HOLD"]);

export async function partGone(db: D1Database, soId: string, status: string): Promise<boolean> {
  return STILL_OPEN.has(status) && (await orderHasPieceOut(db, soId));
}

/** Production orders that left the factory, whatever their job cards still say. For an IN (...). */
export const PIECES_OUT_SQL = `SELECT di.productionOrderId FROM delivery_order_items di
  JOIN delivery_orders d ON d.id = di.deliveryOrderId
  WHERE di.productionOrderId IS NOT NULL AND d.status IN ('LOADED','IN_TRANSIT','SIGNED','DELIVERED','INVOICED')`;

/** The status an order that says more than its pieces do goes back to; null = it stays. */
export function steppedBack(status: string, order: OrderPieces | undefined, o?: PieceOpts): string | null {
  if (!owes(order, "delivered", o)) return null;
  const inFactory = missing(order, "out", o);
  const claimsDelivered = status === "DELIVERED" || status === "INVOICED";
  if (inFactory.length === 0) return claimsDelivered ? "SHIPPED" : null;
  if (!claimsDelivered && status !== "SHIPPED") return null;
  return inFactory.some((p) => !p.completed) ? "IN_PRODUCTION" : "READY_TO_SHIP";
}

/** Ids of the orders that still have a piece in the factory. */
export async function ordersNotAllOut(db: D1Database, soIds: string[], o?: PieceOpts): Promise<Set<string>> {
  const all = await loadOrderPieces(db, soIds);
  return new Set([...all].filter(([, p]) => owes(p, "out", o)).map(([id]) => id));
}

/** Ids of the orders that still have a piece the customer has not got. */
export async function ordersNotAllDelivered(db: D1Database, soIds: string[], o?: PieceOpts): Promise<Set<string>> {
  const all = await loadOrderPieces(db, soIds);
  return new Set([...all].filter(([, p]) => owes(p, "delivered", o)).map(([id]) => id));
}

const statusRow = (db: D1Database, id: string, from: string, to: string, now: string, note: string) => [
  db.prepare("UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?").bind(to, now, id, from),
  db
    .prepare(
      `INSERT INTO so_status_changes (id, soId, fromStatus, toStatus, changedBy, timestamp, notes, autoActions)
       VALUES (?, ?, ?, ?, 'System', ?, ?, '[]')`,
    )
    .bind(`sc-${crypto.randomUUID().slice(0, 8)}`, id, from, to, now, note),
];

/** A cancelled production order was brought back: the order may owe a piece again. Returns how many moved. */
export async function reopenOrders(
  rawDb: D1Database, soIds: (string | null)[], now = new Date().toISOString(), note = "A cancelled piece was brought back",
): Promise<number> {
  const ids = [...new Set(soIds.filter((x): x is string => !!x))];
  if (ids.length === 0) return 0;
  const db = freshReads(rawDb);
  const orders = await db
    .prepare(`SELECT id, status FROM sales_orders WHERE id IN (${marks(ids.length)}) AND status IN ('SHIPPED','DELIVERED','INVOICED')`)
    .bind(...ids)
    .all<{ id: string; status: string }>();
  const rows = orders.results ?? [];
  if (rows.length === 0) return 0;
  const all = await loadOrderPieces(db, rows.map((r) => r.id));
  const writes = rows.flatMap((so) => {
    const to = steppedBack(so.status, all.get(so.id));
    return to ? statusRow(rawDb, so.id, so.status, to, now, note) : [];
  });
  if (writes.length > 0) await rawDb.batch(writes);
  return writes.length / 2;
}

const RANK: Record<string, number> = {
  CONFIRMED: 1, IN_PRODUCTION: 1, READY_TO_SHIP: 1, SHIPPED: 2, DELIVERED: 3, INVOICED: 4, CLOSED: 5,
};

/**
 * Move an order forward when nothing is owed any more for a reason no delivery
 * order saw: its last piece in the factory was cancelled, or its last two DOs
 * were saved at the same moment, each seeing the other as not there yet. Reads
 * what is stored, so the later of the two finds both. Never moves back.
 */
export async function settleOrders(
  rawDb: D1Database, soIds: (string | null)[], now = new Date().toISOString(), note = "Last open piece cancelled",
): Promise<void> {
  const ids = [...new Set(soIds.filter((x): x is string => !!x))];
  if (ids.length === 0) return;
  const db = freshReads(rawDb);
  const orders = await db
    .prepare(
      `SELECT id, status FROM sales_orders
        WHERE id IN (${marks(ids.length)}) AND status IN ('CONFIRMED','IN_PRODUCTION','READY_TO_SHIP','SHIPPED','DELIVERED')`,
    )
    .bind(...ids)
    .all<{ id: string; status: string }>();
  const rows = orders.results ?? [];
  if (rows.length === 0) return;
  const all = await loadOrderPieces(db, rows.map((r) => r.id));
  const billed = (d: Do) => d.status === "INVOICED";
  const moves = rows.flatMap((so) => {
    const order = all.get(so.id);
    if (!order || order.pieces.length === 0 || !hasPieceOut(order) || owes(order, "out")) return [];
    let to = "SHIPPED";
    if (!owes(order, "delivered")) {
      to = order.wholeDos.some(billed) || order.pieces.every((p) => p.dos.some(billed)) ? "INVOICED" : "DELIVERED";
    }
    return RANK[to] > RANK[so.status] ? [{ ...so, to }] : [];
  });
  // Billed and every invoice already paid: the payment that would have closed it came first.
  const invoiced = moves.filter((m) => m.to === "INVOICED").map((m) => m.id);
  if (invoiced.length > 0) {
    const paid = await db
      .prepare(
        `SELECT d.salesOrderId AS "soId" FROM invoices i JOIN delivery_orders d ON d.id = i.deliveryOrderId
          WHERE d.salesOrderId IN (${marks(invoiced.length)}) AND i.status <> 'CANCELLED'
          GROUP BY d.salesOrderId
         HAVING SUM(CASE WHEN i.status = 'PAID' THEN 0 ELSE 1 END) = 0`,
      )
      .bind(...invoiced)
      .all<{ soId: string }>();
    const closed = new Set((paid.results ?? []).map((r) => r.soId));
    for (const m of moves) if (closed.has(m.id)) m.to = "CLOSED";
  }
  if (moves.length === 0) return;
  await rawDb.batch(moves.flatMap((m) => statusRow(rawDb, m.id, m.status, m.to, now, note)));
}
