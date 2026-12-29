// ---------------------------------------------------------------------------
// fg-offer: finished dead stock goes to the OPEN orders that wait for exactly
// that build, the same way spare WIP does (offerStock). Owner 2026-12-24: "in"
// works the same for WIP and FG.
//
// The found piece moves to the order with the writes an order confirm uses, and
// the order's own production order for that piece is cancelled, so nothing is
// made twice. Everything after that already works from those two facts: a
// release or an order cancel sends the piece back, and what the order is then
// short of is built again (order-stock.ts linesLeftShort).
//
// Only an order nothing was made for is given one, and only while its Fabric
// Cutting is not Sent (owner 2026-12-24). Other departments' Sent does not
// matter. What it has on a production order comes off that order. A sofa's Fabric Cutting is one card for
// the whole set, so a sofa takes found pieces only when they cover the set.
// ---------------------------------------------------------------------------
import { cascadePoCompletionToSO } from "../routes/production-orders/_helpers";
import { genStatusId } from "../routes/sales-orders/_helpers";
import { freshReads } from "./db-reads";
import { loadDeadStockShelf } from "./dead-stock-fg";
import { isDeadStockRace, takeDeadStockStatement } from "./dead-stock-marks";
import { PIECES_OUT_SQL } from "./order-pieces-out";
import { assignSourceLines, ensureProductionOrderStockLine } from "./production-order-line";
import { invalidateOrderCascadeSnapshots } from "./snapshot";
import type { SpareActor } from "./spare-wip-store";
import {
  buildAllocationStatement, buildOwnershipTransferStatements, deadStockFits, loadAllocatablePOs, type AllocatablePO, type DeadStockSpec,
} from "./stock-allocations";
import { abortIf, col, ensureWorkOrderTables, num, str, type Row } from "./work-order-tables";

const marks = (n: number): string => Array(n).fill("?").join(",");
/** True for a card that keeps its order from being given a found piece. */
const TOUCHED = `(jc.status <> 'WAITING' OR (jc.department_code = 'FAB_CUT' AND COALESCE(jc.distributed_at, '') <> '')
  OR EXISTS (SELECT 1 FROM work_order_cards w JOIN work_order_scans s ON s.request_id = w.claim_id
              WHERE w.active = 1 AND w.job_card_id = jc.id AND s.result_json IS NULL))`;

export type FinishedGiven = { salesOrderId: string; orderNo: string; replaced: string; piece: string; productCode: string; offOrders: string[] };

/** One line per order, for the message after saving. */
export function describeGiven(given: FinishedGiven[]): string[] {
  const byOrder = new Map<string, FinishedGiven[]>();
  for (const g of given) byOrder.set(g.orderNo, [...(byOrder.get(g.orderNo) ?? []), g]);
  return [...byOrder].map(([no, list]) => {
    const off = [...new Set(list.flatMap((g) => g.offOrders))].sort();
    return `${no} is filled from stock: ${list.map((g) => g.productCode).join(", ")}. It is on Pending Delivery once every piece is ready.${off.length ? ` Its pieces came off ${off.join(", ")}; print ${off.length === 1 ? "it" : "them"} again.` : ""}`;
  });
}

const specOf = (r: Row): DeadStockSpec => ({
  sizeCode: str(col(r, "size_code")), sizeLabel: str(col(r, "size_label")), fabricCode: str(col(r, "fabric_code")),
  gapInches: num(col(r, "gap_inches")), divanHeightInches: num(col(r, "divan_height_inches")),
  legHeightInches: num(col(r, "leg_height_inches")), specialOrder: str(col(r, "special_order")),
});

export async function offerFinished(rawDb: D1Database, orgId: string, actor: SpareActor): Promise<FinishedGiven[]> {
  const db = freshReads(rawDb);
  const codes = [...new Set((await loadDeadStockShelf(db, orgId)).map((s) => s.productCode))];
  if (codes.length === 0) return [];
  await ensureWorkOrderTables(db);
  await ensureProductionOrderStockLine(db);
  const res = await db
    .prepare(
      `SELECT po.*, so.customer_name AS so_customer, so.customer_state AS so_state, so.company_so_id AS so_no, so.status AS so_status,
              CASE WHEN EXISTS (SELECT 1 FROM job_cards jc WHERE jc.production_order_id = po.id AND ${TOUCHED})
                     OR po.id IN (${PIECES_OUT_SQL}) THEN 1 ELSE 0 END AS touched
         FROM production_orders po
         JOIN sales_orders so ON so.id = po.sales_order_id
        WHERE po.status <> 'CANCELLED' AND so.status IN ('CONFIRMED', 'IN_PRODUCTION')
          AND NOT (CASE WHEN so.is_service_order THEN TRUE ELSE FALSE END)
          AND po.sales_order_id IN (SELECT p2.sales_order_id FROM production_orders p2
                                     WHERE p2.status = 'PENDING' AND p2.product_code IN (${marks(codes.length)}))`,
    )
    .bind(...codes)
    .all<Row>();

  // One bed, one accessory, or one whole sofa set (same order, same fabric).
  const sets = new Map<string, Row[]>();
  for (const r of res.results ?? []) {
    const sofa = str(col(r, "item_category")) === "SOFA";
    const key = sofa ? `${str(col(r, "sales_order_id"))}|${str(col(r, "fabric_code"))}` : str(r.id);
    sets.set(key, [...(sets.get(key) ?? []), r]);
  }
  const due = (rows: Row[]) => rows.map((r) => str(col(r, "target_end_date")) || "9999").sort()[0];
  const waiting = [...sets.values()]
    .filter((rows) => rows.every((r) =>
      str(r.status) === "PENDING" && num(r.touched) === 0 && num(r.quantity) === 1 && codes.includes(str(col(r, "product_code"))) &&
      num(col(r, "is_stock")) !== 1 && col(r, "is_stock") !== true && !str(r.repairScope ?? r.repairscope)))
    .sort((a, b) => due(a).localeCompare(due(b)) || str(col(a[0], "po_no")).localeCompare(str(col(b[0], "po_no"))));
  if (waiting.length === 0) return [];

  let pool: AllocatablePO[] = [];
  const load = async () => {
    pool = (await Promise.all(codes.map((code) => loadAllocatablePOs(db, code)))).flat().filter((p) => p.deadStock && p.isFinished);
  };
  await load();
  const given: FinishedGiven[] = [];
  for (const rows of waiting) {
    const free = [...pool];
    const pairs: { row: Row; piece: AllocatablePO }[] = [];
    for (const row of rows) {
      const i = free.findIndex((p) => p.productCode === str(col(row, "product_code")) && p.quantity === 1 && deadStockFits(specOf(row), p.spec ?? {}));
      if (i < 0) break;
      pairs.push({ row, piece: free.splice(i, 1)[0] });
    }
    if (pairs.length < rows.length) continue;
    const soId = str(col(rows[0], "sales_order_id")), soNo = str(col(rows[0], "so_no")), status = str(col(rows[0], "so_status"));
    const now = new Date().toISOString();
    const lines = await db.prepare("SELECT id, line_no, product_code, quantity, item_category FROM sales_order_items WHERE sales_order_id = ?").bind(soId).all<Row>();
    const itemOf = new Map((lines.results ?? []).map((l) => [num(col(l, "line_no")), str(l.id)]));
    const orderLines = (lines.results ?? []).map((l) => ({
      lineNo: num(col(l, "line_no")), productCode: str(col(l, "product_code")), quantity: num(l.quantity), itemCategory: str(col(l, "item_category")),
    }));
    // The line the replaced production order was made for; an old one has it only in its number.
    const lineOf = (row: Row) =>
      num(col(row, "source_line_no")) ||
      assignSourceLines(orderLines, [{ id: str(row.id), lineNo: num(col(row, "line_no")), productCode: str(col(row, "product_code")) }])[0].sourceLineNo;
    const poIds = pairs.map((p) => str(p.row.id));
    const onOrder = await db
      .prepare(
        `SELECT DISTINCT o.id, o.order_no, w.production_order_id FROM work_order_cards w JOIN work_orders o ON o.id = w.work_order_id
          WHERE w.active = 1 AND w.production_order_id IN (${marks(poIds.length)})`,
      )
      .bind(...poIds)
      .all<Row>();
    const on = onOrder.results ?? [], workOrders = [...new Set(on.map((r) => str(r.id)))];
    const names = pairs.map(({ row, piece }) => ({
      salesOrderId: soId, orderNo: soNo, replaced: str(col(row, "po_no")), piece: piece.poNo ?? piece.id, productCode: piece.productCode,
      offOrders: on.filter((r) => str(col(r, "production_order_id")) === str(row.id)).map((r) => str(col(r, "order_no"))),
    }));
    try {
      await db.batch([
        // Started, sent or cancelled since it was read: nothing is written.
        abortIf(db, `EXISTS (SELECT 1 FROM job_cards jc WHERE jc.production_order_id IN (${marks(poIds.length)}) AND ${TOUCHED})`, poIds),
        abortIf(db, `EXISTS (SELECT 1 FROM production_orders WHERE id IN (${marks(poIds.length)}) AND status <> 'PENDING')`, poIds),
        abortIf(db, "EXISTS (SELECT 1 FROM sales_orders WHERE id = ? AND status <> ?)", [soId, status]),
        ...pairs.flatMap(({ row, piece }) => {
          const lineNo = num(col(row, "line_no")), poId = str(row.id);
          return [
            takeDeadStockStatement(db, piece.id),
            ...buildOwnershipTransferStatements(db, [piece.id], {
              salesOrderId: soId, salesOrderNo: soNo, customerName: str(col(row, "so_customer")), customerState: str(col(row, "so_state")),
              lineNo: lineOf(row),
            }, now),
            buildAllocationStatement(db, "ALLOCATE", {
              productCode: piece.productCode, quantity: 1, salesOrderId: soId, salesOrderNo: soNo, soItemId: itemOf.get(lineNo) ?? null,
              soLineNo: lineNo || null, sourcePoId: piece.id, actor: { type: "USER", id: actor.id, name: actor.name }, occurredAt: now,
              reason: "Finished dead stock given to an open order", orgId,
            }),
            // No pre_cancel_status: undoing an order cancel must not bring it back.
            db.prepare("UPDATE production_orders SET status = 'CANCELLED', updated_at = ? WHERE id = ?").bind(now, poId),
            db.prepare("UPDATE job_cards SET status = 'CANCELLED' WHERE production_order_id = ? AND status = 'WAITING'").bind(poId),
          ];
        }),
        db.prepare(`UPDATE work_order_cards SET active = 0, closed_reason = 'REMOVED' WHERE active = 1 AND production_order_id IN (${marks(poIds.length)})`).bind(...poIds),
        // Nothing left on it: the production order is over.
        ...workOrders.map((id) =>
          db
            .prepare(
              `UPDATE work_orders SET cancelled_at = ?, cancelled_by_name = ? WHERE id = ? AND cancelled_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM work_order_cards w WHERE w.work_order_id = work_orders.id AND COALESCE(w.closed_reason, '') <> 'REMOVED')`,
            )
            .bind(now, actor.name, id)),
        db
          .prepare(
            `INSERT INTO so_status_changes (id, soId, fromStatus, toStatus, changedBy, timestamp, notes, autoActions)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(genStatusId(), soId, status, status, actor.name ?? "System", now, "Finished dead stock used",
            JSON.stringify(names.map((n) => `Used finished dead stock ${n.productCode}: ${n.piece}. Cancelled PO ${n.replaced}`))),
      ]);
    } catch (e) {
      // Somebody was faster. The next order may still take what is left.
      console.error(`[fg-offer] ${soNo} not filled`, e);
      if (isDeadStockRace(e)) await load();
      continue;
    }
    pool = free;
    given.push(...names);
    await cascadePoCompletionToSO(db, [soId]);
  }
  if (given.length > 0) await invalidateOrderCascadeSnapshots(rawDb, orgId, "sales");
  return given;
}
