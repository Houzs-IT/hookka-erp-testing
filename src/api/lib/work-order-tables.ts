// ---------------------------------------------------------------------------
// work-order-tables — the tables of the Production Order document (PRD-YYMM-NNN)
// and the few questions other modules ask about it. No imports from the spare
// WIP or production modules, so any of them can use this file.
//
// "Work order" is the code name: `production_orders` already means one order
// line's record.
//
//   work_orders        one row per document: one department, who, when, sent,
//                      cancelled. No progress is stored: it is read off the
//                      job cards.
//   work_order_lines   one kind of piece per line; `spec_json` describes the
//                      piece when the line also makes extras for stock
//   work_order_cards   the job cards on it. `is_stock` = a stock piece made for
//                      this order. `active` = 0 once the order lets the card go.
//   work_order_scans   one row per count reported on a phone, so a double tap
//                      or a retry never counts twice
//
// Migration 0270 is the record; this is what runs.
// ---------------------------------------------------------------------------
import { freshReads } from "./db-reads";
import type { WorkOrderHeld } from "../../lib/work-order-types";
import { memoizeSelfApply, runSelfApply } from "./self-apply";

export const WORK_ORDER_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS work_orders (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     order_no TEXT NOT NULL,
     barcode_token TEXT NOT NULL UNIQUE,
     dept_code TEXT NOT NULL,
     source TEXT NOT NULL,
     request_id TEXT NOT NULL,
     request_json TEXT NOT NULL,
     result_json TEXT NOT NULL,
     due_date TEXT,
     created_at TEXT NOT NULL,
     created_by TEXT,
     created_by_name TEXT,
     sent_at TEXT,
     sent_by_name TEXT,
     cancelled_at TEXT,
     cancelled_by_name TEXT,
     UNIQUE (org_id, order_no),
     UNIQUE (org_id, request_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_work_orders_dept ON work_orders (org_id, dept_code, created_at)`,
  `CREATE TABLE IF NOT EXISTS work_order_lines (
     work_order_id TEXT NOT NULL,
     line_no INTEGER NOT NULL,
     line_key TEXT NOT NULL,
     wip_code TEXT NOT NULL,
     category TEXT NOT NULL DEFAULT '',
     model TEXT NOT NULL DEFAULT '',
     part_name TEXT NOT NULL DEFAULT '',
     size_label TEXT NOT NULL DEFAULT '',
     fabric_code TEXT NOT NULL DEFAULT '',
     special TEXT NOT NULL DEFAULT '',
     spec_json TEXT,
     PRIMARY KEY (work_order_id, line_no)
   )`,
  // added_status: the card's status when it was put on, read inside the same
  // transaction. A card finished or cancelled in between refuses the save.
  // in_spare / spare_round: whether this stock piece stands in spare WIP now,
  // and how many times it went in and out (complete, undo, complete again).
  // claim_id / claimed_at: the phone count that is completing this card.
  `CREATE TABLE IF NOT EXISTS work_order_cards (
     work_order_id TEXT NOT NULL,
     job_card_id TEXT NOT NULL,
     line_no INTEGER NOT NULL,
     production_order_id TEXT NOT NULL,
     is_stock INTEGER NOT NULL DEFAULT 0,
     qty INTEGER NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     closed_reason TEXT,
     added_status TEXT NOT NULL CHECK (added_status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')),
     stamped_sent INTEGER NOT NULL DEFAULT 0,
     in_spare INTEGER NOT NULL DEFAULT 0,
     spare_round INTEGER NOT NULL DEFAULT 0,
     adjustment_id TEXT,
     claim_id TEXT,
     claimed_at TEXT,
     PRIMARY KEY (work_order_id, job_card_id)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uniq_work_order_active_card
     ON work_order_cards (job_card_id) WHERE active = 1`,
  `CREATE INDEX IF NOT EXISTS idx_work_order_cards_card ON work_order_cards (job_card_id)`,
  `CREATE INDEX IF NOT EXISTS idx_work_order_cards_po ON work_order_cards (production_order_id)`,
  `CREATE TABLE IF NOT EXISTS work_order_scans (
     org_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     payload TEXT NOT NULL,
     result_json TEXT,
     created_at TEXT NOT NULL,
     PRIMARY KEY (org_id, request_id)
   )`,
];

let memo: Promise<void> | null = null;
/** Migrations do not run on deploy: await this before touching the tables. */
export function ensureWorkOrderTables(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => memo,
    (p) => { memo = p; },
    () => runSelfApply(db as Parameters<typeof runSelfApply>[0], "work-orders", WORK_ORDER_DDL),
  );
}
export function resetWorkOrderMemoForTests(): void {
  memo = null;
}

export type Row = Record<string, unknown>;
export const num = (v: unknown): number => Number(v ?? 0) || 0;
export const str = (v: unknown): string => (v == null ? "" : String(v));
/** Rows come back snake_case or camelCase depending on the adapter. */
export const col = (r: Row, snake: string): unknown =>
  r[snake] !== undefined ? r[snake] : r[snake.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())];

/** A statement that breaks its whole transaction when `condition` is true: it
 *  then writes a row without the request id the table insists on. */
export const abortIf = (db: D1Database, condition: string, binds: unknown[] = []): D1PreparedStatement =>
  db
    .prepare(`INSERT INTO work_order_scans (org_id, request_id, payload, created_at) SELECT 'guard', NULL, '', '' WHERE ${condition}`)
    .bind(...binds);

/** SQL, true for a production order that is NOT a stock piece made for a work
 *  order. Such a piece stops at one department (a webbed frame): it is never a
 *  finished product, although its production order ends COMPLETED. */
export const notPartStockSql = (poIdColumn: string): string =>
  `NOT EXISTS (SELECT 1 FROM work_order_cards wosc WHERE wosc.is_stock = 1 AND wosc.production_order_id = ${poIdColumn})`;

/** The production orders that are stock pieces of a work order. For readers
 *  that must never fail because of this module: no table yet = none. */
export async function loadPartStockOrderIds(db: D1Database): Promise<Set<string>> {
  try {
    const res = await db
      .prepare("SELECT production_order_id FROM work_order_cards WHERE is_stock = 1")
      .all<Row>();
    return new Set((res.results ?? []).map((r) => str(col(r, "production_order_id"))));
  } catch {
    return new Set();
  }
}

export async function isPartStockOrder(db: D1Database, poId: string): Promise<boolean> {
  try {
    const r = await db
      .prepare("SELECT job_card_id FROM work_order_cards WHERE is_stock = 1 AND production_order_id = ? LIMIT 1")
      .bind(poId)
      .first<Row>();
    return !!r && !!col(r, "job_card_id");
  } catch {
    return false;
  }
}

/** Which cards of these production orders are on an open work order. */
export async function loadHeldCards(db: D1Database, poIds: string[]): Promise<Set<string>> {
  if (poIds.length === 0) return new Set();
  const res = await db
    .prepare(
      `SELECT job_card_id FROM work_order_cards
        WHERE active = 1 AND production_order_id IN (${poIds.map(() => "?").join(",")})`,
    )
    .bind(...poIds)
    .all<Row>();
  return new Set((res.results ?? []).map((r) => str(col(r, "job_card_id"))));
}

/**
 * The open production orders that unfinished cards of an order (or of some of
 * its production orders, or some cards) are on. A change that rebuilds or
 * removes those cards must be refused: the paper on the floor would then ask
 * for pieces nobody needs, or show the order as cancelled.
 */
export async function openOrdersHolding(
  db: D1Database,
  of: { salesOrderId: string } | { consignmentOrderId: string } | { poIds: string[] } | { jobCardIds: string[] },
): Promise<WorkOrderHeld[]> {
  const [cond, binds]: [string, string[]] =
    "salesOrderId" in of ? ["po.sales_order_id = ?", [of.salesOrderId]]
    : "consignmentOrderId" in of ? ["po.consignment_order_id = ?", [of.consignmentOrderId]]
    : "poIds" in of ? [`po.id IN (${of.poIds.map(() => "?").join(",")})`, of.poIds]
    : [`w.job_card_id IN (${of.jobCardIds.map(() => "?").join(",")})`, of.jobCardIds];
  if (binds.length === 0) return [];
  await ensureWorkOrderTables(db);
  const res = await freshReads(db)
    .prepare(
      `SELECT o.id, o.order_no, w.job_card_id FROM work_order_cards w
         JOIN work_orders o ON o.id = w.work_order_id
         JOIN job_cards jc ON jc.id = w.job_card_id
         JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.active = 1 AND o.cancelled_at IS NULL
          AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED') AND ${cond}
        ORDER BY o.order_no, w.job_card_id`,
    )
    .bind(...binds)
    .all<Row>();
  const out = new Map<string, WorkOrderHeld>();
  for (const r of res.results ?? []) {
    const id = str(r.id);
    const held = out.get(id) ?? { id, orderNo: str(col(r, "order_no")), jobCardIds: [] };
    held.jobCardIds.push(str(col(r, "job_card_id")));
    out.set(id, held);
  }
  return [...out.values()];
}

export const heldByOrders = (held: WorkOrderHeld[]): string =>
  `These pieces are on production order ${held.map((h) => h.orderNo).join(", ")}. Take them off ${held.length === 1 ? "that production order" : "those production orders"} first, then change this. The other pieces on it stay.`;

export const onProductionOrder = (held: WorkOrderHeld[]) =>
  ({ success: false, code: "ON_PRODUCTION_ORDER", error: heldByOrders(held), held }) as const;
