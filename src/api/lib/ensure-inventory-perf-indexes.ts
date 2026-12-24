import type { Env } from "../worker";
import { memoizeSelfApply, runSelfApply, selfApplyForRead } from "./self-apply";

// ---------------------------------------------------------------------------
// ensure-inventory-perf-indexes.ts — fg-stock hot-path indexes.
//
// `GET /api/inventory/fg-stock` derives finished-goods stock for the whole org.
// On a cold / expired snapshot it runs a whole-org compute (self-documented as
// "~8s", BUG-2026-07-13-001 in inventory.ts) that FULL-SCANS the two biggest
// tables on the path — `job_cards` and `piece_pics` — plus a per-request
// freshness probe that takes `MAX(updated_at)` across six source tables. As
// prod data grew, that compute crossed the frontend's 30s `/api/*` abort → the
// endpoint 504s. A 504 here then crashes the Inventory page on ANY refetch
// (delete / edit-save / refresh), so this is the root cause of the "delete a
// SKU and the whole page flashes back to the dashboard" report.
//
// These indexes remove the full scans on both the cold-compute path and the
// (every-request) freshness probe. Migrations do NOT auto-apply on deploy (see
// CLAUDE.md); the canonical DDL is in migrations/0209_inventory_perf_indexes.sql
// but it only reaches PROD via this runtime ensure.
//
// Column casing: the route SQL uses camelCase identifiers (`WHERE orgId = ?`,
// `GROUP BY jobCardId`, `pic1Id IS NOT NULL`) that a rewrite layer translates
// to the snake_case PHYSICAL columns (column-rename-map.json: orgId→org_id,
// jobCardId→job_card_id, pic1Id→pic1_id, updatedAt→updated_at). DDL run directly
// here is NOT rewritten, so it must name the physical snake_case columns — same
// as ensure-finance-org.ts. Using camelCase would create an index on a
// non-existent column (or nothing) and silently defeat the fix.
//
// Sent through runSelfApply, which reads the catalog first: CREATE INDEX takes
// its table lock before it finds the index already there, so an index that
// exists must not be sent at all (BUG-2026-12-24-890).
// ---------------------------------------------------------------------------

const INVENTORY_PERF_INDEX_STATEMENTS: string[] = [
  // Cold whole-org compute — the two full-scanned big tables + the products read.
  "CREATE INDEX IF NOT EXISTS idx_job_cards_org_id ON job_cards (org_id)",
  "CREATE INDEX IF NOT EXISTS idx_piece_pics_org_jc_done ON piece_pics (org_id, job_card_id) WHERE pic1_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_products_org_status ON products (org_id, status)",
  // Per-request freshness probe: MAX(updated_at) over each fg-stock source table.
  "CREATE INDEX IF NOT EXISTS idx_job_cards_updated_at ON job_cards (updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_production_orders_updated_at ON production_orders (updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_delivery_orders_updated_at ON delivery_orders (updated_at)",
];

let inventoryPerfIndexPromise: Promise<void> | null = null;

export function ensureInventoryPerfIndexes(
  db: Env["Variables"]["DB"],
): Promise<void> {
  return selfApplyForRead("inventory-perf-indexes", () =>
    memoizeSelfApply(
      () => inventoryPerfIndexPromise,
      (p) => { inventoryPerfIndexPromise = p; },
      () => runSelfApply(db, "inventory-perf-indexes", INVENTORY_PERF_INDEX_STATEMENTS),
    ),
  );
}
