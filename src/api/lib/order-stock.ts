// ---------------------------------------------------------------------------
// order-stock: what happens to an order's production when the stock pieces it
// holds move: confirmed, edited, cancelled, cancel undone, or released.
//
// The rule is one sentence. An order is always covered by exactly its ordered
// quantity: pieces it holds from stock plus pieces being made for it. So every
// path that takes a piece away either cancels the order or builds what is now
// missing, and every path that builds looks at finished dead stock first.
//
// The ledger rows and the ownership writes stay in stock-allocations.ts; the
// production orders come from the normal builder, called by the routes.
// ---------------------------------------------------------------------------
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { parseRepairScope } from "../../lib/repair-scope";
import {
  buildAllocationStatement,
  buildOwnershipReleaseStatements,
  deadStockFits,
  loadAllocatedPOsForOrder,
  planAutoAllocation,
  type AllocatablePO,
  type AllocationActor,
  type AutoAllocationPlan,
  type DeadStockSpec,
} from "./stock-allocations";
import { loadDeadStockOrderIds } from "./dead-stock-marks";

const marks = (ids: readonly unknown[]): string => ids.map(() => "?").join(",");

/** The live (not cancelled) delivery order each of these pieces is on. A draft
 *  counts: the piece is already picked for it. */
export async function loadDeliveryHolds(db: D1Database, poIds: string[]): Promise<Map<string, string>> {
  if (poIds.length === 0) return new Map();
  const res = await db
    .prepare(
      `SELECT DISTINCT doi.productionOrderId AS "poId", d.doNo AS "doNo"
         FROM delivery_order_items doi
         JOIN delivery_orders d ON d.id = doi.deliveryOrderId
        WHERE doi.productionOrderId IN (${marks(poIds)})
          AND d.status <> 'CANCELLED'`,
    )
    .bind(...poIds)
    .all<{ poId: string | null; doNo: string | null }>();
  return new Map((res.results ?? []).filter((r) => r.poId).map((r) => [r.poId as string, r.doNo ?? ""]));
}

export const deliveryNos = (holds: Map<string, string>): string =>
  [...new Set(holds.values())].filter(Boolean).sort().join(", ") || "a delivery order";

export type OrderCover = {
  /** Every production order that is not cancelled is finished dead stock. */
  onlyDeadStock: boolean;
  /** The delivery orders its pieces are on. */
  holds: Map<string, string>;
};

/** Can this order still be stopped although it is ready to ship? Only when
 *  nothing was made for it: every piece simply goes back on the shelf. */
export async function loadOrderCover(db: D1Database, salesOrderId: string): Promise<OrderCover> {
  const [pos, dead] = await Promise.all([
    db
      .prepare("SELECT id FROM production_orders WHERE salesOrderId = ? AND status <> 'CANCELLED'")
      .bind(salesOrderId)
      .all<{ id: string }>(),
    loadDeadStockOrderIds(db),
  ]);
  const ids = (pos.results ?? []).map((p) => p.id);
  return {
    onlyDeadStock: ids.length > 0 && ids.every((id) => dead.has(id)),
    holds: await loadDeliveryHolds(db, ids),
  };
}

/** Send pieces back to the stock order each was born against: ownership and the
 *  ledger row together. */
export async function planPiecesBack(
  db: D1Database,
  pieces: AllocatablePO[],
  by: {
    orgId?: string | null; salesOrderId: string; now: string; reason: string | null;
    actor?: AllocationActor; soItemId?: string | null;
  },
): Promise<D1PreparedStatement[]> {
  const origins = [...new Set(pieces.map((p) => p.stockOriginSoId))];
  if (origins.length === 0) return [];
  const res = await db
    .prepare(`SELECT id, companySOId FROM sales_orders WHERE id IN (${marks(origins)})`)
    .bind(...origins)
    .all<{ id: string; companySOId: string | null }>();
  const noOf = new Map((res.results ?? []).map((r) => [r.id, r.companySOId ?? null]));
  return pieces.flatMap((po) => [
    ...buildOwnershipReleaseStatements(db, [po], noOf.get(po.stockOriginSoId) ?? null, by.now),
    buildAllocationStatement(db, "RELEASE", {
      productCode: po.productCode,
      quantity: po.quantity,
      salesOrderId: by.salesOrderId,
      soItemId: by.soItemId ?? null,
      sourcePoId: po.id,
      actor: by.actor,
      occurredAt: by.now,
      reason: by.reason,
      ...(by.orgId ? { orgId: by.orgId } : {}),
    }),
  ]);
}

/** The order-line fields these plans read. Any order-line row has them. */
export type StockOrderLine = DeadStockSpec & {
  id: string;
  lineNo: number;
  productCode: string | null;
  quantity: number;
  repairScope?: string | null;
  repairscope?: string | null;
};

type StockOrder = {
  id: string;
  companySOId?: string | null;
  customerName?: string | null;
  customerState?: string | null;
  isStock?: boolean | null;
  isServiceOrder?: boolean | null;
};

const qtyOf = (l: { quantity?: unknown }): number => Number(l.quantity) || 0;

/**
 * Finished pieces first, then what still has to be made. `lines` carry the
 * quantity that is still needed. `toProduce` is what the builder must be given:
 * a line fully covered is left out, because the builder makes at least one.
 */
export async function planStockFirst<L extends StockOrderLine>(
  db: D1Database,
  orgId: string,
  order: StockOrder,
  lines: L[],
  actor: AllocationActor,
  now: string,
  opts: { ownPiecesAreFree?: boolean; pickedPoIds?: string[]; reason: string },
): Promise<{ plan: AutoAllocationPlan; toProduce: L[] }> {
  // A line typed into the form may have no id yet.
  const keyOf = (l: L) => l.id || `line-${l.lineNo}`;
  const plan = await planAutoAllocation(
    db,
    orgId,
    order,
    lines.map((l) => ({
      productCode: l.productCode ?? "",
      soItemId: keyOf(l),
      soLineNo: l.lineNo ?? null,
      quantity: qtyOf(l),
      spec: l,
      pickedPoIds: opts.pickedPoIds ?? [],
      // A repair works on the customer's own piece, so it never gets one.
      useDeadStock: !order.isServiceOrder && !parseRepairScope(l.repairScope ?? l.repairscope ?? null),
    })),
    actor,
    now,
    { ownPiecesAreFree: opts.ownPiecesAreFree, reason: opts.reason },
  );
  return {
    plan,
    toProduce: lines
      .map((l) => ({ ...l, quantity: qtyOf(l) - (plan.allocatedByItemId.get(keyOf(l)) ?? 0) }))
      .filter((l) => l.quantity > 0),
  };
}

/**
 * The lines, with the exact quantity, that are short once `gone` no longer
 * belong to the order. Never more than what went, and never more than the order
 * is really short of: a piece that was given on top of the order's own
 * production leaves nothing to make.
 */
export async function linesLeftShort<L extends StockOrderLine>(
  db: D1Database,
  salesOrderId: string,
  lines: L[],
  gone: { id: string; productCode: string; quantity: number; spec?: DeadStockSpec }[],
  /** Production orders that come back to life in the same save. */
  revivedPoIds: string[] = [],
): Promise<L[]> {
  if (gone.length === 0) return [];
  const [live, taken] = await Promise.all([
    db
      .prepare("SELECT id, productCode, quantity, status FROM production_orders WHERE salesOrderId = ?")
      .bind(salesOrderId)
      .all<{ id: string; productCode: string | null; quantity: number | null; status: string | null }>(),
    db
      .prepare(
        `SELECT source_po_id AS "poId", so_item_id AS "itemId", so_line_no AS "lineNo"
           FROM stock_allocations
          WHERE sales_order_id = ? AND action = 'ALLOCATE'
          ORDER BY occurred_at ASC, created_at ASC`,
      )
      .bind(salesOrderId)
      .all<{ poId: string | null; itemId: string | null; lineNo: number | null }>(),
  ]);
  const goneIds = new Set(gone.map((p) => p.id));
  const revived = new Set(revivedPoIds);
  // How many of each product the order is short of.
  const room = new Map<string, number>();
  for (const l of lines) room.set(l.productCode ?? "", (room.get(l.productCode ?? "") ?? 0) + qtyOf(l));
  for (const p of live.results ?? []) {
    if (goneIds.has(p.id) || (p.status === "CANCELLED" && !revived.has(p.id))) continue;
    const code = p.productCode ?? "";
    if (room.has(code)) room.set(code, room.get(code)! - qtyOf(p));
  }
  const takenFor = new Map((taken.results ?? []).map((t) => [t.poId ?? "", t]));
  const need = new Map<L, number>();
  for (const p of gone) {
    const qty = Math.min(p.quantity, room.get(p.productCode) ?? 0);
    if (qty <= 0) continue;
    const same = lines.filter((l) => l.productCode === p.productCode && qtyOf(l) - (need.get(l) ?? 0) >= qty);
    const t = takenFor.get(p.id);
    const line =
      same.find((l) => !!t?.itemId && l.id === t.itemId) ??
      same.find((l) => t?.lineNo != null && l.lineNo === Number(t.lineNo)) ??
      same.find((l) => !!p.spec && deadStockFits(l, p.spec)) ??
      same[0];
    if (!line) continue;
    need.set(line, (need.get(line) ?? 0) + qty);
    room.set(p.productCode, room.get(p.productCode)! - qty);
  }
  return lines.filter((l) => need.has(l)).map((l) => ({ ...l, quantity: need.get(l)! }));
}

export const ORDER_CANCELLED = "Order cancelled";

/** The stock pieces the LAST cancel of this order sent back. Read from the
 *  ledger: the cancel wrote its rows with the same time as its history line. */
export async function piecesTheCancelSentBack(
  db: D1Database,
  salesOrderId: string,
): Promise<{ id: string; productCode: string; quantity: number }[]> {
  const [cancel, rows] = await Promise.all([
    db
      .prepare("SELECT MAX(timestamp) AS \"at\" FROM so_status_changes WHERE soId = ? AND toStatus = 'CANCELLED'")
      .bind(salesOrderId)
      .first<{ at: string | null }>(),
    db
      .prepare(
        `SELECT source_po_id AS "poId", product_code AS "code", quantity AS "qty", occurred_at AS "at"
           FROM stock_allocations
          WHERE sales_order_id = ? AND action = 'RELEASE' AND reason = ?`,
      )
      .bind(salesOrderId, ORDER_CANCELLED)
      .all<{ poId: string | null; code: string; qty: number; at: string }>(),
  ]);
  if (!cancel?.at) return [];
  const at = new Date(cancel.at).getTime();
  return (rows.results ?? [])
    .filter((r) => r.poId && new Date(r.at).getTime() === at)
    .map((r) => ({ id: r.poId as string, productCode: r.code, quantity: Number(r.qty) || 0 }));
}

/** Everything the order holds from stock, sent back so that an edit can match
 *  afresh. `ordinary` are the pieces a person ticked; they are offered again. */
export async function planHeldBack(
  db: D1Database,
  by: { orgId: string; salesOrderId: string; now: string; reason: string; actor?: AllocationActor },
): Promise<{ statements: D1PreparedStatement[]; held: AllocatablePO[]; ordinary: string[] }> {
  const [held, dead] = await Promise.all([loadAllocatedPOsForOrder(db, by.salesOrderId), loadDeadStockOrderIds(db)]);
  return {
    held,
    ordinary: held.filter((p) => !dead.has(p.id)).map((p) => p.id),
    statements: await planPiecesBack(db, held, by),
  };
}
