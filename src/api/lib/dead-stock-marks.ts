// ---------------------------------------------------------------------------
// dead-stock-marks — which production orders are FINISHED DEAD STOCK: finished
// goods nobody made for an order, put in through Stock Adjustments (owner
// 2026-12-24). One row per production order. Kept in its own table, not as a
// column on production_orders, so the archive twin of that table is untouched.
//
// `in_use` is 0 while the piece is on the shelf and 1 once an order has it or
// it was taken off. It only ever moves by +1 / -1, and the CHECK refuses a
// second +1: two orders confirmed at the same moment cannot both get one piece.
//
// No imports from the routes: production, costing and delivery all read this.
// ---------------------------------------------------------------------------
import { marks } from "./sql-values";
import { mytYmd } from "./on-time-delivery";
import { memoizeSelfApply, runSelfApply } from "./self-apply";

export const DEAD_STOCK_DDL: string[] = [
  `CREATE TABLE IF NOT EXISTS dead_stock_orders (
     po_id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     product_code TEXT NOT NULL,
     in_use INTEGER NOT NULL DEFAULT 0 CONSTRAINT dead_stock_one_owner CHECK (in_use IN (0, 1)),
     in_adjustment_id TEXT NOT NULL,
     out_adjustment_id TEXT,
     created_at TEXT NOT NULL,
     created_by TEXT,
     created_by_name TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_dead_stock_orders_shelf ON dead_stock_orders (org_id, in_use)`,
];

let memo: Promise<void> | null = null;
/** Migrations do not run on deploy: await this before touching the table. */
export function ensureDeadStockTable(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => memo,
    (p) => { memo = p; },
    () => runSelfApply(db as Parameters<typeof runSelfApply>[0], "dead-stock", DEAD_STOCK_DDL),
  );
}
/** Tests use a fresh database each time. */
export function resetDeadStockMemoForTests(): void {
  memo = null;
}

/** SQL that is true when production order `po` was MADE for its order. Needs
 *  ensureDeadStockTable first. */
export const NOT_DEAD_STOCK_SQL = "NOT EXISTS (SELECT 1 FROM dead_stock_orders ds WHERE ds.po_id = po.id)";

type MarkRow = { poId?: string; po_id?: string };
const poIdOf = (r: MarkRow | null | undefined): string => r?.poId ?? r?.po_id ?? "";

export async function isDeadStockOrder(db: D1Database, poId: string): Promise<boolean> {
  await ensureDeadStockTable(db);
  const row = await db.prepare("SELECT po_id FROM dead_stock_orders WHERE po_id = ?").bind(poId).first<MarkRow>();
  return poIdOf(row) === poId;
}

/** Which of these production orders are finished dead stock. */
export async function deadStockOrdersAmong(db: D1Database, poIds: string[]): Promise<Set<string>> {
  const ids = [...new Set(poIds)];
  if (ids.length === 0) return new Set();
  await ensureDeadStockTable(db);
  const res = await db
    .prepare(`SELECT po_id FROM dead_stock_orders WHERE po_id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<MarkRow>();
  return new Set((res.results ?? []).map(poIdOf).filter(Boolean));
}

export async function loadDeadStockOrderIds(db: D1Database): Promise<Set<string>> {
  await ensureDeadStockTable(db);
  const res = await db.prepare("SELECT po_id FROM dead_stock_orders WHERE out_adjustment_id IS NULL").all<MarkRow>();
  return new Set((res.results ?? []).map(poIdOf).filter(Boolean));
}

/** Each finished dead stock order and the day (Malaysia) its customer order took
 *  the piece, or the day it was put in while it is on the shelf. For the screen
 *  only: completed_date stays empty, or pay, output and the P&L would count it. */
export async function loadDeadStockDays(db: D1Database): Promise<Map<string, string>> {
  await ensureDeadStockTable(db);
  const rows = (await db
    .prepare(`SELECT po_id AS "poId", in_use AS "inUse", created_at AS "createdAt" FROM dead_stock_orders WHERE out_adjustment_id IS NULL`)
    .all<{ poId: string; inUse: number; createdAt: string }>()).results ?? [];
  const days = new Map(rows.map((r) => [r.poId, mytYmd(String(r.createdAt ?? ""))]));
  // The table of allocations exists once a piece was given.
  if (!rows.some((r) => Number(r.inUse) === 1)) return days;
  const taken = await db
    .prepare(
      `SELECT a.source_po_id AS "poId", MAX(a.occurred_at) AS "at" FROM stock_allocations a
         JOIN dead_stock_orders d ON d.po_id = a.source_po_id
        WHERE a.action = 'ALLOCATE' AND d.in_use = 1 AND d.out_adjustment_id IS NULL GROUP BY a.source_po_id`,
    )
    .all<{ poId: string; at: string }>();
  for (const r of taken.results ?? []) if (r.at) days.set(r.poId, mytYmd(String(r.at)));
  return days;
}

/** Rides the batch that gives the piece to an order. No row, no effect. */
export const takeDeadStockStatement = (db: D1Database, poId: string): D1PreparedStatement =>
  db.prepare("UPDATE dead_stock_orders SET in_use = in_use + 1 WHERE po_id = ?").bind(poId);

/** Rides the batch that gives the pieces back. Safe to repeat. */
export const returnDeadStockStatement = (db: D1Database, poIds: string[]): D1PreparedStatement =>
  db.prepare(`UPDATE dead_stock_orders SET in_use = 0 WHERE po_id IN (${marks(poIds)}) AND out_adjustment_id IS NULL`).bind(...poIds);

/** True when a save failed because another save took the piece first. */
export const isDeadStockRace = (e: unknown): boolean =>
  /dead_stock_one_owner/i.test(e instanceof Error ? e.message : String(e));

export const DEAD_STOCK_RACE_ERROR =
  "Another order just took this dead stock piece. Nothing was saved. Try again.";

export const DEAD_STOCK_LOCKED = {
  success: false,
  code: "DEAD_STOCK",
  error:
    "This piece came finished from dead stock, so its steps cannot be changed or scanned. To send it back, cancel the order or release the stock on the sales order.",
} as const;
