// ---------------------------------------------------------------------------
// adjustment-orders — which order took what a Stock Adjustment put in (owner
// 2026-12-26: "if it is matched to an order later, list it in a column").
//
// Nothing is stored for this. A WIP piece: first in, first out over its own
// moves, the same trace that finds who made it. A finished piece is one
// production order of its own, so the order that holds it is exact. A piece
// that goes back on the shelf leaves the order's line again.
// ---------------------------------------------------------------------------
import type { WentTo } from "../../lib/adjustment-orders";
import { ensureDeadStockTable } from "./dead-stock-marks";
import { ensureSpareWipTables } from "./spare-wip-store";
import { ensureStockAllocationSchema } from "./stock-allocations";
import { loadSpareMoves, traceSpare } from "./work-order-stock";
import { col, num, str, type Row } from "./work-order-tables";

/** Rows of `sql(list of ?)` for all ids, 100 at a time. */
async function rowsIn(db: D1Database, ids: string[], sql: (marks: string) => string): Promise<Row[]> {
  const all = [...new Set(ids)];
  const out: Row[] = [];
  for (let i = 0; i < all.length; i += 100) {
    const part = all.slice(i, i + 100);
    out.push(...((await db.prepare(sql(part.map(() => "?").join(","))).bind(...part).all<Row>()).results ?? []));
  }
  return out;
}

const empty = (): WentTo => ({ orders: [], onShelf: 0, takenOut: [] });
const addOrder = (w: WentTo, o: WentTo["orders"][number]): void => {
  const same = w.orders.find((x) => x.no === o.no);
  if (same) same.qty += o.qty;
  else w.orders.push({ ...o });
};
const addOut = (w: WentTo, adjNo: string, qty: number): void => {
  const same = w.takenOut.find((x) => x.adjNo === adjNo);
  if (same) same.qty += qty;
  else w.takenOut.push({ adjNo, qty });
};

async function wipWentTo(db: D1Database, ids: string[]): Promise<Map<string, WentTo>> {
  const out = new Map<string, WentTo>();
  if (ids.length === 0) return out;
  await ensureSpareWipTables(db);
  const pieces = await rowsIn(db, ids, (m) => `SELECT DISTINCT spare_id FROM spare_wip_moves WHERE kind = 'IN' AND adjustment_id IN (${m})`);
  const traces = [...(await loadSpareMoves(db, pieces.map((r) => str(col(r, "spare_id"))))).values()]
    .map((moves) => ({ moves, ...traceSpare(moves) }));
  const wanted = new Set(ids);
  const numbers = new Map(
    (await rowsIn(db, traces.flatMap((t) => [...t.off.keys()]), (m) => `SELECT id, adjNo FROM stock_adjustments WHERE id IN (${m})`))
      .map((r) => [str(r.id), str(r.adjNo ?? col(r, "adj_no"))]),
  );
  const of = (id: string): WentTo | null => {
    if (!wanted.has(id)) return null;
    if (!out.has(id)) out.set(id, empty());
    return out.get(id) ?? null;
  };
  for (const { moves, shelf, taken, returned, off } of traces) {
    for (const m of moves) {
      if (m.kind !== "USE" || returned.has(m.useId)) continue;
      for (const lot of taken.get(m.useId) ?? []) {
        const w = of(lot.adjustmentId);
        if (w) addOrder(w, { no: m.poNo || m.salesOrderNo, salesOrderId: m.salesOrderId, qty: lot.qty, at: m.at });
      }
    }
    for (const lot of shelf) {
      const w = of(lot.adjustmentId);
      if (w) w.onShelf += lot.qty;
    }
    for (const [by, lots] of off) {
      for (const lot of lots) {
        const w = of(lot.adjustmentId);
        if (w) addOut(w, numbers.get(by) ?? "", lot.qty);
      }
    }
  }
  return out;
}

async function finishedWentTo(db: D1Database, ids: string[]): Promise<Map<string, WentTo>> {
  const out = new Map<string, WentTo>();
  if (ids.length === 0) return out;
  await ensureDeadStockTable(db);
  await ensureStockAllocationSchema(db);
  const pieces = await rowsIn(db, ids, (m) =>
    `SELECT d.po_id, d.in_adjustment_id, d.out_adjustment_id, d.in_use, a.adjNo AS out_no,
            po.sales_order_id AS now_so_id, po.sales_order_no AS now_so_no
       FROM dead_stock_orders d
       LEFT JOIN stock_adjustments a ON a.id = d.out_adjustment_id
       LEFT JOIN production_orders po ON po.id = d.po_id
      WHERE d.in_adjustment_id IN (${m}) ORDER BY d.created_at, d.po_id`);
  const held = pieces.filter((r) => num(col(r, "in_use")) === 1 && !str(col(r, "out_adjustment_id")));
  // The latest hand-over of each piece: its order line and the day.
  const given = new Map(
    (await rowsIn(db, held.map((r) => str(col(r, "po_id"))), (m) =>
      `SELECT source_po_id, sales_order_id, sales_order_no, so_line_no, occurred_at FROM stock_allocations
        WHERE action = 'ALLOCATE' AND source_po_id IN (${m}) ORDER BY occurred_at, created_at`))
      .map((r) => [str(col(r, "source_po_id")), r]),
  );
  for (const r of pieces) {
    const id = str(col(r, "in_adjustment_id"));
    const w = out.get(id) ?? empty();
    out.set(id, w);
    if (str(col(r, "out_adjustment_id"))) addOut(w, str(col(r, "out_no")), 1);
    else if (num(col(r, "in_use")) !== 1) w.onShelf += 1;
    else {
      const g = given.get(str(col(r, "po_id")));
      const nowId = str(col(r, "now_so_id"));
      const exact = g && (!nowId || nowId === str(col(g, "sales_order_id")));
      const line = exact ? num(col(g, "so_line_no")) : 0;
      const no = exact ? str(col(g, "sales_order_no")) : str(col(r, "now_so_no"));
      addOrder(w, {
        no: line > 0 ? `${no}-${String(line).padStart(2, "0")}` : no,
        salesOrderId: exact ? str(col(g, "sales_order_id")) : nowId, qty: 1, at: exact ? str(col(g, "occurred_at")) : "",
      });
    }
  }
  return out;
}

/** Adjustment id → where its pieces are. Only for lines that put WIP or
 *  finished dead stock in; a line without one has nothing to tell. */
export async function loadWentTo(
  db: D1Database, rows: { id: string; type: string; direction: string }[],
): Promise<Map<string, WentTo>> {
  const put = (type: string) => rows.filter((r) => r.type === type && r.direction === "IN").map((r) => r.id);
  const [wip, finished] = await Promise.all([wipWentTo(db, put("WIP")), finishedWentTo(db, put("FG"))]);
  return new Map([...wip, ...finished]);
}
