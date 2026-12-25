// ---------------------------------------------------------------------------
// Module-level helpers extracted VERBATIM from production-orders.ts.
// Behaviour-preserving split: this file contains only the non-endpoint
// declarations (types, mappers, cascades, cache + id helpers). All route
// handlers remain in production-orders.ts, which imports/re-exports from here.
// ---------------------------------------------------------------------------
import { combineSofaGroupSpecials, sofaGroupKey } from "../../../lib/sofa-group-specials";
import { buildPoSearchClause, SEARCH_ROW_CAP } from "./po-search";
import type { Context } from "hono";
import { canAdvanceToReadyToShip, READY_TO_SHIP_FROM_SQL } from "../../lib/ready-to-ship-guard";
import { cardsBeforePackingDone, isPillow } from "../../../lib/delivery-pipeline";
import { runSelfApply, memoizeSelfApply } from "../../lib/self-apply";
import type { SupabaseAdapter } from "../../lib/supabase-compat";
import {
  transitionConsumesUpstream,
  blockerMessage,
  type SequenceBlocker,
  type SequenceCard,
} from "../../lib/sequence-lock";
import { coveringFabCut, enforcedSequenceBlockers, SEQUENCE_UNLOCK_ROLES } from "../../lib/sequence-lock-scope";
import {
  validateUnlockReason,
  type UnlockReasonCode,
} from "../../lib/sequence-unlock-reasons";
import type { Env } from "../../worker";
import { postProductionOrdersCompletion } from "../../lib/fg-completion";
import { archiveUnionSource } from "../../lib/archive-union";
import {
  consumeRawMaterials,
  loadConsumeSettings,
  loadConsumeState,
  loadLaborReads,
  postJobCardLabor,
  postJobCardsLabor,
  type ConsumeAsk,
  type ConsumeReads,
  type ConsumeResult,
  type LaborReads,
} from "../../lib/po-cost-cascade";
import { freshAll } from "../../lib/worker-penalties";
import {
  computeFcFabricUsageMeters,
  fetchBomWipComponentsByCode,
  fetchSofaSiblingsByGroupKey,
  sofaSiblingGroupKey,
  type SiblingPo,
} from "../../lib/fabric-usage";
import { checkProductionOrderLocked, lockedResponse } from "../../lib/lock-helpers";
// job_cards.completed_at — the INSTANT a card completed, captured alongside the
// date-only completed_date (which is unchanged). See the header of that module
// for why the instant is only ever OBSERVED, never derived from a date.
import {
  ensureJobCardCompletedAt,
  observedCompletionAt,
  readCompletedAt,
  reconcileCompletedAt,
} from "../../lib/job-card-completed-at";
import { emitAudit, emitAudits } from "../../lib/audit";
import { actorName as requestActorName } from "../../lib/actor-name";
import { sentTransition } from "../../lib/job-card-sent";
import { applyPackingRack } from "../../lib/packing-rack-write";
import { getOrgId, tryGetOrgId, DEFAULT_ORG_ID } from "../../lib/tenant";
import { cardsFilledFromSpare, describeReturn, NO_WORKER_ON_STOCK_STEP, planSpareReturn, stockFilledAmong, type SpareReturnPlan } from "../../lib/spare-wip-store";
import { giveSpareToOrder, offerStockToOrders, spareActor, stampSpareMarks } from "../../lib/spare-wip-hooks";
import { cancelIntoSpare, finishedSteps, syncStockPiece, syncStockPieces, takeStockPieceBack } from "../../lib/work-order-stock";
import { isPartStockOrder } from "../../lib/work-order-tables";
import { DEAD_STOCK_LOCKED, deadStockOrdersAmong, isDeadStockOrder } from "../../lib/dead-stock-marks";
import {
  poListCacheVersion,
  invalidateProductionListCaches,
} from "../../lib/po-list-cache";
// Phase 6 — parallel event sourcing for JC mutations. appendJobCardEvent
// writes go after the UPDATE lands so the source-of-truth row is committed
// before we narrate what changed; a write failure here does NOT roll the
// UPDATE back (events are audit-only, not the transactional source).
import {
  diffJobCardEvents,
  recordJobCardEvents,
} from "../../lib/job-card-events";
// Google Sheets sync (fire-and-forget). Helper silently no-ops when
// GOOGLE_SHEETS_SA_KEY is missing — see docs/SHEETS-SYNC.md.
import { syncJobCardToSheet } from "../../lib/sheets-sync";
import { planCompletionPieceStamps } from "../../lib/completion-piece-stamp";
// Per-request leadtime map → expectedDueDate computation. The Production
// overview cell flips its text colour to teal when a JC's persisted
// dueDate doesn't match what the *current* leadtime config says it
// should be (operator manually moved it, OR config changed underneath
// it). Computed at read time, never persisted — purely derived.
import {
  loadLeadTimes,
  leadDaysFor,
  addDays,
  type LeadTimeMap,
} from "../../lib/lead-times";
import { halves } from "../../lib/halves";
import { refreshCurrentDepartments } from "../../lib/po-current-department";
import { marks, tuples } from "../../lib/sql-values";
// HB-only completion gate (commit 9086352 + this commit). When a BEDFRAME PO
// carries specialOrder "Headboard Only", the SO/CO line really is HB-only —
// any DIVAN job_cards are either (a) filtered out at PO creation by the
// production-builder forward-only fix, or (b) legacy stragglers from before
// that fix that we don't touch (per memory feedback_protect_completed_work).
// Either way, completion math must ignore wipType=DIVAN so the HB pack alone
// can flip the PO to COMPLETED → SO/CO to READY_TO_SHIP.
// ---------------------------------------------------------------------------
// HB-only completion filter — single helper used by every "are all JCs done?"
// gate so the rule stays in one place. Returns the JC list with DIVAN entries
// dropped when the PO is BEDFRAME + Headboard Only; otherwise returns the
// list unchanged. The match is on jc.wipType (the BOM tag set at PO creation
// — see _shared/production-builder breakBomIntoWips), not on labels/codes,
// so any future BOM relabeling stays self-consistent.
//
// Why we filter rather than delete legacy DIVAN JCs: per Wei Siang
// 2026-05-10 ("不用理 之后的"), legacy HB-only POs that already created
// DIVAN job_cards before commit 9086352 must keep those rows untouched.
// The cleanup endpoint /api/import/cleanup-headboard-only-divans (added in
// 9086352) is the explicit opt-in path for clearing them.
//
// The definition now lives in src/api/lib/wip-expected.ts next to the rest of
// the WIP structure helpers, so the cascade and the reconciliation share ONE
// copy. Re-exported here because every existing caller imports it from this
// module.
// ---------------------------------------------------------------------------
export { filterJcsForCompletionGate } from "../../lib/wip-expected";
import {
  filterJcsForCompletionGate,
  isWipActive,
  isWipTerminalDone,
  poOrphanedUpstream,
  wipTerminalCards,
} from "../../lib/wip-expected";
import { branchEndsBelow, directUpstreamInBranch, isSideStart } from "../../lib/branch-upstream";
import { wipItemType } from "../../lib/wip-reset";
import { todayYmdMY } from "../../../lib/utils";
import { mytYymm } from "../../../lib/doc-number";

// Self-applying migrations for the production-orders / job-cards space.
// Mirrors the pattern in src/api/routes/sales-orders.ts:1492 — each ALTER
// runs IF NOT EXISTS so it's idempotent + cheap, and the module-level
// promise gates one round of ALTERs per isolate boot, not per request.
//
// Added 2026-05-07: distributedAt on job_cards — the dept sheet needs a
// per-JC "Sent to floor" tick that survives sessions/devices so operators
// stop double-printing the same sheet.
export let pendingMigrations: Promise<void> | null = null;
export function ensurePendingMigrations(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => pendingMigrations, (p) => { pendingMigrations = p; }, async () => {
    const stmts = [
      "ALTER TABLE job_cards ADD COLUMN IF NOT EXISTS distributedAt TEXT",
      // Who ticked "Sent" (display name), set by the server on the PATCH.
      "ALTER TABLE job_cards ADD COLUMN IF NOT EXISTS distributed_by TEXT",
      // Sequence-unlock audit (PRD T-013 R10/R12, 2026-09-17). The weekly
      // review groups by these; `reason` stays the human sentence. Mirrored in
      // migrations-postgres/0262_scan_override_audit_reason_code.sql for the record
      // — this ensure is what reaches prod.
      "ALTER TABLE scan_override_audit ADD COLUMN IF NOT EXISTS reason_code TEXT",
      "ALTER TABLE scan_override_audit ADD COLUMN IF NOT EXISTS department_code TEXT",
      "ALTER TABLE scan_override_audit ADD COLUMN IF NOT EXISTS blocked_by TEXT",
      "ALTER TABLE scan_override_audit ADD COLUMN IF NOT EXISTS actor_kind TEXT",
      // ON HOLD reason columns (BUG-2026-06-24-008). The production list READ
      // joins sales_orders / consignment_orders and SELECTs
      // hold_reason/held_by/held_at (attachCustomerSO). Those columns are added
      // by the SO/CO WRITE path's own ensure — but the production read's cold
      // recompute can run BEFORE any SO/CO write has created them on this DB,
      // so the recompute 500s ("column hold_reason does not exist"). It stayed
      // hidden while the stale snapshot was served (never recomputed); forcing a
      // recompute exposed it. Ensure them on the READ path too. TEXT for all
      // three is type-safe (IF NOT EXISTS no-ops if the SO/CO ensure already
      // created them; a timestamp string stores fine in TEXT).
      "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS hold_reason TEXT",
      "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS held_by TEXT",
      "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS held_at TEXT",
      "ALTER TABLE consignment_orders ADD COLUMN IF NOT EXISTS hold_reason TEXT",
      "ALTER TABLE consignment_orders ADD COLUMN IF NOT EXISTS held_by TEXT",
      "ALTER TABLE consignment_orders ADD COLUMN IF NOT EXISTS held_at TEXT",
      // Undo for a cancel (owner 2026-08-04: "i silap cancel" — "reverse 或者
      // undo 这样的意思，不是吗？这样不是比较简单吗？").
      //
      // Cancel used to be a one-way door purely because it was LOSSY: the
      // cascade overwrote every in-flight job card's status with 'CANCELLED'
      // and nothing recorded what it had been, so even an admin could not put
      // the floor back the way it was. Remembering the prior status makes the
      // reverse exact instead of a guess — which is the whole difference
      // between an undo and a second, different mistake.
      //
      // Also `pre_hold_status`: the SO detail page has always read
      // `order.preHoldStatus` to decide where Resume goes, but nothing ever
      // wrote it, so an IN_PRODUCTION order put on hold resumed to CONFIRMED —
      // silently moved BACKWARDS a stage.
      "ALTER TABLE production_orders ADD COLUMN IF NOT EXISTS pre_cancel_status TEXT",
      "ALTER TABLE job_cards ADD COLUMN IF NOT EXISTS pre_cancel_status TEXT",
      "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS pre_cancel_status TEXT",
      "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS pre_hold_status TEXT",
      // BUG-2026-05-12 (FOAM 326 cleanup): WIP cascade idempotency log. Every
      // call to applyWipInventoryChange first INSERTs into this table with
      // ON CONFLICT DO NOTHING; if no row was inserted the cascade
      // short-circuits. Atomic, concurrent-safe, catches the cross-session
      // replay case BUG-005 misses (backfill scripts, retries, migration
      // imports re-firing the cascade on already-final-state JCs).
      //
      // org_id is TEXT (not UUID) to match the multi-tenant skeleton from
      // migration 0049 — every Hookka table uses TEXT 'hookka' as the tenant
      // scope. The initial deploy on 2026-05-12 declared this as UUID by
      // mistake, which caused every INSERT to fail silently (caught + logged
      // as warning, so cascade still ran but without the idempotency guard
      // active). The ALTER fixes any existing-with-wrong-type rows in place.
      `CREATE TABLE IF NOT EXISTS wip_cascade_log (
         id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         org_id      TEXT NOT NULL,
         job_card_id TEXT NOT NULL,
         from_status TEXT,
         to_status   TEXT NOT NULL,
         source      TEXT NOT NULL,
         applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
       )`,
      // Fix prior-deploy mistake — flip org_id from UUID to TEXT if needed.
      // ALTER ... USING is idempotent: re-running when already TEXT is a no-op.
      `ALTER TABLE wip_cascade_log
         ALTER COLUMN org_id TYPE TEXT USING org_id::text`,
      // FIX B (2026-08-08): the ticket is an OCCURRENCE, not a transition.
      // `attempt` counts how many times this exact (from → to) has already
      // been applied to this card, so a card that was completed, reverted and
      // completed again claims a NEW ticket instead of colliding with its own
      // first one. Existing rows default to 0 and are already unique on
      // (org, jc, from, to), so the new indexes build over live data with no
      // backfill. `seq` gives the log a total order — "what was the last thing
      // we did to this card?" is the whole replay test, and two rows written
      // inside one transaction share `applied_at`.
      "ALTER TABLE wip_cascade_log ADD COLUMN IF NOT EXISTS attempt INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE wip_cascade_log ADD COLUMN IF NOT EXISTS seq BIGSERIAL",
      // The old keys are what swallowed the second completion — they must GO,
      // not merely be joined by the new ones, or the collision survives.
      "DROP INDEX IF EXISTS uniq_wip_cascade_log_transition",
      "DROP INDEX IF EXISTS uniq_wip_cascade_log_initial",
      // NULL from_status is treated distinct by Postgres uniqueness, so the
      // index is partial — one for the common (from, to) pair, one for the
      // initial-emission case.
      `CREATE UNIQUE INDEX IF NOT EXISTS uniq_wip_cascade_log_occurrence
         ON wip_cascade_log (org_id, job_card_id, from_status, to_status, attempt)
         WHERE from_status IS NOT NULL`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uniq_wip_cascade_log_occurrence_initial
         ON wip_cascade_log (org_id, job_card_id, to_status, attempt)
         WHERE from_status IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_wip_cascade_log_jc
         ON wip_cascade_log (org_id, job_card_id, applied_at DESC)`,
    ];
    await runSelfApply(db, "production-orders", stmts);
  });
}

// Local helper — push one JC row to the matching dept tab on the live
// spreadsheet via fire-and-forget. Joins production_orders + sales_orders
// for the customerRef / customer columns the sheet expects. Wrapped in
// try/catch so a Sheets-side failure NEVER voids the primary mutation.
export async function fireAndForgetSyncJc(
  c: Context<Env>,
  jc: JobCardRow,
  po: ProductionOrderRow,
): Promise<void> {
  // Same no-op as syncJobCardToSheet, before paying for the sales order read.
  if (!(c.env as { GOOGLE_SHEETS_SA_KEY?: string } | undefined)?.GOOGLE_SHEETS_SA_KEY) return;
  try {
    const so = po.salesOrderId
      ? await c.var.DB
          .prepare(
            "SELECT customerPOId, reference FROM sales_orders WHERE id = ?",
          )
          .bind(po.salesOrderId)
          .first<{ customerPOId: string | null; reference: string | null }>()
      : null;
    await syncJobCardToSheet(
      c.env as unknown as {
        GOOGLE_SHEETS_SA_KEY?: string;
        SHEETS_SPREADSHEET_ID?: string;
      },
      {
        id: jc.id,
        departmentCode: jc.departmentCode,
        status: jc.status,
        dueDate: jc.dueDate,
        completedDate: jc.completedDate,
        pic1Name: jc.pic1Name,
        pic2Name: jc.pic2Name,
        wipLabel: jc.wipLabel,
        category: jc.category,
        wipQty: jc.wipQty,
      },
      {
        poNo: po.poNo,
        customerName: po.customerName,
        productCode: po.productCode,
      },
      so
        ? { customerPOId: so.customerPOId, reference: so.reference }
        : null,
    );
  } catch (err) {
    console.error(
      "[sheets-sync] fireAndForgetSyncJc failed",
      err instanceof Error ? err.message : err,
    );
  }
}

export function scheduleFireAndForget(c: Context<Env>, p: Promise<unknown>): void {
  const ctx = (c as unknown as {
    executionCtx?: { waitUntil(p: Promise<unknown>): void };
  }).executionCtx;
  if (ctx?.waitUntil) {
    ctx.waitUntil(p);
  }
  // If executionCtx isn't available, the promise still runs — we just don't
  // hold the request open for it.
}

// ---------------------------------------------------------------------------
// Row types (mirror migrations/0001_init.sql exactly)
// ---------------------------------------------------------------------------
export type ProductionOrderRow = {
  id: string;
  poNo: string;
  salesOrderId: string | null;
  salesOrderNo: string | null;
  lineNo: number;
  customerPOId: string | null;
  customerReference: string | null;
  customerName: string | null;
  customerState: string | null;
  companySOId: string | null;
  // Migration 0064 added consignment_order_id + company_co_id. A PO
  // originates from EITHER a SO or a CO (mutex). Surface both so the
  // delivery / consignment-note pages can route completed POs to the
  // right downstream flow (SO -> Delivery Order, CO -> Consignment Note).
  consignmentOrderId: string | null;
  companyCOId: string | null;
  // 0236/0237 — built for stock, and the stock order it was born against.
  // Ownership has moved to a real customer exactly when salesOrderId no longer
  // equals stockOriginSoId; poReadyForDelivery keys on that comparison.
  isStock: boolean | null;
  stockOriginSoId: string | null;
  productId: string | null;
  productCode: string | null;
  productName: string | null;
  itemCategory: string | null;
  sizeCode: string | null;
  sizeLabel: string | null;
  fabricCode: string | null;
  quantity: number;
  gapInches: number | null;
  divanHeightInches: number | null;
  legHeightInches: number | null;
  specialOrder: string | null;
  notes: string | null;
  status: string;
  currentDepartment: string | null;
  progress: number;
  startDate: string | null;
  targetEndDate: string | null;
  completedDate: string | null;
  rackingNumber: string | null;
  stockedIn: number;
  createdAt: string | null;
  updatedAt: string | null;
  // Service-order Repair Scope snapshot (0160), stamped at PO creation by
  // the production builder. Runtime-added column → SELECT * rows carry the
  // folded-lowercase key (BUG-2026-06-11-007); read dual-key.
  repairScope?: string | null;
  repairscope?: string | null;
};

export type JobCardRow = {
  id: string;
  productionOrderId: string;
  departmentId: string | null;
  departmentCode: string | null;
  departmentName: string | null;
  sequence: number;
  status: string;
  dueDate: string | null;
  wipKey: string | null;
  wipCode: string | null;
  wipType: string | null;
  wipLabel: string | null;
  wipQty: number | null;
  // BOM-branch identifier (added 2026-04-27, migration 0058). See
  // src/lib/mock-data.ts JobCard.branchKey for full rationale. Within
  // one wipKey, JCs in different branchKeys are NOT each other's
  // upstream/downstream — used by lock + consume + WIP-display logic.
  branchKey: string | null;
  prerequisiteMet: number;
  pic1Id: string | null;
  pic1Name: string | null;
  pic2Id: string | null;
  pic2Name: string | null;
  completedDate: string | null;
  // The INSTANT the system OBSERVED this card complete (full ISO-8601), as
  // opposed to `completedDate`, which is the day it is filed under. NULL means
  // "not measured" — every row completed before 2026-08-14, and every card
  // whose date was typed, imported or backfilled rather than scanned. It is
  // never derived from `completedDate`; see src/api/lib/job-card-completed-at.ts.
  // Optional on the type because a `SELECT *` taken before the self-applying
  // ALTER lands has no such key at all.
  completedAt?: string | null;
  completed_at?: string | null;
  estMinutes: number;
  actualMinutes: number | null;
  category: string | null;
  productionTimeMinutes: number;
  overdue: string | null;
  rackingNumber: string | null;
  // Per-JC "sent to floor" timestamp. NULL = not yet distributed; ISO
  // string = the moment the operator ticked the sheet as printed/sent.
  // Toggled via PATCH /api/production-orders/:id with `{ jobCardId,
  // distributedAt }`. Migration: see ensurePendingMigrations above.
  distributedAt: string | null;
  // Who ticked Sent. postgres.js camelCases the key; snake kept as fallback.
  distributedBy?: string | null;
  distributed_by?: string | null;
};

export type PiecePicRow = {
  id: number;
  jobCardId: string;
  pieceNo: number;
  pic1Id: string | null;
  pic1Name: string | null;
  pic2Id: string | null;
  pic2Name: string | null;
  completedAt: string | null;
  lastScanAt: string | null;
  boundStickerKey: string | null;
  // Per-PIECE warehouse rack (mig 0192). New snake_case column; dual-keyed read
  // (rackingNumber from toCamel folding, racking_number raw) so it survives both.
  rackingNumber?: string | null;
  racking_number?: string | null;
};

// Shape mirrored to the frontend — matches the in-memory PiecePic type.
export type PiecePicOut = {
  pieceNo: number;
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  completedAt: string | null;
  lastScanAt: string | null;
  boundStickerKey: string | null;
};

export type ProductionOrderOut = ReturnType<typeof rowToPO>;

export function rowToPiecePic(r: PiecePicRow): PiecePicOut {
  return {
    pieceNo: r.pieceNo,
    pic1Id: r.pic1Id,
    pic1Name: r.pic1Name ?? "",
    pic2Id: r.pic2Id,
    pic2Name: r.pic2Name ?? "",
    completedAt: r.completedAt,
    lastScanAt: r.lastScanAt,
    boundStickerKey: r.boundStickerKey,
  };
}

// Compute the dueDate this JC *should* have under the currently loaded
// leadtime config, given the parent PO's anchor (targetEndDate) and
// itemCategory. Returns "" when the inputs aren't enough to compute
// (no anchor / no category / no dept) — FE treats "" as "no signal,
// don't flag". Mirrors the formula in _shared/production-builder.ts:
//   dueDate = packingAnchor - leadDaysFor(category, deptCode)
// where packingAnchor is the PO's targetEndDate.
export function computeExpectedDueDate(
  targetEndDate: string | null | undefined,
  itemCategory: string | null | undefined,
  deptCode: string | null | undefined,
  leadTimeMap: LeadTimeMap | null,
): string {
  if (!targetEndDate || !itemCategory || !deptCode || !leadTimeMap) return "";
  const days = leadDaysFor(leadTimeMap, itemCategory, deptCode);
  return addDays(targetEndDate, -days);
}

export function rowToJobCard(
  r: JobCardRow,
  pics: PiecePicRow[] = [],
  parentTargetEndDate: string | null = null,
  parentItemCategory: string | null = null,
  leadTimeMap: LeadTimeMap | null = null,
) {
  const myPics = pics
    .filter((p) => p.jobCardId === r.id)
    .sort((a, b) => a.pieceNo - b.pieceNo)
    .map(rowToPiecePic);
  return {
    id: r.id,
    departmentId: r.departmentId ?? "",
    departmentCode: r.departmentCode ?? "",
    departmentName: r.departmentName ?? "",
    sequence: r.sequence,
    status: r.status,
    dueDate: r.dueDate ?? "",
    // Derived per request from current leadtime config. Empty string when
    // we lack the anchor/category/dept to compute. See computeExpectedDueDate.
    expectedDueDate: computeExpectedDueDate(
      parentTargetEndDate,
      parentItemCategory,
      r.departmentCode,
      leadTimeMap,
    ),
    wipKey: r.wipKey ?? undefined,
    wipCode: r.wipCode ?? undefined,
    wipType: r.wipType ?? undefined,
    wipLabel: r.wipLabel ?? undefined,
    wipQty: r.wipQty ?? undefined,
    branchKey: r.branchKey ?? undefined,
    prerequisiteMet: Boolean(r.prerequisiteMet),
    pic1Id: r.pic1Id,
    pic1Name: r.pic1Name ?? "",
    pic2Id: r.pic2Id,
    pic2Name: r.pic2Name ?? "",
    completedDate: r.completedDate,
    estMinutes: r.estMinutes,
    actualMinutes: r.actualMinutes,
    category: r.category ?? "",
    productionTimeMinutes: r.productionTimeMinutes,
    overdue: r.overdue ?? "",
    rackingNumber: r.rackingNumber ?? undefined,
    distributedAt: r.distributedAt ?? null,
    distributedBy: r.distributedBy ?? r.distributed_by ?? null,
    piecePics: myPics.length > 0 ? myPics : undefined,
  };
}

// Slim output shape for ?fields=minimal — only the fields the Production
// page actually reads off the wire. Dropping the ~20 unused PO fields
// (progress, startDate, targetEndDate, notes, etc.) and the full piece_pics
// tree typically halves the payload on a ~530-PO / ~9k-JC response.
export type MinimalJobCardOut = {
  id: string;
  departmentCode: string;
  wipKey?: string;
  wipCode?: string;
  wipType?: string;
  wipLabel?: string;
  wipQty?: number;
  branchKey?: string;
  sequence: number;
  status: string;
  dueDate: string;
  // Derived per request from current production_lead_times_history (see
  // computeExpectedDueDate). "" when not computable. FE compares
  // dueDate vs expectedDueDate to surface "off-leadtime" cells in teal.
  expectedDueDate: string;
  completedDate: string | null;
  pic1Id: string | null;
  pic1Name: string;
  pic2Id: string | null;
  pic2Name: string;
  prerequisiteMet: boolean;
  productionTimeMinutes: number;
  estMinutes: number;
  rackingNumber?: string;
  category: string;
  // Per-piece progress, surfaced even on the minimal payload so the
  // Production page can render "1/2"-style partial completion in the
  // Completion column when a multi-piece JC is partially scanned. See
  // rowToMinimalPO for the count-by-jobCardId aggregation. piecesTotal
  // mirrors wipQty (defaulting to 1 for legacy single-piece JCs);
  // piecesDone counts piece_pics rows where pic1Id IS NOT NULL.
  piecesTotal: number;
  piecesDone: number;
  // ISO timestamp when this JC was marked distributed (sent to floor),
  // or null if it hasn't been sent yet. Drives the dept sheet's "Sent"
  // checkbox.
  distributedAt: string | null;
  // Display name of who ticked Sent; null for rows sent before it was recorded.
  distributedBy: string | null;
  // WIP code of the spare piece that finished this card; absent when a person
  // did. Stamped by attachCustomerSO at the route boundary.
  fromSpare?: string;
  /** Finished dead stock only: the day the order took it (completedDate stays empty). */
  fromSpareOn?: string;
  /** Who made that piece and when, if a production order made it. */
  fromSpareBy?: string;
  fromSpareAt?: string;
  // Predicted fabric usage in meters for this JC. Populated only for
  // FAB_CUT JCs; 0 / undefined for every other dept (they don't consume
  // fabric — they transform WIP). Computed from bom_templates.wipComponents
  // by walking FC nodes that this JC represents (specific match by
  // wipType, fallback to all-FC for merged bedframe / sofa cases),
  // applying per-piece scaling against PO dims, then multiplying by
  // node.quantity × po.quantity × (1 + waste%). The Fabric Cutting dept
  // page's "Fabric Usage" column reads this directly.
  fabricUsageMeters?: number;
  // Per-piece PIC slots — populated ONLY when the caller passes piece_pics
  // (the worker scan-lookup, so the phone can pre-check "already done /
  // limit reached" on a per-piece sticker BEFORE the worker taps Complete).
  // Omitted (undefined) on the Production page's minimal payload. BUG-2026-06-08.
  piecePics?: PiecePicOut[];
};
export type MinimalPOOut = {
  id: string;
  poNo: string;
  salesOrderId: string;
  salesOrderNo: string;
  companySOId: string;
  consignmentOrderId: string;
  companyCOId: string;
  // 0236/0237 — MUST be on the minimal payload. The Delivery page's
  // ready-planning fetch asks for `minimal`, and poReadyForDelivery gates an
  // unallocated stock order out of Pending Delivery by comparing salesOrderId
  // against stockOriginSoId. Omit them here and both read `undefined`, the gate
  // silently never fires, and stock walks onto a customer's delivery note —
  // the exact bug it exists to stop. Same shape as the 2026-04-28 CO fix below.
  isStock: boolean;
  stockOriginSoId: string;
  customerPOId: string;
  customerReference: string;
  // Customer's own SO number (sales_orders.customerSOId), or the customer's
  // CO number (consignment_orders.customerCOId) for CO-origin POs. NOT a
  // production_orders column — batch-joined onto the payload by
  // attachCustomerSO() at the route boundary. "" until then.
  customerSO: string;
  customerName: string;
  customerState: string;
  // Planning aid (2026-05-28) — batch-joined by attachCustomerSO from
  // sales_orders. Customer's requested delivery date + Hookka's internal
  // target. "" for CO-origin POs. Read by the dept sheet's Customer DD /
  // Our Expected DD columns.
  customerDeliveryDate: string;
  hookkaExpectedDD: string;
  // ON HOLD reason (0185) — sourced from the parent SO / CO, NOT a
  // production_orders column. Like customerSO above, it is emitted here as a
  // declared "" default so the key is ALWAYS present on the returned object
  // (and therefore in any list snapshot blob); attachCustomerSO() then
  // overwrites it with the real value at the route boundary. WITHOUT this
  // anchor the field only existed as a transient mutation that the
  // production_orders_list_snapshot cache dropped, so the grid never saw it
  // (BUG-2026-06-24-001). The grid reads these only on ON_HOLD rows.
  holdReason: string;
  heldBy: string;
  heldAt: string;
  productId: string;
  productCode: string;
  productName: string;
  itemCategory: string;
  sizeCode: string;
  sizeLabel: string;
  fabricCode: string;
  quantity: number;
  gapInches: number | null;
  divanHeightInches: number | null;
  legHeightInches: number | null;
  specialOrder: string;
  // Service-order Repair Scope snapshot (0160) — JSON string or null.
  // The delivery pipeline keys its no-UPHOLSTERY readiness fallback on it.
  repairScope: string | null;
  status: string;
  currentDepartment: string;
  // Piece-level completion % (computed by recomputePoStatusAndProgress).
  // Dashboard "progress" pills + reports read this — keep on the minimal
  // payload so consumers don't have to fetch the full PO row.
  progress: number;
  // ISO date stamped by the auto-cascade when status flips to COMPLETED.
  // Dashboard "Completed Today" tile depends on this.
  completedDate: string | null;
  lineNo: number;
  targetEndDate: string;
  // Has this PO already been stocked into the warehouse? `production_orders`
  // stores it as INTEGER 0/1 (NOT one of the ten real BOOLEAN columns — see
  // tests/db-boolean-columns.json), so it is emitted as a JS boolean exactly
  // the way the full `rowToPO` does.
  //
  // BUG-2026-08-13-050: this key was on the payload until b7d00c78
  // (2026-05-23) moved src/pages/warehouse.tsx from the bare
  // `/api/production-orders` (full rowToPO shape) to
  // `?fields=minimal&include=`. That commit audited each consumer for
  // `.jobCards` only, so the page's `po.status === "COMPLETED" &&
  // !po.stockedIn` filter (warehouse.tsx:609-611) silently began reading
  // `undefined` — every already-stocked PO stayed selectable in the Stock-In
  // dropdown, and picking one wrote a SECOND rack_items row plus a SECOND
  // STOCK_IN stock_movements row for stock that only moved once. Restoring
  // the key restores the pre-2026-05-23 behaviour exactly; it is NOT a new
  // filter. (Unlike `actualMinutes` — BUG-2026-08-13-005 — this is a real
  // flag with distinct writers, not a copy of another column: the warehouse
  // PUT sets it from the operator's stock-in, and cascadeUpholsteryToSO /
  // ...ToCO set and CLEAR it as the upholstery set completes and reverts.)
  stockedIn: boolean;
  jobCards: MinimalJobCardOut[];
};

export function rowToMinimalJobCard(
  r: JobCardRow,
  piecesDoneByJc: Map<string, number> = new Map(),
  parentTargetEndDate: string | null = null,
  parentItemCategory: string | null = null,
  leadTimeMap: LeadTimeMap | null = null,
  parentPoForFabric: {
    quantity: number;
    itemCategory: string | null;
    gapInches: number | null;
    divanHeightInches: number | null;
    legHeightInches: number | null;
    sizeCode: string | null;
    sizeLabel: string | null;
  } | null = null,
  bomWipComponentsRaw: unknown = null,
  bomByProductCode: Map<string, unknown> | null = null,
  siblings: SiblingPo[] | null = null,
  // When a dept tab is active, the frontend only renders the OTHER-dept
  // JCs as date-pill cells (renderDeptSchedCell — production/index.tsx
  // L2221). Those cells and the padlock only read id, departmentCode, dueDate,
  // completedDate, status, sequence, wipKey, wipType, branchKey.
  // Sending the full ~25-field JC for every PACKING / WOOD_CUT / FOAM
  // row on a 700-PO sheet was ~7 MB of wire payload that the FE never
  // looked at. activeDeptCode='UPHOLSTERY' (etc.) opts into a slim
  // shape: full for the active dept, slim for the rest. activeDeptCode=null (overview
  // mode) keeps the full shape for every dept — the matrix needs them.
  activeDeptCode: string | null = null,
): MinimalJobCardOut {
  // wipQty defaults to 1 for legacy single-piece JCs; piecesTotal must
  // therefore floor at 1 so the FE never divides by 0 / renders "0/0".
  const piecesTotal = Math.max(1, r.wipQty ?? 1);
  const piecesDone = piecesDoneByJc.get(r.id) ?? 0;
  // Compute fabric usage only for FAB_CUT JCs. For mainstream bedframe /
  // accessory cases the anchor PO's BOM fully describes the cut. For sofa
  // cross-PO groups (merged FAB_CUT JC sits on ONE anchor PO but cuts for
  // every sibling sharing the same SO+fabric), pass siblings + bomMap so
  // computeFcFabricUsageMeters sums every piece in the group.
  const hasSiblingPath =
    !!parentPoForFabric &&
    parentPoForFabric.itemCategory === "SOFA" &&
    !!siblings &&
    siblings.length > 0 &&
    !!bomByProductCode;
  // Slim path: another department's JC on a dept-filtered request only
  // renders as a date pill in the row's `sched_<DEPT>.sortKey` column.
  // Drop fields the renderer never reads (wipCode, wipLabel,
  // wipQty, pic1Id/pic1Name/pic2Id/pic2Name, productionTimeMinutes,
  // estMinutes, category, rackingNumber, piecesTotal/piecesDone,
  // distributedAt, fabricUsageMeters). Saves ~70% per JC on the wire,
  // which is dominant on wide-range fetches (~10k other-dept JCs).
  if (activeDeptCode !== null && r.departmentCode !== activeDeptCode) {
    // Slim shape — JSON.stringify drops `undefined` so the wire payload
    // omits ~12 fields the FE's renderDeptSchedCell never reads. Each
    // dropped field saves ~15-25 bytes after key+separator; on a 9k-JC
    // wide-range response that's another ~2-3 MB on top of the field
    // count itself. The FE side reads these via `?? 0` / `|| ""` /
    // `?? null` defaults (production/index.tsx L2112-2145), so undefined
    // is safe — confirmed by reading every consumer of jc.pic1Name,
    // .pic2Name, .productionTimeMinutes, .estMinutes, .category,
    // .piecesTotal, .piecesDone, .distributedAt before this edit.
    // TS-side: MinimalJobCardOut declares those fields non-optional, so
    // we still satisfy the type with `0 / "" / null` for keys that the
    // FE WOULD read but we want to keep as the JSON wire-default. The
    // ones we want fully dropped use undefined casts.
    return {
      id: r.id,
      departmentCode: r.departmentCode ?? "",
      sequence: r.sequence,
      status: r.status,
      dueDate: r.dueDate ?? "",
      wipKey: r.wipKey ?? undefined,
      // The padlock reads it: a divan's frame does not hold its Upholstery.
      wipType: r.wipType ?? undefined,
      branchKey: r.branchKey ?? undefined,
      completedDate: r.completedDate,
      // Wire-drop these (FE tolerates undefined). Cast through unknown so
      // the slim record still satisfies the full MinimalJobCardOut type
      // without polluting the wire JSON with empty placeholders.
      expectedDueDate: undefined as unknown as string,
      prerequisiteMet: undefined as unknown as boolean,
      pic1Id: undefined as unknown as null,
      pic1Name: undefined as unknown as string,
      pic2Id: undefined as unknown as null,
      pic2Name: undefined as unknown as string,
      productionTimeMinutes: undefined as unknown as number,
      estMinutes: undefined as unknown as number,
      category: undefined as unknown as string,
      piecesTotal: undefined as unknown as number,
      piecesDone: undefined as unknown as number,
      distributedAt: undefined as unknown as null,
      distributedBy: undefined as unknown as null,
    };
  }
  const fabricUsageMeters =
    r.departmentCode === "FAB_CUT" &&
    parentPoForFabric &&
    (bomWipComponentsRaw || hasSiblingPath)
      ? computeFcFabricUsageMeters(
          parentPoForFabric,
          { departmentCode: r.departmentCode, wipType: r.wipType ?? null },
          bomWipComponentsRaw,
          bomByProductCode ?? undefined,
          siblings ?? undefined,
        )
      : undefined;
  return {
    id: r.id,
    departmentCode: r.departmentCode ?? "",
    sequence: r.sequence,
    status: r.status,
    dueDate: r.dueDate ?? "",
    // Derived per request — see computeExpectedDueDate.
    expectedDueDate: computeExpectedDueDate(
      parentTargetEndDate,
      parentItemCategory,
      r.departmentCode,
      leadTimeMap,
    ),
    wipKey: r.wipKey ?? undefined,
    wipCode: r.wipCode ?? undefined,
    wipType: r.wipType ?? undefined,
    wipLabel: r.wipLabel ?? undefined,
    wipQty: r.wipQty ?? undefined,
    branchKey: r.branchKey ?? undefined,
    prerequisiteMet: Boolean(r.prerequisiteMet),
    pic1Id: r.pic1Id,
    pic1Name: r.pic1Name ?? "",
    pic2Id: r.pic2Id,
    pic2Name: r.pic2Name ?? "",
    completedDate: r.completedDate,
    productionTimeMinutes: r.productionTimeMinutes,
    estMinutes: r.estMinutes,
    category: r.category ?? "",
    rackingNumber: r.rackingNumber ?? undefined,
    piecesTotal,
    piecesDone,
    distributedAt: r.distributedAt ?? null,
    distributedBy: r.distributedBy ?? r.distributed_by ?? null,
    fabricUsageMeters,
  };
}

// Exported so the worker portal's scan-lookup (worker.ts) can reuse the exact
// same PO+jobCards shape the Production page consumes — the /worker/scan page's
// Order/JobCard types are a view of this output. Reusing it (rather than
// re-assembling) keeps the scan card from silently missing a field.
// Group job-card rows by their productionOrderId ONCE, so a caller mapping N
// POs over M job cards costs O(N+M) instead of O(N×M).
//
// Why this exists (perf 2026-08-13): rowToMinimalPO's per-PO
// `jobCards.filter(j => j.productionOrderId === row.id)` is a full scan of the
// job-card array for EVERY PO. On the /planning payload that is 957 POs ×
// 36,796 job cards ≈ 35M comparisons — measured at 6,473 ms of the 9,587 ms
// cold call on prod data. Pre-grouping the same rows costs 13 ms and yields
// byte-identical output: insertion order within a group matches the source
// array order, and the caller applies the same `sequence` sort afterwards
// (Array#sort is stable), so the emitted job-card order is unchanged.
//
// The map is OPTIONAL on rowToMinimalPO — callers that don't pass one keep the
// legacy filter path exactly, so single-PO callers (worker scan lookup) are
// untouched.
export function groupJobCardsByPoId(
  rows: JobCardRow[],
): Map<string, JobCardRow[]> {
  const byPo = new Map<string, JobCardRow[]>();
  for (const j of rows) {
    const key = j.productionOrderId;
    const bucket = byPo.get(key);
    if (bucket) bucket.push(j);
    else byPo.set(key, [j]);
  }
  return byPo;
}

export function rowToMinimalPO(
  row: ProductionOrderRow,
  jobCards: JobCardRow[] = [],
  piecesDoneByJc: Map<string, number> = new Map(),
  leadTimeMap: LeadTimeMap | null = null,
  bomByProductCode: Map<string, unknown> | null = null,
  siblingsByGroupKey: Map<string, SiblingPo[]> | null = null,
  baseModelByProductCode: Map<string, string> | null = null,
  // Dept tab routes the active dept code in via the ?dept=X query param.
  // Passed through to rowToMinimalJobCard so non-active-dept JCs render
  // as slim shape (renderDeptSchedCell only reads ~9 fields out of ~25).
  activeDeptCode: string | null = null,
  // Opt-in per-piece slots, keyed by jobCardId. Only the worker scan-lookup
  // passes this (so the phone can pre-check "already done" on a per-piece
  // sticker); every other caller omits it and the payload is unchanged.
  picsByJcId: Map<string, PiecePicRow[]> | null = null,
  // Pre-grouped job cards (see groupJobCardsByPoId). When supplied, this PO's
  // cards are read straight out of the map instead of re-scanning the whole
  // `jobCards` array. Output is identical either way; omitting it keeps the
  // legacy O(N×M) filter for callers that pass a small/single-PO array.
  jcByPoId: Map<string, JobCardRow[]> | null = null,
): MinimalPOOut {
  const parentTargetEndDate = row.targetEndDate ?? null;
  const parentItemCategory = row.itemCategory ?? null;
  // Lookup BOM template once per PO (productCode → wipComponents). Passed
  // to each JC's converter so per-FAB_CUT-JC fabric usage can be computed
  // without a per-JC DB roundtrip.
  const bomWipComponents =
    bomByProductCode && row.productCode
      ? (bomByProductCode.get(row.productCode) ?? null)
      : null;
  const parentPoForFabric = {
    quantity: row.quantity,
    itemCategory: row.itemCategory,
    gapInches: row.gapInches,
    divanHeightInches: row.divanHeightInches,
    legHeightInches: row.legHeightInches,
    sizeCode: row.sizeCode,
    sizeLabel: row.sizeLabel,
  };
  // For sofa cross-PO merged FAB_CUT JCs, look up the sibling group so
  // fabricUsageMeters sums every piece (the anchor PO's BOM only tells us
  // the anchor's cut; siblings share the same merged JC). Bedframe /
  // accessory / non-merged sofa → groupKey is null or sibling list is
  // single-element, falls back to anchor-only math.
  // Group key includes baseModel — must NOT collapse two different sofa
  // models into one group just because they share a fabricCode in the
  // same SO (e.g. SO-2605-106 has both 5530 and 5535 series cut from
  // M2402-4; they should NOT sum each other).
  const baseModel =
    baseModelByProductCode && row.productCode
      ? (baseModelByProductCode.get(row.productCode) ?? null)
      : null;
  const groupKey = sofaSiblingGroupKey(
    {
      itemCategory: row.itemCategory,
      companySOId: row.companySOId,
      companyCOId: row.companyCOId,
      fabricCode: row.fabricCode,
      productCode: row.productCode,
    },
    baseModel,
  );
  const siblings =
    groupKey && siblingsByGroupKey ? (siblingsByGroupKey.get(groupKey) ?? null) : null;
  const myJCs = (
    jcByPoId
      ? // slice() before sorting: the map's buckets alias the caller's rows
        // array, and sorting in place would reorder it under other callers.
        (jcByPoId.get(row.id) ?? []).slice()
      : jobCards.filter((j) => j.productionOrderId === row.id)
  )
    .sort((a, b) => a.sequence - b.sequence)
    .map((j) => {
      const jc = rowToMinimalJobCard(
        j,
        piecesDoneByJc,
        parentTargetEndDate,
        parentItemCategory,
        leadTimeMap,
        parentPoForFabric,
        bomWipComponents,
        bomByProductCode,
        siblings,
        activeDeptCode,
      );
      // Attach per-piece slots only when the caller supplied them (worker
      // scan-lookup). BUG-2026-06-08: without this the phone's per-piece
      // "already done" pre-check is blind and the worker can re-tap Complete.
      const pics = picsByJcId?.get(j.id);
      if (pics && pics.length > 0) jc.piecePics = pics.map(rowToPiecePic);
      return jc;
    });
  return {
    id: row.id,
    poNo: row.poNo,
    salesOrderId: row.salesOrderId ?? "",
    salesOrderNo: row.salesOrderNo ?? "",
    companySOId: row.companySOId ?? "",
    consignmentOrderId: row.consignmentOrderId ?? "",
    companyCOId: row.companyCOId ?? "",
    isStock: row.isStock === true,
    stockOriginSoId: row.stockOriginSoId ?? "",
    customerPOId: row.customerPOId ?? "",
    customerReference: row.customerReference ?? "",
    customerSO: "",
    // Filled by attachCustomerSO at the route boundary (batch-join).
    customerDeliveryDate: "",
    hookkaExpectedDD: "",
    // ON HOLD reason (0185) — declared "" default so the key is always present
    // (survives the list snapshot); attachCustomerSO overwrites with the real
    // SO/CO value. See the MinimalPOOut comment (BUG-2026-06-24-001).
    holdReason: "",
    heldBy: "",
    heldAt: "",
    customerName: row.customerName ?? "",
    customerState: row.customerState ?? "",
    productId: row.productId ?? "",
    productCode: row.productCode ?? "",
    productName: row.productName ?? "",
    itemCategory: row.itemCategory ?? "BEDFRAME",
    sizeCode: row.sizeCode ?? "",
    sizeLabel: row.sizeLabel ?? "",
    fabricCode: row.fabricCode ?? "",
    quantity: row.quantity,
    gapInches: row.gapInches,
    divanHeightInches: row.divanHeightInches,
    legHeightInches: row.legHeightInches,
    specialOrder: row.specialOrder ?? "",
    // Repair Scope (0160) — dual-key: runtime-added column comes back under
    // the folded-lowercase key on SELECT * rows.
    repairScope: row.repairScope ?? row.repairscope ?? null,
    status: row.status,
    currentDepartment: row.currentDepartment ?? "",
    progress: row.progress ?? 0,
    completedDate: row.completedDate ?? null,
    lineNo: row.lineNo,
    targetEndDate: row.targetEndDate ?? "",
    // Same expression as rowToPO:978 — the column is INTEGER 0/1, so the
    // Boolean() cast is what makes the two shapes agree. See the MinimalPOOut
    // comment (BUG-2026-08-13-050) for why the key has to be here.
    stockedIn: Boolean(row.stockedIn),
    jobCards: myJCs,
  };
}

export function rowToPO(
  row: ProductionOrderRow,
  jobCards: JobCardRow[] = [],
  pics: PiecePicRow[] = [],
  leadTimeMap: LeadTimeMap | null = null,
) {
  // Tier B B1 fix 2026-05-21 (Agent C #1, the 5-17s Production page
  // slowness) — when this function is called from a batched
  // caller (.map over many POs with the SAME full arrays), the inner
  // .filter is O(N×M). For 530 PO × 2200 JC that's ~1.16M comparisons
  // per page load. Batched callers should use rowsToPOsBatch() below
  // which pre-groups once at O(N+M). This direct function is
  // preserved verbatim (same .filter, same output shape) for the few
  // single-PO callers (line 1586, GET /api/production-orders/:id)
  // and any future caller that genuinely has one PO at a time.
  const parentTargetEndDate = row.targetEndDate ?? null;
  const parentItemCategory = row.itemCategory ?? null;
  const myJCs = jobCards
    .filter((j) => j.productionOrderId === row.id)
    .sort((a, b) => a.sequence - b.sequence)
    .map((j) =>
      rowToJobCard(j, pics, parentTargetEndDate, parentItemCategory, leadTimeMap),
    );
  return {
    id: row.id,
    poNo: row.poNo,
    salesOrderId: row.salesOrderId ?? "",
    salesOrderNo: row.salesOrderNo ?? "",
    lineNo: row.lineNo,
    customerPOId: row.customerPOId ?? "",
    customerReference: row.customerReference ?? "",
    customerSO: "",
    // ON HOLD reason (0185) — declared "" default (parity with customerSO);
    // attachCustomerSO overwrites with the parent SO/CO value at the route
    // boundary so the key always rides to the FE (BUG-2026-06-24-001).
    holdReason: "",
    heldBy: "",
    heldAt: "",
    customerName: row.customerName ?? "",
    customerState: row.customerState ?? "",
    companySOId: row.companySOId ?? "",
    // Migration 0064: a PO can come from a Consignment Order instead of
    // an SO (mutex). Surface both source FKs so the delivery / consignment
    // pages can route the PO to the correct downstream flow. Bug fix
    // 2026-04-28: previously only rowToMinimalPO carried these fields;
    // rowToPO (used by /api/production-orders' default GET path) silently
    // dropped them, leaving CO POs misclassified as SO-source on the FE.
    consignmentOrderId: row.consignmentOrderId ?? "",
    companyCOId: row.companyCOId ?? "",
    // Both mappers carry these, for the same reason the CO pair above does.
    isStock: row.isStock === true,
    stockOriginSoId: row.stockOriginSoId ?? "",
    productId: row.productId ?? "",
    productCode: row.productCode ?? "",
    productName: row.productName ?? "",
    itemCategory: row.itemCategory ?? "BEDFRAME",
    sizeCode: row.sizeCode ?? "",
    sizeLabel: row.sizeLabel ?? "",
    fabricCode: row.fabricCode ?? "",
    quantity: row.quantity,
    gapInches: row.gapInches,
    divanHeightInches: row.divanHeightInches,
    legHeightInches: row.legHeightInches,
    specialOrder: row.specialOrder ?? "",
    // Repair Scope (0160) — dual-key: runtime-added column comes back under
    // the folded-lowercase key on SELECT * rows.
    repairScope: row.repairScope ?? row.repairscope ?? null,
    notes: row.notes ?? "",
    status: row.status,
    currentDepartment: row.currentDepartment ?? "",
    progress: row.progress,
    jobCards: myJCs,
    startDate: row.startDate ?? "",
    targetEndDate: row.targetEndDate ?? "",
    completedDate: row.completedDate,
    rackingNumber: row.rackingNumber ?? "",
    stockedIn: Boolean(row.stockedIn),
    createdAt: row.createdAt ?? "",
    updatedAt: row.updatedAt ?? "",
  };
}

// ---------------------------------------------------------------------------
// Batched PO → JSON converter (Tier B B1, Agent C #1, 2026-05-21).
//
// Same output as `rows.map(r => rowToPO(r, allJcs, allPics, leadTimeMap))`
// but O(N + M) instead of O(N × M). Builds two indexes once:
//   • jcsByPoId : Map<poId, JobCardRow[]>
//   • picsByJcId: Map<jcId, PiecePicRow[]>
// Then each PO row does an O(1) lookup. Output shape is identical
// (verified field-by-field against rowToPO + rowToJobCard) so every
// frontend (Production matrix, dept tabs, dashboard cross-dept dates,
// Workers page completion dates) sees exactly the same data — only
// the server-side compute path changes.
//
// Measured win at current data (530 PO × 2200 JC): 1.16M comparisons
// → 2,730 ops. ~400× cheaper per request.
//
// Sorting honoured: JCs by sequence, pics by pieceNo — same as rowToPO/
// rowToJobCard. Sorting happens once per bucket here vs per-PO before.
// ---------------------------------------------------------------------------
export function rowsToPOsBatch(
  rows: ProductionOrderRow[],
  allJcs: JobCardRow[],
  allPics: PiecePicRow[],
  leadTimeMap: LeadTimeMap | null = null,
): ReturnType<typeof rowToPO>[] {
  // Group JCs by productionOrderId, sorted by sequence within each bucket.
  const jcsByPoId = new Map<string, JobCardRow[]>();
  for (const j of allJcs) {
    const arr = jcsByPoId.get(j.productionOrderId);
    if (arr) arr.push(j);
    else jcsByPoId.set(j.productionOrderId, [j]);
  }
  for (const arr of jcsByPoId.values()) {
    arr.sort((a, b) => a.sequence - b.sequence);
  }

  // Group pics by jobCardId, sorted by pieceNo within each bucket.
  const picsByJcId = new Map<string, PiecePicRow[]>();
  for (const p of allPics) {
    const arr = picsByJcId.get(p.jobCardId);
    if (arr) arr.push(p);
    else picsByJcId.set(p.jobCardId, [p]);
  }
  for (const arr of picsByJcId.values()) {
    arr.sort((a, b) => a.pieceNo - b.pieceNo);
  }

  return rows.map((row) => {
    const parentTargetEndDate = row.targetEndDate ?? null;
    const parentItemCategory = row.itemCategory ?? null;
    const myJCs = (jcsByPoId.get(row.id) ?? []).map((j) => {
      const myPics = (picsByJcId.get(j.id) ?? []).map(rowToPiecePic);
      return {
        id: j.id,
        departmentId: j.departmentId ?? "",
        departmentCode: j.departmentCode ?? "",
        departmentName: j.departmentName ?? "",
        sequence: j.sequence,
        status: j.status,
        dueDate: j.dueDate ?? "",
        expectedDueDate: computeExpectedDueDate(
          parentTargetEndDate,
          parentItemCategory,
          j.departmentCode,
          leadTimeMap,
        ),
        wipKey: j.wipKey ?? undefined,
        wipCode: j.wipCode ?? undefined,
        wipType: j.wipType ?? undefined,
        wipLabel: j.wipLabel ?? undefined,
        wipQty: j.wipQty ?? undefined,
        branchKey: j.branchKey ?? undefined,
        prerequisiteMet: Boolean(j.prerequisiteMet),
        pic1Id: j.pic1Id,
        pic1Name: j.pic1Name ?? "",
        pic2Id: j.pic2Id,
        pic2Name: j.pic2Name ?? "",
        completedDate: j.completedDate,
        estMinutes: j.estMinutes,
        actualMinutes: j.actualMinutes,
        category: j.category ?? "",
        productionTimeMinutes: j.productionTimeMinutes,
        overdue: j.overdue ?? "",
        rackingNumber: j.rackingNumber ?? undefined,
        distributedAt: j.distributedAt ?? null,
        distributedBy: j.distributedBy ?? j.distributed_by ?? null,
        piecePics: myPics.length > 0 ? myPics : undefined,
      };
    });
    return {
      id: row.id,
      poNo: row.poNo,
      salesOrderId: row.salesOrderId ?? "",
      salesOrderNo: row.salesOrderNo ?? "",
      lineNo: row.lineNo,
      customerPOId: row.customerPOId ?? "",
      customerReference: row.customerReference ?? "",
      customerSO: "",
      // ON HOLD reason (0185) — declared "" default (parity with rowToPO /
      // customerSO); attachCustomerSO overwrites it (BUG-2026-06-24-001).
      holdReason: "",
      heldBy: "",
      heldAt: "",
      customerName: row.customerName ?? "",
      customerState: row.customerState ?? "",
      companySOId: row.companySOId ?? "",
      consignmentOrderId: row.consignmentOrderId ?? "",
      companyCOId: row.companyCOId ?? "",
      isStock: row.isStock === true,
      stockOriginSoId: row.stockOriginSoId ?? "",
      productId: row.productId ?? "",
      productCode: row.productCode ?? "",
      productName: row.productName ?? "",
      itemCategory: row.itemCategory ?? "BEDFRAME",
      sizeCode: row.sizeCode ?? "",
      sizeLabel: row.sizeLabel ?? "",
      fabricCode: row.fabricCode ?? "",
      quantity: row.quantity,
      gapInches: row.gapInches,
      divanHeightInches: row.divanHeightInches,
      legHeightInches: row.legHeightInches,
      specialOrder: row.specialOrder ?? "",
      // Repair Scope (0160) — dual-key (see rowToPO; identical shape).
      repairScope: row.repairScope ?? row.repairscope ?? null,
      notes: row.notes ?? "",
      status: row.status,
      currentDepartment: row.currentDepartment ?? "",
      progress: row.progress,
      jobCards: myJCs,
      startDate: row.startDate ?? "",
      targetEndDate: row.targetEndDate ?? "",
      completedDate: row.completedDate,
      rackingNumber: row.rackingNumber ?? "",
      stockedIn: Boolean(row.stockedIn),
      createdAt: row.createdAt ?? "",
      updatedAt: row.updatedAt ?? "",
    };
  });
}

// ---------------------------------------------------------------------------
// ID generators
// ---------------------------------------------------------------------------
export function genPoId(): string {
  return `pord-${crypto.randomUUID().slice(0, 8)}`;
}
export function genJcId(): string {
  return `jc-${crypto.randomUUID().slice(0, 8)}`;
}
export function genSoId(): string {
  return `so-${crypto.randomUUID().slice(0, 8)}`;
}
export function genItemId(): string {
  return `soi-${crypto.randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// D1 caps prepared-statement bind parameters at 100 per call. The Production
// page's status-filter result regularly exceeds that (~530 POs in active
// status), so any `WHERE productionOrderId IN (?,?,...)` query against
// job_cards / piece_pics has to chunk its bind list. This helper runs the
// chunks in parallel and concatenates results, preserving order within each
// chunk (overall order is undefined — callers must sort if they need it).
export async function fetchInChunks<R>(
  db: D1Database,
  buildSql: (placeholders: string) => string,
  ids: string[],
  extraBindsBefore: unknown[] = [],
  extraBindsAfter: unknown[] = [],
  chunkSize = 100,
): Promise<R[]> {
  if (ids.length === 0) return [];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    chunks.push(ids.slice(i, i + chunkSize));
  }
  const results = await Promise.all(
    chunks.map((chunk) => {
      const placeholders = chunk.map(() => "?").join(",");
      const sql = buildSql(placeholders);
      return db
        .prepare(sql)
        .bind(...extraBindsBefore, ...chunk, ...extraBindsAfter)
        .all<R>();
    }),
  );
  const out: R[] = [];
  for (const r of results) {
    if (r.results) out.push(...r.results);
  }
  return out;
}

// Returns Map<jobCardId, count> where count = number of piece_pics rows on
// that JC with pic1Id IS NOT NULL (i.e. a worker has scanned the QR sticker
// and "done" PIC1). Used by the minimal /api/production-orders payload to
// drive the Completion column's "1/2"-style partial-progress display
// without shipping the full piece_pics tree. Scoped by orgId + jobCardId IN
// (...) so cost is bound by the active JC set, not the full piece_pics
// table. Chunked at 100 to respect D1's bind-slot cap (the JC list is
// pre-bounded to one of: dept-narrow, status-narrow, or full-org JCs;
// status-narrow on the busiest filter is ~9k JCs → 90 chunks).
export async function fetchPiecesDoneByJc(
  db: D1Database,
  orgId: string,
  jcIds: string[] | null, // null = keep every count (the streamed list)
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (jcIds?.length === 0) return out;
  // Phase B+ (2026-05-08): the chunked IN(...) variant fanned 12 k JC IDs
  // into 122 parallel `IN (?,?,?,...)` queries via Hyperdrive — Hyperdrive's
  // pool serialises beyond a small concurrency, so the 100/chunk batches
  // cumulatively cost ~3 s on prod (the 90% slice of /api/production-orders
  // server time per the inline ?debug=timing probe). One unfiltered
  // `GROUP BY jobCardId` returns the same map in <100 ms — the wider scope
  // is harmless because the caller already loads every JC the user is
  // entitled to in the same request, and Postgres collapses the count
  // server-side. We still scope by orgId so cross-tenant counts can't leak.
  // Result rows that aren't in jcIds get dropped during the Map fill below.
  const wanted = jcIds && new Set(jcIds);
  const stmt = db
    .prepare(
      `SELECT jobCardId, COUNT(*) AS "piecesDone"
         FROM piece_pics
        WHERE orgId = ?
          AND pic1Id IS NOT NULL
        GROUP BY jobCardId`,
    )
    .bind(orgId);
  const res = await stmt.all<{ jobCardId: string; piecesDone: number }>();
  for (const r of res.results ?? []) {
    if (wanted && !wanted.has(r.jobCardId)) continue;
    out.set(r.jobCardId, Number(r.piecesDone) || 0);
  }
  return out;
}

export async function fetchAllPOs(
  db: D1Database,
  orgId: string,
): Promise<ProductionOrderOut[]> {
  const [pos, jcs, pics] = await Promise.all([
    db
      .prepare(
        "SELECT * FROM production_orders WHERE orgId = ? ORDER BY created_at DESC, id DESC",
      )
      .bind(orgId)
      .all<ProductionOrderRow>(),
    db
      .prepare("SELECT * FROM job_cards WHERE orgId = ?")
      .bind(orgId)
      .all<JobCardRow>(),
    db
      .prepare("SELECT * FROM piece_pics WHERE orgId = ?")
      .bind(orgId)
      .all<PiecePicRow>(),
  ]);
  // Tier B B1 (2026-05-21) — batched O(N+M) conversion. Same output as
  // .map(rowToPO) but ~400× cheaper at current data scale.
  return rowsToPOsBatch(pos.results ?? [], jcs.results ?? [], pics.results ?? []);
}

// Variant of fetchAllPOs that supports server-side status filtering and
// optional omission of inlined jobCards. Used by the list endpoint so the
// Production page can avoid shipping every PO + every JC on mount.
//
// - statuses: if provided (non-empty), applies `WHERE status IN (...)` at the
//   SQL layer.
// - includeJobCards: when false, skip the job_cards + piece_pics fetches and
//   return POs with `jobCards: []`. Defaults to true for backward compat.
// The customer's own SO number lives on sales_orders.customerSOId (and the
// customer's CO number on consignment_orders.customerCOId for CO-origin
// POs) — NOT on production_orders. The legacy customerSO / customerCO
// columns are dead (always empty); the live data is in the *Id columns,
// matching the Sales/Consignment grids' own column keys. The Production
// dept sheet's
// "Customer SO" column needs it, so we batch-join it onto the PO payload
// at the route boundary. Doing it here (one spot) keeps the many
// rowToPO / rowToMinimalPO call sites untouched. CO POs fall back to the
// consignment customer-CO number per Wei Siang's spec.
export async function attachCustomerSO(
  db: D1Database,
  pos: Array<{
    salesOrderId: string;
    consignmentOrderId: string;
    customerSO: string;
    // 2026-06-03: the PO row carries snapshot copies of customerPOId /
    // customerReference, but those snapshots are sparsely populated on the
    // production_orders table — the live values live on the joined
    // sales_orders row (customerPOId / customerPO + reference). Same batch
    // join already loads the SO, so we enrich both here too (preferring the
    // populated SO values, PO snapshot as fallback). Mirrors the Delivery
    // page fix (commit 2c548b60): *Id column first, plain column next.
    customerPOId?: string;
    customerReference?: string;
    // 2026-05-28: planning aid — surface the customer's requested delivery
    // date + Hookka's internal expected DD on the production sheet so the
    // operator can plan against the real promise without flipping to the SO.
    // Same batch-join as customerSO (zero extra round-trip, just 2 more cols).
    // CO-origin POs leave these "" (consignment has no customer DD concept).
    customerDeliveryDate?: string;
    hookkaExpectedDD?: string;
    // ON HOLD reason (0185) — sourced from the parent SO / CO via the same
    // batch join. Surfaces on the production grid's ON HOLD chip + a faint
    // reason line. Sourcing from the order (not a production_orders column)
    // means editing a hold reason never requires re-cascading to the POs.
    holdReason?: string;
    heldBy?: string;
    heldAt?: string;
    jobCards?: Array<{ id: string; fromSpare?: string; fromSpareOn?: string; fromSpareBy?: string; fromSpareAt?: string }>;
  }>,
): Promise<void> {
  if (pos.length === 0) return;
  await stampSpareMarks(db, pos);
  const soIds = Array.from(
    new Set(pos.map((p) => p.salesOrderId).filter(Boolean)),
  );
  const coIds = Array.from(
    new Set(pos.map((p) => p.consignmentOrderId).filter(Boolean)),
  );
  const soMap = new Map<string, string>();
  // SO id → enriched customer PO / reference (prefer-*Id resolved). Populated
  // from the same SO chunk query below (no extra round-trip).
  const soRefMap = new Map<string, { customerPOId: string; reference: string }>();
  const coMap = new Map<string, string>();
  // SO id → { customerDeliveryDate, hookkaExpectedDD }. Populated from the
  // same SO chunk query below (no extra round-trip).
  const soDatesMap = new Map<
    string,
    { customerDeliveryDate: string; hookkaExpectedDD: string }
  >();
  // order id (SO or CO) → ON HOLD reason triple. Populated from the same SO /
  // CO chunk queries below (no extra round-trip). Empty for orders not on hold.
  const holdMap = new Map<
    string,
    { holdReason: string; heldBy: string; heldAt: string }
  >();
  // Chunk well under the bound-variable ceiling.
  const CHUNK = 200;
  // Perf 2026-05-22 — fire every SO chunk + CO chunk query as ONE parallel
  // batch instead of awaiting each chunk in sequence. With ~1000 distinct
  // SO ids on a Production dept load that was ~6 serial Hyperdrive
  // round-trips (~0.9s of pure latency); now it is a single wave. Output
  // is identical — same per-chunk SQL, same maps.
  const soChunks: string[][] = [];
  for (let i = 0; i < soIds.length; i += CHUNK) {
    soChunks.push(soIds.slice(i, i + CHUNK));
  }
  const coChunks: string[][] = [];
  for (let i = 0; i < coIds.length; i += CHUNK) {
    coChunks.push(coIds.slice(i, i + CHUNK));
  }
  const [soResults, coResults] = await Promise.all([
    Promise.all(
      soChunks.map((slice) =>
        db
          .prepare(
            `SELECT id, customerSOId, customerPOId, customerPO, reference, customerDeliveryDate, hookkaExpectedDD, hold_reason, held_by, held_at FROM sales_orders WHERE id IN (${slice.map(() => "?").join(",")})`,
          )
          .bind(...slice)
          .all<{
            id: string;
            customerSOId: string | null;
            customerPOId: string | null;
            customerPO: string | null;
            reference: string | null;
            customerDeliveryDate: string | null;
            hookkaExpectedDD: string | null;
            // snake_case columns come back camelCased via the db adapter
            // (postgres.toCamel: hold_reason → holdReason). Dual-keyed below.
            holdReason?: string | null;
            hold_reason?: string | null;
            heldBy?: string | null;
            held_by?: string | null;
            heldAt?: string | null;
            held_at?: string | null;
          }>(),
      ),
    ),
    Promise.all(
      coChunks.map((slice) =>
        db
          .prepare(
            `SELECT id, customerCOId, hold_reason, held_by, held_at FROM consignment_orders WHERE id IN (${slice.map(() => "?").join(",")})`,
          )
          .bind(...slice)
          .all<{
            id: string;
            customerCOId: string | null;
            holdReason?: string | null;
            hold_reason?: string | null;
            heldBy?: string | null;
            held_by?: string | null;
            heldAt?: string | null;
            held_at?: string | null;
          }>(),
      ),
    ),
  ]);
  for (const res of soResults) {
    for (const r of res.results ?? []) {
      soMap.set(r.id, r.customerSOId || "");
      // Prefer the populated *Id column, then the plain column. Mirrors the
      // Delivery page resolution (commit 2c548b60).
      soRefMap.set(r.id, {
        customerPOId: r.customerPOId || r.customerPO || "",
        reference: r.reference || "",
      });
      soDatesMap.set(r.id, {
        customerDeliveryDate: (r.customerDeliveryDate || "").slice(0, 10),
        hookkaExpectedDD: (r.hookkaExpectedDD || "").slice(0, 10),
      });
      // ON HOLD reason (0185) — dual-key read (snake_case → camelCase via the
      // adapter, but tolerate the raw key too). Only store a non-empty reason.
      const hr = (r.holdReason ?? r.hold_reason ?? "").trim();
      if (hr) {
        holdMap.set(r.id, {
          holdReason: hr,
          heldBy: (r.heldBy ?? r.held_by ?? "").trim(),
          heldAt: (r.heldAt ?? r.held_at ?? "").slice(0, 16).replace("T", " "),
        });
      }
    }
  }
  for (const res of coResults) {
    for (const r of res.results ?? []) {
      coMap.set(r.id, r.customerCOId || "");
      const hr = (r.holdReason ?? r.hold_reason ?? "").trim();
      if (hr) {
        holdMap.set(r.id, {
          holdReason: hr,
          heldBy: (r.heldBy ?? r.held_by ?? "").trim(),
          heldAt: (r.heldAt ?? r.held_at ?? "").slice(0, 16).replace("T", " "),
        });
      }
    }
  }
  for (const p of pos) {
    p.customerSO =
      soMap.get(p.salesOrderId) || coMap.get(p.consignmentOrderId) || "";
    // Enrich customerPOId / customerReference from the joined SO, preferring
    // the populated SO values over the (sparse) production_orders snapshot.
    // A CO-origin PO's production_orders.customerPOId is always blank; the
    // customer's CO number is its PO from their side, so it fills Customer PO
    // on every production page and sticker (HK-0093).
    const ref = soRefMap.get(p.salesOrderId);
    if (ref) {
      p.customerPOId = ref.customerPOId || p.customerPOId || "";
      p.customerReference = ref.reference || p.customerReference || "";
    } else if (!p.salesOrderId && p.consignmentOrderId) {
      p.customerPOId =
        p.customerPOId || coMap.get(p.consignmentOrderId) || "";
    }
    const dates = soDatesMap.get(p.salesOrderId);
    p.customerDeliveryDate = dates?.customerDeliveryDate || "";
    p.hookkaExpectedDD = dates?.hookkaExpectedDD || "";
    // ON HOLD reason (0185) — from the parent SO or CO. Empty for orders not
    // on hold; the grid only reads these on ON_HOLD rows anyway.
    const hold =
      holdMap.get(p.salesOrderId) || holdMap.get(p.consignmentOrderId);
    p.holdReason = hold?.holdReason || "";
    p.heldBy = hold?.heldBy || "";
    p.heldAt = hold?.heldAt || "";
  }
  await attachSofaGroupSpecials(db, pos as unknown as SofaGroupPo[]);
}

type SofaGroupPo = {
  salesOrderId: string;
  consignmentOrderId: string;
  itemCategory?: string;
  productCode?: string;
  fabricCode?: string;
  specialOrder?: string | null;
  groupSpecialOrder?: string;
};

/**
 * Owner 2026-12-08 (SO-2611-442): a sofa set's fabric is cut on ONE merged Fab
 * Cut job card on the first module's PO, so the Fab Cut row / print / sticker
 * read only that PO's special. Attach `groupSpecialOrder` = every module's
 * special in the same SO/CO + model + fabric. Siblings are read from the DB, not
 * from `pos`: the Fab Cut list only carries POs that own a Fab Cut card.
 */
export async function attachSofaGroupSpecials(db: D1Database, pos: SofaGroupPo[]): Promise<void> {
  const sofa = pos.filter((p) => (p.itemCategory || "").toUpperCase() === "SOFA" && (p.salesOrderId || p.consignmentOrderId));
  if (sofa.length === 0) return;
  const soIds = Array.from(new Set(sofa.map((p) => p.salesOrderId).filter(Boolean)));
  const coIds = Array.from(new Set(sofa.filter((p) => !p.salesOrderId).map((p) => p.consignmentOrderId).filter(Boolean)));
  const CHUNK = 200;
  const queries: Promise<{ results?: Array<{ salesOrderId: string | null; consignmentOrderId: string | null; productCode: string | null; fabricCode: string | null; specialOrder: string | null; lineNo: number | null }> }>[] = [];
  const read = (col: "salesOrderId" | "consignmentOrderId", ids: string[]) => {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      queries.push(
        db
          .prepare(
            `SELECT salesOrderId, consignmentOrderId, productCode, fabricCode, specialOrder, lineNo FROM production_orders WHERE itemCategory = 'SOFA' AND status <> 'CANCELLED' AND ${col} IN (${slice.map(() => "?").join(",")})`,
          )
          .bind(...slice)
          .all(),
      );
    }
  };
  read("salesOrderId", soIds);
  read("consignmentOrderId", coIds);
  const groups = new Map<string, Array<{ productCode: string; specialOrder: string; lineNo: number }>>();
  for (const res of await Promise.all(queries)) {
    for (const r of res.results ?? []) {
      const key = sofaGroupKey(r.salesOrderId || r.consignmentOrderId, r.productCode, r.fabricCode);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push({ productCode: r.productCode || "", specialOrder: r.specialOrder || "", lineNo: Number(r.lineNo) || 0 });
      groups.set(key, list);
    }
  }
  const combined = new Map<string, string>();
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.lineNo - b.lineNo);
    combined.set(key, combineSofaGroupSpecials(list));
  }
  for (const p of sofa) {
    const g = combined.get(sofaGroupKey(p.salesOrderId || p.consignmentOrderId, p.productCode, p.fabricCode));
    if (g !== undefined) p.groupSpecialOrder = g;
  }
}

// The queries and lookup maps fetchFilteredPOs and fetchMinimalPOBatches share.
async function preparePoList(
  db: D1Database,
  orgId: string,
  statuses: string[] | null,
  includeJobCards: boolean,
  includeArchive = false,
  minimal = false,
  deptFilter: string | null = null,
  dueFrom: string | null = null,
  dueTo: string | null = null,
  catFilter: string | null = null,
  // Phase 4 (2026-05-24): when true, drop COMPLETED / TRANSFERRED / CANCELLED
  // PO rows at SQL level. FE passes this on dept tabs by default since
  // its column filter already hides those statuses client-side. Cuts wire
  // + parse cost by ~60% on a typical dept tab.
  excludeCompleted = false,
  // Sticker-print scope: when non-empty, only POs whose id / poNo / companySOId
  // / salesOrderId / companyCOId / consignmentOrderId is in this set come back
  // (2026-06-24 — Fab Sew / Foam print fetch only the visible orders + their
  // SO/CO group, not the whole org).
  scopeTokens: string[] | null = null,
  // Row-level customer scope (owner 2026-08-05: a salesperson sees their own
  // customers' production orders). Passed in rather than resolved here because
  // this helper takes a db handle, not a request context. Null = unscoped.
  customerScope: { clause: string; binds: string[] } | null = null,
  // Top-bar search (HK-0225): match the nine searchable fields in SQL. Null = no search.
  searchTerm: string | null = null,
  searchLimit: number = SEARCH_ROW_CAP,
) {
  // Load the (category, deptCode) → days map once per request. Drives the
  // derived `expectedDueDate` field on each JC — the FE compares it
  // against the persisted `dueDate` to flip the Production overview cell
  // text to teal when an operator has manually moved a JC off the
  // current leadtime plan. Single round-trip; safe to fail-soft (a null
  // map yields expectedDueDate = "" which the FE treats as "on plan").
  // Perf 2026-05-22 — kick the lead-time query off here but DON'T await it
  // yet; it's joined into the Promise.all with the BOM/siblings fetch below
  // so the two run in parallel instead of as two serial Hyperdrive
  // round-trips. leadTimeMap is only consumed after that await.
  const leadTimeP = loadLeadTimes(db).catch(() => null);
  const hasFilter = Array.isArray(statuses) && statuses.length > 0;
  const placeholders = hasFilter
    ? statuses.map(() => "?").join(",")
    : "";
  // Phase-5: when includeArchive is set, UNION hot + archive. Hot rows get
  // a projected '' archivedAt so the column lists align with the archive
  // table. rowToPO ignores columns it doesn't know about.
  // includeArchive UNION: route BOTH the po and jc sources through the
  // self-healing helper (introspects + brings the archive into column parity,
  // emits an explicit ordered column list — see src/api/lib/archive-union.ts).
  // Falls back to the legacy SELECT * literal only if introspection fails.
  const poSource = includeArchive
    ? (await archiveUnionSource(db, "production_orders", "production_orders_archive")) ??
      `(SELECT *, '' AS "archivedAt" FROM production_orders
        UNION ALL
        SELECT * FROM production_orders_archive)`
    : "production_orders";
  const jcSource = includeArchive
    ? (await archiveUnionSource(db, "job_cards", "job_cards_archive")) ??
      `(SELECT *, '' AS "archivedAt" FROM job_cards
        UNION ALL
        SELECT * FROM job_cards_archive)`
    : "job_cards";
  // Sprint 4: orgId is always the leading WHERE predicate. Status filter
  // becomes an AND clause when present.
  // dueFrom / dueTo: date window applied differently depending on context:
  //   overview (no deptFilter)  → the PO's SO "Our Expected DD"
  //                               (sales_orders.hookkaExpectedDD) window — this
  //                               is the column the operator actually reads in
  //                               the Overview "Our Expected DD" cell, so the
  //                               top Due-Date range filter must key off it, NOT
  //                               the internal targetEndDate (2026-06-10).
  //   dept page (deptFilter set) → that dept's JC.dueDate window (correct semantic
  //                                for /production/<dept> filtering)
  // Undated rows are preserved on both sides — a PO with no salesOrderId
  // (CO-origin) or a NULL/'' hookkaExpectedDD still passes the overview window
  // (never silently dropped), and a JC with NULL dueDate still passes the dept
  // window — so the daily view keeps showing them.
  const dueClauses: string[] = [];
  const dueBindings: string[] = [];
  if (dueFrom || dueTo) {
    if (deptFilter) {
      // Dept-page mode: filter rows where the matching dept's JC dueDate
      // falls in the window. EXISTS sub-query keeps the PO row when at
      // least one such JC exists (or its dueDate is NULL).
      const sub: string[] = [
        "EXISTS (SELECT 1 FROM job_cards jc",
        " WHERE jc.productionOrderId = production_orders.id",
        " AND jc.departmentCode = ?",
      ];
      const subBindings: string[] = [deptFilter];
      if (dueFrom) {
        sub.push(" AND (jc.dueDate IS NULL OR jc.dueDate >= ?)");
        subBindings.push(dueFrom);
      }
      if (dueTo) {
        sub.push(" AND (jc.dueDate IS NULL OR jc.dueDate <= ?)");
        subBindings.push(dueTo);
      }
      sub.push(")");
      dueClauses.push(sub.join(""));
      dueBindings.push(...subBindings);
    } else {
      // Overview mode: window the PO's SO "Our Expected DD". Correlated
      // subquery looks up sales_orders.hookkaExpectedDD for this PO's
      // salesOrderId. NULLIF(...,'') folds an empty stored value into NULL so
      // the "undated → always shown" guard covers both NULL and ''. The outer
      // `salesOrderId` is referenced unqualified so the clause works whether
      // the FROM is `production_orders` or the (unaliased) hot+archive UNION;
      // sales_orders has no salesOrderId column, so there is no ambiguity.
      // A PO with NULL salesOrderId (CO-origin) short-circuits the OR and is
      // always kept.
      const ddExpr =
        "NULLIF((SELECT so.hookkaExpectedDD FROM sales_orders so WHERE so.id = salesOrderId), '')";
      if (dueFrom) {
        dueClauses.push(
          `(salesOrderId IS NULL OR ${ddExpr} IS NULL OR ${ddExpr} >= ?)`,
        );
        dueBindings.push(dueFrom);
      }
      if (dueTo) {
        dueClauses.push(
          `(salesOrderId IS NULL OR ${ddExpr} IS NULL OR ${ddExpr} <= ?)`,
        );
        dueBindings.push(dueTo);
      }
    }
  }
  const dueWhere = dueClauses.length > 0 ? ` AND ${dueClauses.join(" AND ")}` : "";
  const catWhere = catFilter ? ' AND itemCategory = ?' : '';
  const catBindings: string[] = catFilter ? [catFilter] : [];
  // Phase 4 (2026-05-24): excludeCompleted=true drops PO rows the operator
  // never sees by default — the Production grid's defaultExcludedValues
  // already hides COMPLETED + TRANSFERRED + CANCELLED status rows
  // client-side, so the wire payload was shipping ~60% rows that just got
  // discarded after parse. Filtering at SQL cuts the decompressed payload
  // by ~60% on a typical dept tab (7.6 MB → ~3 MB measured).
  // CANCELLED rows are dropped too because the FE's special-pill render
  // already shows them via a separate path on overview only.
  // 2026-05-25 — Wei Siang reported Planning page's "Past 7d Production"
  // chart was undercounting because the original `excludeCompleted` filter
  // (status NOT IN COMPLETED/TRANSFERRED/CANCELLED) dropped EVERY fully-
  // completed PO, including those whose JCs were completed in the last
  // week. Planning aggregates per-JC actualMinutes by completedDate, so
  // it NEEDS the recently-completed POs to come through.
  //
  // Fix: when excludeCompleted is on, still drop OLD completed/cancelled
  // POs but KEEP any PO that was completed in the last 35 days. 35 picked
  // to cover Planning's 7-day past window with margin (and Master Tracker
  // / monthly retro views that look back further). Per-row cost is small
  // because the date filter is very selective.
  const completedCutoffDate = new Date();
  completedCutoffDate.setDate(completedCutoffDate.getDate() - 35);
  const completedCutoffIso = completedCutoffDate.toISOString().slice(0, 10);
  const excludeCompletedWhere = excludeCompleted
    ? ` AND (status NOT IN ('COMPLETED','TRANSFERRED','CANCELLED') OR (completedDate IS NOT NULL AND completedDate >= '${completedCutoffIso}'))`
    : '';
  // Phase 4: when a dept tab fetches, drop POs that have NO JC for the
  // requested dept (sibling chain still preserved via companySOId /
  // companyCOId — mirrors the existing jcWhereDept subquery so the SOFA
  // cross-PO Divan-only siblings still come through when their SO has at
  // least one PO with the requested dept's JC). Was previously returning
  // every PO in the org, leaving the FE to filter ~1086 → 464 rows; now
  // the SQL does that filter, cutting another ~50% from the response.
  const deptScopeWhere = deptFilter
    ? ` AND id IN (
        SELECT po.id FROM ${poSource} po
        WHERE po.orgId = ?
          AND (po.id IN (SELECT productionOrderId FROM ${jcSource} WHERE orgId = ? AND departmentCode = ?)
               OR (po.companySOId IS NOT NULL AND po.companySOId IN (
                    SELECT po2.companySOId FROM ${poSource} po2
                    JOIN ${jcSource} jc2 ON jc2.productionOrderId = po2.id
                    WHERE jc2.orgId = ? AND jc2.departmentCode = ? AND po2.companySOId IS NOT NULL))
               OR (po.companyCOId IS NOT NULL AND po.companyCOId IN (
                    SELECT po3.companyCOId FROM ${poSource} po3
                    JOIN ${jcSource} jc3 ON jc3.productionOrderId = po3.id
                    WHERE jc3.orgId = ? AND jc3.departmentCode = ? AND po3.companyCOId IS NOT NULL))))`
    : '';
  const deptScopeBinds: string[] = deptFilter
    ? [orgId, orgId, deptFilter, orgId, deptFilter, orgId, deptFilter]
    : [];
  // Sticker-print scope (2026-06-24): match an order by ANY of its identifying
  // ids/numbers, so the FE can pass internal po ids (visible rows) AND human
  // SO/CO numbers (ticked rows) in one list. Each token list binds once per OR
  // arm. The camelCase identifiers are rewritten to snake_case by the SQL
  // adapter, same as companySOId / companyCOId in the dept-scope clause above.
  const hasScope = Array.isArray(scopeTokens) && scopeTokens.length > 0;
  const scopePh = hasScope ? scopeTokens!.map(() => "?").join(",") : "";
  const scopeWhere = hasScope
    ? ` AND (id IN (${scopePh}) OR poNo IN (${scopePh}) OR companySOId IN (${scopePh}) OR salesOrderId IN (${scopePh}) OR companyCOId IN (${scopePh}) OR consignmentOrderId IN (${scopePh}))`
    : "";
  const scopeBinds: string[] = hasScope
    ? [
        ...(scopeTokens as string[]), ...(scopeTokens as string[]), ...(scopeTokens as string[]),
        ...(scopeTokens as string[]), ...(scopeTokens as string[]), ...(scopeTokens as string[]),
      ]
    : [];
  // A production order reaches its customer through its sales order, so the
  // clause is a subquery rather than a column test. Appended LAST so its binds
  // sit at the end of every bind list below.
  const custWhere = customerScope?.clause ? ` AND ${customerScope.clause}` : "";
  const custBinds = customerScope?.binds ?? [];
  // Search is ANDed before the customer scope and carries no status test, so a
  // COMPLETED order is found by its customer name (HK-0225).
  const search = searchTerm !== null ? buildPoSearchClause(searchTerm) : null;
  const searchWhere = search ? ` AND ${search.sql}` : "";
  const searchBinds = search?.binds ?? [];
  // The PO row-selection predicate, factored out so the job-card fetch can
  // reuse it verbatim as a sub-select (see jcNarrowWhere below). Keeping ONE
  // definition is what guarantees the two stay in lockstep — a JC fetch scoped
  // to a DIFFERENT PO set than the PO fetch would silently drop job cards.
  const poWhereSql = hasFilter
    ? `orgId = ? AND status IN (${placeholders})${excludeCompletedWhere}${deptScopeWhere}${dueWhere}${catWhere}${scopeWhere}${searchWhere}${custWhere}`
    : `orgId = ?${excludeCompletedWhere}${deptScopeWhere}${dueWhere}${catWhere}${scopeWhere}${searchWhere}${custWhere}`;
  const poWhereBinds: unknown[] = hasFilter
    ? [orgId, ...(statuses as string[]), ...deptScopeBinds, ...dueBindings, ...catBindings, ...scopeBinds, ...searchBinds, ...custBinds]
    : [orgId, ...deptScopeBinds, ...dueBindings, ...catBindings, ...scopeBinds, ...searchBinds, ...custBinds];
  // A search keeps only the newest searchLimit + 1 matches (the extra row
  // proves a cut). Same ORDER BY in the job-card sub-select, so both name the same orders.
  const searchLimitSql = search ? ` LIMIT ${searchLimit + 1}` : "";
  const poSql = `SELECT * FROM ${poSource} WHERE ${poWhereSql} ORDER BY created_at DESC, id DESC${searchLimitSql}`;
  const poStmt = db.prepare(poSql).bind(...poWhereBinds);
  // Scope the full-org job-card fetch to the POs this request actually returns.
  //
  // Perf 2026-08-13: the no-dept / no-status minimal path (the /planning and
  // /delivery payloads) fetched EVERY job card in the org and then threw away
  // the ones whose PO wasn't in the result set. On prod that is 36,796 rows /
  // 30.8 MB pulled over Hyperdrive to keep 13,418 rows / 10.8 MB — measured
  // 874 ms → 203 ms once narrowed. Expressed as a sub-select rather than an
  // id list so it stays ONE statement and can still run in parallel with the
  // PO fetch (an IN-list would have to wait for the PO ids first).
  //
  // Rows dropped here are exactly the rows rowToMinimalPO already discarded —
  // a job card whose productionOrderId matches no returned PO can never be
  // attached to one — so the response is unchanged, not merely similar.
  const jcNarrowWhere = ` WHERE orgId = ? AND productionOrderId IN (SELECT id FROM ${poSource} WHERE ${poWhereSql} ORDER BY created_at DESC, id DESC${searchLimitSql})`;
  const jcNarrowBinds: unknown[] = [orgId, ...poWhereBinds];

  // Dept-narrowing: when caller passes ?dept=FOAM (etc.), return JCs
  // whose wipKey appears in any wipKey that contains a matching-dept JC,
  // PLUS legacy JCs (wipKey NULL) whose PO has a matching-dept JC,
  // PLUS *every* JC on a PO whose matching-dept JC is FG-keyed (sofa
  // PACKING merge-row case — the only matching wipKey is "FG", which
  // would otherwise strip every upstream component-branch JC and leave
  // the Packing tab's upstream date columns rendering "—" for sofas).
  // The production page's prev-dept-CD pills need upstream sibling JCs
  // in the same wipKey -- the original `WHERE departmentCode = ?` filter
  // stripped them, leaving every upstream column rendering "—".  This
  // wipKey-grouped variant keeps the JC-row payload down (only loads
  // wipKeys that the active dept actually touches) while letting the
  // frontend picker find the full chain.
  // Dept-narrowing — Option-C-aware symmetric filter.
  //
  // Pre-Option-C this used a wipKey-IN strip: include only JCs whose wipKey
  // appears in the deptFilter dept's wipKey set. That worked because all
  // depts on the same piece shared the same wipKey schema. After Option C
  // the merged FAB_CUT JC has a brand-new wipKey
  // (`{poId|companySOId}::baseModel::fabric::FAB_CUT`) that never coincides
  // with any per-piece downstream wipKey, so the strip dropped it — and
  // /production/fab-sew on SO-2604-347-01 returned 13 of 14 JCs (no FC),
  // leaving the Fab Cut column rendering "—" everywhere.
  //
  // New rule (symmetric, both directions):
  //   include every JC whose PO is related to the deptFilter's PO set, where
  //   "related" = same productionOrderId OR same companySOId.
  //     - same productionOrderId   → BF / ACC case (FC + per-piece SEW/etc.
  //                                  live on the same PO; deptFilter='FAB_CUT'
  //                                  also pulls downstream siblings on this
  //                                  PO).
  //     - same companySOId         → SOFA case (FC on anchor PO; per-piece
  //                                  SEW on sibling POs of same SO; both
  //                                  directions need to see across).
  //
  // Performance note: deptFilter narrows the PO set (only POs that have at
  // least one JC of this dept, plus cross-SO/CO siblings) but the JC
  // SELECT itself stays un-narrowed by departmentCode. Returning all 8
  // depts of JCs per matched PO is required for the dept page's upstream
  // cells: the frontend picker (production/index.tsx L1914) does a strict
  // wipKey match against same-PO JCs of OTHER depts to populate columns
  // like Fab Sew / Foam / Framing / Webbing on the Upholstery tab. The
  // 2026-05-11 attempt to add `AND departmentCode = ?` here (commit
  // f5657f5) blanked every non-active upstream cell on every dept page
  // because the picker had nothing to match against. The frontend's
  // ordersByGroup fallback only fires for FAB_CUT lookups, NOT for non-
  // FC ↔ non-FC pairs, so the outer narrow could not be salvaged by FE.
  // Cross-PO sibling subquery still widens the PO set within a SO group
  // so the merged FAB_CUT JC + sibling rows are returned together. CO-
  // origin POs use companyCOId.
  // Smart wipKey-aware narrow (2026-05-11 F2): the previous "PO-set narrow
  // only, JC fan-out full" path returned ~14 JCs/PO × hundreds of POs on
  // wide date ranges (~8 MB / 5s on /production/upholstery profile). The
  // frontend picker (production/index.tsx L1914) only needs:
  //   - the active dept's JCs (current row in the DataGrid), AND
  //   - JCs whose wipKey matches an active-dept JC's wipKey on that SAME PO
  //     (the upstream / downstream cells in the row's wipKey chain), AND
  //   - FAB_CUT JCs unconditionally (Option C merged FC has a different
  //     wipKey schema that won't match downstream per-piece wipKeys).
  //
  // Plus the sofa PACKING merge case: when the active-dept JC has wipKey
  // 'FG' on a PO, every JC on that PO is needed (the upstream component
  // branches don't share the FG wipKey but their dates feed the merge-row
  // display). Mirrors the comment in fetchPaginatedPOs L1338 — same rule,
  // single-query implementation.
  //
  // Result: ~8 MB → ~1.5 MB for wide ranges; daily-slice payloads
  // unchanged. The `jc` alias on the outer table enables the EXISTS
  // correlations that filter at row level rather than table level.
  // FAB_CUT page exception (fix 2026-05-18 — regression from d8ec903
  // "restore slim non-active-dept JC shape + wipKey narrow", 2026-05-12):
  // the Option-C merged FAB_CUT JC has a wipKey schema
  // (`{poId|companySOId}::baseModel::fabric::FAB_CUT`) that NEVER matches
  // the per-piece downstream wipKeys. The row-level wipKey narrow below
  // therefore strips every FAB_SEW / FOAM / … JC from the Fab Cut sheet
  // payload, so the sheet's "Fab Sew" (and other prev/next-dept) date
  // columns render "—" on every row. On the Fab Cut page we keep ONLY the
  // PO-set membership filter and return all departments' JCs for the
  // FC-related PO set — restores the pre-d8ec903 behaviour for THIS page
  // only; every other dept page keeps the slim wipKey narrow + payload win.
  const skipRowNarrow = deptFilter === "FAB_CUT";
  const jcRowNarrow = skipRowNarrow
    ? ""
    : `
        AND (
          jc.departmentCode = ?
          OR jc.departmentCode = 'FAB_CUT'
          OR (jc.wipKey IS NOT NULL AND EXISTS (
                SELECT 1 FROM ${jcSource} jcm
                WHERE jcm.productionOrderId = jc.productionOrderId
                  AND jcm.departmentCode = ?
                  AND jcm.wipKey = jc.wipKey))
          OR EXISTS (
                SELECT 1 FROM ${jcSource} jcfg
                WHERE jcfg.productionOrderId = jc.productionOrderId
                  AND jcfg.departmentCode = ?
                  AND jcfg.wipKey = 'FG')
        )`;
  const jcWhereDept = deptFilter
    ? ` jc WHERE jc.orgId = ? AND jc.productionOrderId IN (
          SELECT po.id FROM production_orders po
          WHERE po.orgId = ?
            AND (po.id IN (SELECT productionOrderId FROM ${jcSource} WHERE orgId = ? AND departmentCode = ?)
                 OR (po.companySOId IS NOT NULL AND po.companySOId IN (
                      SELECT po2.companySOId FROM production_orders po2
                      JOIN ${jcSource} jc2 ON jc2.productionOrderId = po2.id
                      WHERE jc2.orgId = ? AND jc2.departmentCode = ? AND po2.companySOId IS NOT NULL))
                 OR (po.companyCOId IS NOT NULL AND po.companyCOId IN (
                      SELECT po3.companyCOId FROM production_orders po3
                      JOIN ${jcSource} jc3 ON jc3.productionOrderId = po3.id
                      WHERE jc3.orgId = ? AND jc3.departmentCode = ? AND po3.companyCOId IS NOT NULL)))
        )` +
      jcRowNarrow
    : "";
  // Positional binds for jcWhereDept, kept in lockstep with the SQL above
  // so the two call sites below can't drift. 8 binds for the PO-set
  // membership filter; +3 deptFilter binds for the row-level wipKey narrow
  // when it's present (every dept except FAB_CUT).
  const jcWhereBinds: string[] = deptFilter
    ? skipRowNarrow
      ? [orgId, orgId, orgId, deptFilter, orgId, deptFilter, orgId, deptFilter]
      : [orgId, orgId, orgId, deptFilter, orgId, deptFilter, orgId, deptFilter, deptFilter, deptFilter, deptFilter]
    : [];

  // Pre-load BOM templates ONCE for this request so the per-FAB_CUT-JC
  // fabric usage computation (in rowToMinimalJobCard via rowToMinimalPO)
  // stays O(1) lookup. Loaded only on the minimal path because the
  // Fabric Cutting dept page is the only consumer; the full-payload
  // path skips it to keep the legacy contract unchanged.
  // Sibling map: sofa cross-PO merged FAB_CUT JCs share fabric across
  // multiple POs in the same SO group. Pre-fetched here so each row's
  // converter can sum the entire group's BOM-based fabric demand instead
  // of just the anchor PO. Bedframe / accessory paths get a no-op map.
  // Index also carries productCode → baseModel so callers can compute the
  // group key (which is `${SO|CO}::${baseModel}::${fabricCode}`).
  // Perf 2026-05-22 — run the lead-time, BOM and sofa-siblings queries as
  // ONE parallel batch instead of three serial Hyperdrive round-trips.
  // Other sheets get their Fab Cut cards slim, without the metres (BUG-2026-12-25-954).
  const [leadTimeMap, [bomByProductCode, siblingsIdx]] = await Promise.all([
    leadTimeP,
    minimal && (!deptFilter || deptFilter === "FAB_CUT")
      ? Promise.all([
          fetchBomWipComponentsByCode(db),
          fetchSofaSiblingsByGroupKey(db, orgId),
        ])
      : Promise.resolve([null, null] as [null, null]),
  ]);
  const siblingsByGroupKey = siblingsIdx?.byGroupKey ?? null;
  const baseModelByProductCode = siblingsIdx?.baseModelByProductCode ?? null;
  return {
    poStmt, jcSource, jcWhereDept, jcWhereBinds, jcRowNarrow, jcNarrowWhere, jcNarrowBinds, hasFilter, hasScope, searching: !!search,
    leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode,
  };
}

// The minimal list with job cards, PO_BATCH orders at a time, so the history
// list never holds every job card (or its JSON) at once. Orders and piece
// counts are read once up front, the cards per batch.
export async function* fetchMinimalPOBatches(
  ...args: Parameters<typeof preparePoList>
): AsyncGenerator<MinimalPOOut[]> {
  const PO_BATCH = 500;
  const [db, orgId, , , , , deptFilter = null] = args;
  const {
    poStmt, jcSource, jcWhereDept, jcWhereBinds,
    leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode,
  } = await preparePoList(...args);
  const poRows = (await poStmt.all<ProductionOrderRow>()).results ?? [];
  const piecesDoneByJc = await fetchPiecesDoneByJc(db, orgId, null);
  for (let i = 0; i < poRows.length; i += PO_BATCH) {
    const slice = poRows.slice(i, i + PO_BATCH);
    const jcs = await fetchInChunks<JobCardRow>(
      db,
      (holes) =>
        deptFilter
          ? `SELECT * FROM ${jcSource}${jcWhereDept} AND jc.productionOrderId IN (${holes})`
          : `SELECT * FROM ${jcSource} WHERE orgId = ? AND productionOrderId IN (${holes})`,
      slice.map((p) => p.id),
      deptFilter ? jcWhereBinds : [orgId],
      [],
      PO_BATCH,
    );
    const jcByPoId = groupJobCardsByPoId(jcs);
    const batch = slice.map((p) =>
      rowToMinimalPO(p, [], piecesDoneByJc, leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
    );
    await attachCustomerSO(db, batch);
    yield batch;
  }
}

// The same list for the Overview grid (`cards=overview`), which reads ten fields of a
// card. Decoding card rows is most of this request's time, so only those are read.
export async function* fetchOverviewPOBatches(
  ...args: Parameters<typeof preparePoList>
): AsyncGenerator<object[]> {
  const PO_BATCH = 500;
  const [db, orgId] = args;
  args[5] = false; // minimal: would load BOMs and sofa siblings, which no Overview field uses
  const { poStmt, jcSource, leadTimeMap } = await preparePoList(...args);
  const poRows = (await poStmt.all<ProductionOrderRow>()).results ?? [];
  const orders = poRows.map((p) => rowToMinimalPO(p));
  await attachCustomerSO(db, orders);
  const dates: Record<string, string> = {}; // ~100k cards share few dates
  for (let i = 0; i < poRows.length; i += PO_BATCH) {
    const slice = poRows.slice(i, i + PO_BATCH);
    const jcs = await fetchInChunks<JobCardRow>(
      db,
      (holes) =>
        `SELECT id, productionOrderId, departmentCode, sequence, status, dueDate, completedDate, wipType, wipQty, productionTimeMinutes, estMinutes FROM ${jcSource} WHERE orgId = ? AND productionOrderId IN (${holes})`,
      slice.map((p) => p.id),
      [orgId],
      [],
      PO_BATCH,
    );
    const jcByPoId = groupJobCardsByPoId(jcs);
    // A copy per order: writing the cards into `orders` would keep every card in memory.
    const batch = slice.map((p, k) => ({
      ...orders[i + k],
      jobCards: (jcByPoId.get(p.id) ?? [])
        .sort((a, b) => a.sequence - b.sequence)
        .map((j) => ({
          id: j.id,
          departmentCode: j.departmentCode ?? "",
          status: j.status,
          dueDate: j.dueDate ?? "",
          expectedDueDate: (dates[`${p.targetEndDate}|${p.itemCategory}|${j.departmentCode}`] ??=
            computeExpectedDueDate(p.targetEndDate, p.itemCategory, j.departmentCode, leadTimeMap)),
          completedDate: j.completedDate,
          wipType: j.wipType ?? undefined,
          wipQty: j.wipQty ?? undefined,
          productionTimeMinutes: j.productionTimeMinutes,
          estMinutes: j.estMinutes,
        })),
    }));
    await stampSpareMarks(db, batch); // attachCustomerSO ran before the cards were there
    yield batch;
  }
}

export async function fetchFilteredPOs(
  ...args: Parameters<typeof preparePoList>
): Promise<ProductionOrderOut[] | MinimalPOOut[]> {
  const [db, orgId, , includeJobCards, includeArchive = false, minimal = false, deptFilter = null] = args;
  const {
    poStmt, jcSource, jcWhereDept, jcWhereBinds, jcRowNarrow, jcNarrowWhere, jcNarrowBinds, hasFilter, hasScope, searching,
    leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode,
  } = await preparePoList(...args);

  if (!includeJobCards) {
    const pos = await poStmt.all<ProductionOrderRow>();
    if (minimal) {
      return (pos.results ?? []).map((p) =>
        rowToMinimalPO(p, [], new Map(), leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter),
      );
    }
    return (pos.results ?? []).map((p) => rowToPO(p, [], [], leadTimeMap));
  }

  // Minimal path: skip piece_pics entirely (the Production page never reads
  // them) and return the narrow projection. This is the hot path for the
  // Production page — the dropped fields + table save several MB on the
  // ~530 PO / ~9k JC response.
  //
  // Exception: a single GROUPED count query against piece_pics (one row per
  // JC, not per piece) feeds the Completion column's "1/2"-style partial-
  // progress display. It scopes by jobCardId IN (...) so the cost is bound
  // by the JC set we already loaded, not the full piece_pics table.
  if (minimal) {
    if (deptFilter && (searching || !includeArchive)) {
      // These orders already passed the department test in poWhereSql: read only
      // their cards. Asking the department test again on the cards reads those of
      // every order ever made to keep a part of them (BUG-2026-12-25-945).
      const poRows = (await poStmt.all<ProductionOrderRow>()).results ?? [];
      const jcs = await fetchInChunks<JobCardRow>(
        db,
        (ph) => `SELECT * FROM ${jcSource} jc WHERE jc.productionOrderId IN (${ph}) AND jc.orgId = ?${jcRowNarrow}`,
        poRows.map((p) => p.id),
        [],
        jcRowNarrow ? [orgId, deptFilter, deptFilter, deptFilter] : [orgId],
        500, // one connection per request: fewer, longer lists
      );
      const piecesDoneByJc = await fetchPiecesDoneByJc(db, orgId, jcs.map((j) => j.id));
      const jcByPoId = groupJobCardsByPoId(jcs);
      return poRows.map((p) =>
        rowToMinimalPO(p, jcs, piecesDoneByJc, leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
      );
    }
    // Only the archive list still comes here: its orders and its department test read different tables.
    if (deptFilter) {
      // Binds come from jcWhereBinds (8 for FAB_CUT, 11 for every other
      // dept) so the SQL and its placeholders can't drift — see the
      // jcWhereDept / jcWhereBinds construction above.
      const jcStmt = db
        .prepare(`SELECT * FROM ${jcSource}${jcWhereDept}`)
        .bind(...jcWhereBinds);
      const [pos, jcs] = await Promise.all([
        poStmt.all<ProductionOrderRow>(),
        jcStmt.all<JobCardRow>(),
      ]);
      const jcRows = jcs.results ?? [];
      const piecesDoneByJc = await fetchPiecesDoneByJc(
        db,
        orgId,
        jcRows.map((j) => j.id),
      );
      const jcByPoId = groupJobCardsByPoId(jcRows);
      return (pos.results ?? []).map((p) =>
        rowToMinimalPO(p, jcRows, piecesDoneByJc, leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
      );
    }
    if (hasFilter || hasScope) {
      // Status-filter / sticker-scope path: run POs first, then narrow JCs to
      // only the matching POs' productionOrderId set. Avoids a full ~9k-row scan
      // when the filter shrinks the PO set to a few hundred. Bind list
      // is chunked at 100 (D1 cap) — see fetchInChunks.
      const pos = await poStmt.all<ProductionOrderRow>();
      const poRows = pos.results ?? [];
      if (poRows.length === 0) {
        return [];
      }
      const poIds = poRows.map((p) => p.id);
      const jcs = await fetchInChunks<JobCardRow>(
        db,
        (placeholders) =>
          `SELECT * FROM ${jcSource} WHERE productionOrderId IN (${placeholders})`,
        poIds,
      );
      const piecesDoneByJc = await fetchPiecesDoneByJc(
        db,
        orgId,
        jcs.map((j) => j.id),
      );
      const jcByPoId = groupJobCardsByPoId(jcs);
      return poRows.map((p) =>
        rowToMinimalPO(p, jcs, piecesDoneByJc, leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
      );
    }
    // No status filter, no dept filter — the /planning and /delivery payloads.
    // JC fetch is scoped to this request's PO set (jcNarrowWhere) instead of
    // the whole org; see that constant for the measured numbers.
    const jcStmt = db
      .prepare(`SELECT * FROM ${jcSource}${jcNarrowWhere}`)
      .bind(...jcNarrowBinds);
    const [pos, jcs] = await Promise.all([
      poStmt.all<ProductionOrderRow>(),
      jcStmt.all<JobCardRow>(),
    ]);
    const jcRows = jcs.results ?? [];
    const piecesDoneByJc = await fetchPiecesDoneByJc(
      db,
      orgId,
      jcRows.map((j) => j.id),
    );
    const jcByPoId = groupJobCardsByPoId(jcRows);
    return (pos.results ?? []).map((p) =>
      rowToMinimalPO(p, jcRows, piecesDoneByJc, leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
    );
  }

  if (deptFilter) {
    // Binds from jcWhereBinds (8 for FAB_CUT, 11 otherwise) — see the
    // jcWhereDept / jcWhereBinds construction above.
    const jcStmt = db
      .prepare(`SELECT * FROM ${jcSource}${jcWhereDept}`)
      .bind(...jcWhereBinds);
    const [pos, jcs, pics] = await Promise.all([
      poStmt.all<ProductionOrderRow>(),
      jcStmt.all<JobCardRow>(),
      db
        .prepare("SELECT * FROM piece_pics WHERE orgId = ?")
        .bind(orgId)
        .all<PiecePicRow>(),
    ]);
    // Tier B B1 (2026-05-21) — batched O(N+M).
    return rowsToPOsBatch(
      pos.results ?? [],
      jcs.results ?? [],
      pics.results ?? [],
      leadTimeMap,
    );
  }
  if (hasFilter || hasScope) {
    // Status-filter / sticker-scope path (full payload): same narrow-by-PO-id
    // trick as the minimal branch. piece_pics stays a full fetch for now.
    // Bind list chunked at 100 — see fetchInChunks.
    const pos = await poStmt.all<ProductionOrderRow>();
    const poRows = pos.results ?? [];
    if (poRows.length === 0) {
      return [];
    }
    const poIds = poRows.map((p) => p.id);
    const [jcs, pics] = await Promise.all([
      fetchInChunks<JobCardRow>(
        db,
        (placeholders) =>
          `SELECT * FROM ${jcSource} WHERE productionOrderId IN (${placeholders})`,
        poIds,
      ),
      // piece_pics scoped via a sub-select bound to the page's PO IDs, not a
      // full table scan. Chunked at 100 PO ids — same D1 bind cap as the JC
      // chunking above. Avoids the ~all-piece_pics scan that the previous
      // `SELECT * FROM piece_pics` did when the operator only asked for a
      // status-filtered slice.
      fetchInChunks<PiecePicRow>(
        db,
        (placeholders) =>
          `SELECT * FROM piece_pics WHERE jobCardId IN (SELECT id FROM ${jcSource} WHERE productionOrderId IN (${placeholders}))`,
        poIds,
      ),
    ]);
    // Tier B B1 (2026-05-21) — batched O(N+M).
    return rowsToPOsBatch(poRows, jcs, pics, leadTimeMap);
  }
  // No status filter, no dept filter: legacy full-fetch backward-compat path.
  const jcStmt = db
    .prepare(`SELECT * FROM ${jcSource} WHERE orgId = ?`)
    .bind(orgId);
  const [pos, jcs, pics] = await Promise.all([
    poStmt.all<ProductionOrderRow>(),
    jcStmt.all<JobCardRow>(),
    db
      .prepare("SELECT * FROM piece_pics WHERE orgId = ?")
      .bind(orgId)
      .all<PiecePicRow>(),
  ]);
  // Tier B B1 (2026-05-21) — batched O(N+M).
  return rowsToPOsBatch(
    pos.results ?? [],
    jcs.results ?? [],
    pics.results ?? [],
    leadTimeMap,
  );
}

// Paginated variant of fetchFilteredPOs. Returns the page's POs + the total
// filtered count in one round-trip group. Uses SQL LIMIT/OFFSET on the PO
// table and then fetches job_cards/piece_pics for ONLY the page's PO IDs
// (not the whole table), which is the big win when the list is paginated.
export async function fetchPaginatedPOs(
  db: D1Database,
  orgId: string,
  statuses: string[] | null,
  includeJobCards: boolean,
  page: number,
  limit: number,
  includeArchive = false,
  minimal = false,
  deptFilter: string | null = null,
  dueFrom: string | null = null,
  dueTo: string | null = null,
  catFilter: string | null = null,
  // Row-level customer scope — see fetchFilteredPOs. Narrows the COUNT as well
  // as the page, so `total` cannot disagree with the rows above it.
  customerScope: { clause: string; binds: string[] } | null = null,
): Promise<{ data: ProductionOrderOut[] | MinimalPOOut[]; total: number }> {
  const hasFilter = Array.isArray(statuses) && statuses.length > 0;
  const statusPlaceholders = hasFilter
    ? statuses.map(() => "?").join(",")
    : "";
  const offset = (page - 1) * limit;

  // includeArchive UNION: route BOTH the po and jc sources through the
  // self-healing helper (introspects + brings the archive into column parity,
  // emits an explicit ordered column list — see src/api/lib/archive-union.ts).
  // Falls back to the legacy SELECT * literal only if introspection fails.
  const poSource = includeArchive
    ? (await archiveUnionSource(db, "production_orders", "production_orders_archive")) ??
      `(SELECT *, '' AS "archivedAt" FROM production_orders
        UNION ALL
        SELECT * FROM production_orders_archive)`
    : "production_orders";
  const jcSource = includeArchive
    ? (await archiveUnionSource(db, "job_cards", "job_cards_archive")) ??
      `(SELECT *, '' AS "archivedAt" FROM job_cards
        UNION ALL
        SELECT * FROM job_cards_archive)`
    : "job_cards";

  // dueFrom / dueTo: dept-aware date window — same logic as
  // fetchFilteredPOs. Overview filters the PO's SO "Our Expected DD"
  // (sales_orders.hookkaExpectedDD — the column shown in the Overview cell);
  // dept page filters that dept's JC.dueDate via EXISTS subquery. Undated rows
  // (no salesOrderId / NULL or '' hookkaExpectedDD; or NULL JC dueDate) are
  // always kept.
  const dueClauses: string[] = [];
  const dueBindings: string[] = [];
  if (dueFrom || dueTo) {
    if (deptFilter) {
      const sub: string[] = [
        "EXISTS (SELECT 1 FROM job_cards jc",
        " WHERE jc.productionOrderId = production_orders.id",
        " AND jc.departmentCode = ?",
      ];
      const subBindings: string[] = [deptFilter];
      if (dueFrom) {
        sub.push(" AND (jc.dueDate IS NULL OR jc.dueDate >= ?)");
        subBindings.push(dueFrom);
      }
      if (dueTo) {
        sub.push(" AND (jc.dueDate IS NULL OR jc.dueDate <= ?)");
        subBindings.push(dueTo);
      }
      sub.push(")");
      dueClauses.push(sub.join(""));
      dueBindings.push(...subBindings);
    } else {
      // Overview mode: window the PO's SO "Our Expected DD". See the matching
      // block in fetchFilteredPOs for the full rationale — correlated lookup of
      // sales_orders.hookkaExpectedDD, NULLIF('') folds empty into NULL, and the
      // unqualified outer `salesOrderId` keeps the clause valid against both
      // `production_orders` and the unaliased hot+archive UNION. CO-origin POs
      // (NULL salesOrderId) and undated SOs are always kept.
      const ddExpr =
        "NULLIF((SELECT so.hookkaExpectedDD FROM sales_orders so WHERE so.id = salesOrderId), '')";
      if (dueFrom) {
        dueClauses.push(
          `(salesOrderId IS NULL OR ${ddExpr} IS NULL OR ${ddExpr} >= ?)`,
        );
        dueBindings.push(dueFrom);
      }
      if (dueTo) {
        dueClauses.push(
          `(salesOrderId IS NULL OR ${ddExpr} IS NULL OR ${ddExpr} <= ?)`,
        );
        dueBindings.push(dueTo);
      }
    }
  }
  const dueWhere = dueClauses.length > 0 ? ` AND ${dueClauses.join(" AND ")}` : "";
  const catWhere = catFilter ? ' AND itemCategory = ?' : '';
  const catBindings: string[] = catFilter ? [catFilter] : [];
  const pagCustWhere = customerScope?.clause ? ` AND ${customerScope.clause}` : "";
  const pagCustBinds = customerScope?.binds ?? [];

  const countSql = hasFilter
    ? `SELECT COUNT(*) AS n FROM ${poSource} WHERE orgId = ? AND status IN (${statusPlaceholders})${dueWhere}${catWhere}${pagCustWhere}`
    : `SELECT COUNT(*) AS n FROM ${poSource} WHERE orgId = ?${dueWhere}${catWhere}${pagCustWhere}`;
  const pageSql = hasFilter
    ? `SELECT * FROM ${poSource} WHERE orgId = ? AND status IN (${statusPlaceholders})${dueWhere}${catWhere}${pagCustWhere} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
    : `SELECT * FROM ${poSource} WHERE orgId = ?${dueWhere}${catWhere}${pagCustWhere} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`;

  const countStmt = hasFilter
    ? db.prepare(countSql).bind(orgId, ...(statuses as string[]), ...dueBindings, ...catBindings, ...pagCustBinds)
    : db.prepare(countSql).bind(orgId, ...dueBindings, ...catBindings, ...pagCustBinds);
  const pageStmt = hasFilter
    ? db.prepare(pageSql).bind(orgId, ...(statuses as string[]), ...dueBindings, ...catBindings, ...pagCustBinds, limit, offset)
    : db.prepare(pageSql).bind(orgId, ...dueBindings, ...catBindings, ...pagCustBinds, limit, offset);

  const [countRes, pageRes] = await Promise.all([
    countStmt.first<{ n: number }>(),
    pageStmt.all<ProductionOrderRow>(),
  ]);
  const total = countRes?.n ?? 0;
  const posRows = pageRes.results ?? [];

  // Per-request leadtime map. See the matching call at the top of
  // fetchFilteredPOs for full rationale: drives the `expectedDueDate`
  // derived field that the FE compares against `dueDate` to highlight
  // off-leadtime cells.
  const leadTimeMap = await loadLeadTimes(db).catch(() => null);

  // BOM templates + sofa sibling group map pre-load — same rationale as
  // fetchFilteredPOs above: load once per request so per-FAB_CUT-JC fabric
  // usage compute is O(1) lookup. Only on the minimal path; full payload
  // skips them. Sibling index also carries productCode → baseModel for
  // group-key resolution (key = `{SO|CO}::{baseModel}::{fabricCode}`).
  const [bomByProductCode, siblingsIdx] = minimal && (!deptFilter || deptFilter === "FAB_CUT")
    ? await Promise.all([
        fetchBomWipComponentsByCode(db),
        fetchSofaSiblingsByGroupKey(db, orgId),
      ])
    : [null, null];
  const siblingsByGroupKey = siblingsIdx?.byGroupKey ?? null;
  const baseModelByProductCode = siblingsIdx?.baseModelByProductCode ?? null;

  if (!includeJobCards || posRows.length === 0) {
    if (minimal) {
      return {
        data: posRows.map((p) =>
          rowToMinimalPO(p, [], new Map(), leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter),
        ),
        total,
      };
    }
    return {
      data: posRows.map((p) => rowToPO(p, [], [], leadTimeMap)),
      total,
    };
  }

  // Scope JC + piece_pics queries to only this page's PO IDs. Bind lists
  // chunked at 100 (D1 cap) — same latent overflow that 745801a fixed for
  // fetchFilteredPOs. With page size up to 500 + 3 IN clauses for the
  // deptFilter case, we'd otherwise blow past D1's 100-parameter cap.
  const poIds = posRows.map((p) => p.id);
  let jcs: JobCardRow[] = [];
  if (deptFilter) {
    // Dept narrowing — same wipKey-grouped logic as fetchFilteredPOs. Drops
    // unrelated wipKeys but keeps every sibling JC inside a touched wipKey
    // so the production page's prev-dept-CD pills (FAB_SEW shown on FOAM
    // tab, etc.) have the data they need.  Plain departmentCode filter
    // would orphan upstream pills.
    //
    // The query references `poIds` 3 times (outer + both subqueries), so we
    // chunk inline rather than threading a triple-IN shape through
    // fetchInChunks. Each chunk substitutes the same chunk slice into all 3
    // IN clauses.
    if (poIds.length > 0) {
      const CHUNK = 100;
      const chunks: string[][] = [];
      for (let i = 0; i < poIds.length; i += CHUNK) {
        chunks.push(poIds.slice(i, i + CHUNK));
      }
      const chunkResults = await Promise.all(
        chunks.map((chunk) => {
          const ph = chunk.map(() => "?").join(",");
          // The 3rd OR clause covers the sofa PACKING merge-row case: when
          // the matching-dept JC's wipKey is "FG" (sofa Packing), include
          // *every* JC on that PO so the frontend has the upstream
          // component-branch JCs (Base / Cushion / Armrest) it needs to
          // aggregate completedDate across the merged set. Without this,
          // the wipKey IN (...FG only...) clause would strip the upstream
          // chain and the Packing tab's date columns render "—".
          // Symmetric Option-C-aware dept narrowing — see jcWhereDept in
          // fetchFilteredPOs for the rationale. Include every JC whose PO
          // is in the requested-dept's PO set OR shares the same parent
          // doc id (SO or CO) with such a PO. CO sofa cross-PO merge
          // matches via companyCOId; SO via companySOId.
          const sql = `SELECT * FROM ${jcSource} WHERE productionOrderId IN (${ph}) AND productionOrderId IN (
            SELECT po.id FROM production_orders po
            WHERE po.id IN (${ph})
              AND (po.id IN (SELECT productionOrderId FROM ${jcSource} WHERE departmentCode = ? AND productionOrderId IN (${ph}))
                   OR (po.companySOId IS NOT NULL AND po.companySOId IN (
                        SELECT po2.companySOId FROM production_orders po2
                        JOIN ${jcSource} jc2 ON jc2.productionOrderId = po2.id
                        WHERE jc2.departmentCode = ? AND po2.companySOId IS NOT NULL AND po2.id IN (${ph})))
                   OR (po.companyCOId IS NOT NULL AND po.companyCOId IN (
                        SELECT po3.companyCOId FROM production_orders po3
                        JOIN ${jcSource} jc3 ON jc3.productionOrderId = po3.id
                        WHERE jc3.departmentCode = ? AND po3.companyCOId IS NOT NULL AND po3.id IN (${ph})))))`;
          return db
            .prepare(sql)
            .bind(
              ...chunk, ...chunk, deptFilter, ...chunk,
              deptFilter, ...chunk, deptFilter, ...chunk,
            )
            .all<JobCardRow>();
        }),
      );
      for (const r of chunkResults) {
        if (r.results) jcs.push(...r.results);
      }
    }
  } else {
    jcs = await fetchInChunks<JobCardRow>(
      db,
      (placeholders) =>
        `SELECT * FROM ${jcSource} WHERE productionOrderId IN (${placeholders})`,
      poIds,
    );
  }

  // Minimal path: skip piece_pics entirely.
  if (minimal) {
    const jcByPoId = groupJobCardsByPoId(jcs);
    return {
      data: posRows.map((p) =>
        rowToMinimalPO(p, jcs, new Map(), leadTimeMap, bomByProductCode, siblingsByGroupKey, baseModelByProductCode, deptFilter, null, jcByPoId),
      ),
      total,
    };
  }

  // piece_pics: bind chunks of 100 PO ids and use a sub-select on job_cards
  // so each round-trip can sweep all piece_pics for ~hundreds of JCs instead
  // of one prepared statement per 100 JC ids. The previous JC-id-bound shape
  // expanded to ~35 chunks for a 200-PO / ~3500-JC page (the bulk of the
  // 16s/44-query overview path); this collapses that to ceil(POs/100) chunks
  // — typically 2 for an active-status slice — without changing the result
  // set the JC-id-bound query produced.
  let pics: PiecePicRow[] = [];
  if (jcs.length > 0 && poIds.length > 0) {
    pics = await fetchInChunks<PiecePicRow>(
      db,
      (placeholders) =>
        `SELECT * FROM piece_pics WHERE jobCardId IN (SELECT id FROM ${jcSource} WHERE productionOrderId IN (${placeholders}))`,
      poIds,
    );
  }

  return {
    // Tier B B1 (2026-05-21) — batched O(N+M).
    data: rowsToPOsBatch(posRows, jcs, pics, leadTimeMap),
    total,
  };
}

export async function fetchPO(
  db: D1Database,
  id: string,
): Promise<ProductionOrderOut | null> {
  const po = await db
    .prepare("SELECT * FROM production_orders WHERE id = ?")
    .bind(id)
    .first<ProductionOrderRow>();
  if (!po) return null;
  const jcs = await db
    .prepare("SELECT * FROM job_cards WHERE productionOrderId = ?")
    .bind(id)
    .all<JobCardRow>();
  const jcIds = (jcs.results ?? []).map((j) => j.id);
  let pics: PiecePicRow[] = [];
  if (jcIds.length > 0) {
    const placeholders = jcIds.map(() => "?").join(",");
    const picsRes = await db
      .prepare(`SELECT * FROM piece_pics WHERE jobCardId IN (${placeholders})`)
      .bind(...jcIds)
      .all<PiecePicRow>();
    pics = picsRes.results ?? [];
  }
  // Same per-request leadtime map as the list endpoints — keeps
  // expectedDueDate consistent on single-PO fetches.
  const leadTimeMap = await loadLeadTimes(db).catch(() => null);
  return rowToPO(po, jcs.results ?? [], pics, leadTimeMap);
}

// Cache-bypassing single-PO read in the SAME minimal shape the list endpoint
// returns (rowToMinimalPO). Reads the ONE production order + its job_cards
// DIRECTLY from the DB — no KV, no production_orders_list_snapshot, no
// serve-stale path — so a freshly-written PIC / completion can be shown
// deterministically right after the write (the list's serve-stale snapshot can
// hand back the pre-write row for the ~1-3 min rebuild window, which is the
// 8-times-patched "flicker"). Mirrors the minimal branch of fetchFilteredPOs
// (leadTime + BOM + sofa-sibling preloads → rowToMinimalPO + fetchPiecesDoneByJc),
// scoped to this single PO. deptFilter is threaded through so non-active-dept
// JCs render in the SAME slim shape the dept tab's list payload uses.
export async function fetchFreshMinimalPO(
  db: D1Database,
  orgId: string,
  id: string,
  deptFilter: string | null,
): Promise<MinimalPOOut | null> {
  const po = await db
    .prepare("SELECT * FROM production_orders WHERE orgId = ? AND id = ?")
    .bind(orgId, id)
    .first<ProductionOrderRow>();
  if (!po) return null;
  // All JCs for this one PO. A single PO has at most a few dozen JCs, so the
  // list's dept-narrow EXISTS gymnastics (a payload-size optimization for the
  // ~9k-row whole-list scan) is unnecessary here — load them all and let
  // rowToMinimalPO + the deptFilter slim-shape handle presentation. This keeps
  // the prev/next-dept date columns populated exactly like the list path.
  const jcs = await db
    .prepare("SELECT * FROM job_cards WHERE orgId = ? AND productionOrderId = ?")
    .bind(orgId, id)
    .all<JobCardRow>();
  const jcRows = jcs.results ?? [];
  // Same three preloads the minimal list path runs, fired in parallel. BOM +
  // sofa-siblings drive FAB_CUT fabricUsageMeters / cross-PO sums; leadTime
  // drives expectedDueDate. Fail-soft to null (→ rowToMinimalPO treats as
  // "no signal"), identical to the list's .catch(() => null) on leadTime.
  const [leadTimeMap, bomByProductCode, siblingsIdx] = await Promise.all([
    loadLeadTimes(db).catch(() => null),
    fetchBomWipComponentsByCode(db).catch(() => null),
    fetchSofaSiblingsByGroupKey(db, orgId).catch(() => null),
  ]);
  const siblingsByGroupKey = siblingsIdx?.byGroupKey ?? null;
  const baseModelByProductCode = siblingsIdx?.baseModelByProductCode ?? null;
  const piecesDoneByJc = await fetchPiecesDoneByJc(
    db,
    orgId,
    jcRows.map((j) => j.id),
  );
  return rowToMinimalPO(
    po,
    jcRows,
    piecesDoneByJc,
    leadTimeMap,
    bomByProductCode,
    siblingsByGroupKey,
    baseModelByProductCode,
    deptFilter,
  );
}

// Ensure piece_pics rows exist for a job card. Creates wipQty (or 1) slots on
// demand and returns the ordered array. Mirrors the in-memory ensurePiecePics
// semantics, but persists to D1 so subsequent scans find the same slots.
// Runtime self-apply for the per-PIECE rack column (mig 0192). A migration file
// alone is INERT on prod (deploys do NOT replay migrations-postgres/*.sql) — the
// column reaches prod only via this ADD COLUMN IF NOT EXISTS, awaited inside
// ensurePiecePicsForJc before any piece_pics row is created/read. Memoised so
// the DDL runs at most once per worker isolate.
export let piecePicsRackingColumnEnsured = false;
export async function ensurePiecePicsRackingColumn(db: D1Database): Promise<void> {
  if (piecePicsRackingColumnEnsured) return;

  try {
    await db
      .prepare(
        "ALTER TABLE piece_pics ADD COLUMN IF NOT EXISTS racking_number TEXT",
      )
      .run();
  } catch {
    // ignore — column may already exist or DDL transiently rejected
  }
  piecePicsRackingColumnEnsured = true;
}

// co_status_changes — the Consignment Order status audit log (migration 0104).
// Migrations are INERT on deploy, and unlike so_status_changes (seeded in the
// initial schema) this table has NO runtime self-apply — so on prod it simply
// never existed. Every CO cascade below writes to it inside a db.batch()
// alongside the CO status UPDATE, so a missing table failed the WHOLE batch and
// the swallowed error left COs stuck (never auto-advancing to READY_TO_SHIP),
// and GET /api/consignment-orders/status-changes 500'd with
// relation "co_status_changes" does not exist (found on prod 2026-08-01).
// Create it lazily (idempotent) before any read or write touches it. Snake_case
// columns matching the migration + the cascade INSERTs; org_id defaults so the
// writers (which don't set it) still satisfy NOT NULL. FK omitted so the DDL
// can never fail on a schema quirk — the audit log doesn't need it.
export let coStatusChangesTableEnsured = false;
export async function ensureCoStatusChangesTable(db: D1Database): Promise<void> {
  if (coStatusChangesTableEnsured) return;

  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS co_status_changes (
           id           TEXT PRIMARY KEY,
           co_id        TEXT,
           from_status  TEXT,
           to_status    TEXT,
           changed_by   TEXT,
           timestamp    TEXT NOT NULL,
           notes        TEXT,
           auto_actions TEXT,
           org_id       TEXT NOT NULL DEFAULT 'hookka'
         )`,
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_co_status_changes_co_id ON co_status_changes(co_id)",
      )
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_co_status_changes_timestamp ON co_status_changes(timestamp)",
      )
      .run();
  } catch {
    // ignore — table may already exist or DDL transiently rejected; callers
    // read-guard so a still-missing table degrades to an empty list, never 500.
  }
  coStatusChangesTableEnsured = true;
}

export async function ensurePiecePicsForJc(
  db: D1Database,
  jc: JobCardRow,
): Promise<PiecePicRow[]> {
  await ensurePiecePicsRackingColumn(db);
  const existing = await db
    .prepare("SELECT * FROM piece_pics WHERE jobCardId = ? ORDER BY pieceNo")
    .bind(jc.id)
    .all<PiecePicRow>();
  const rows = existing.results ?? [];
  if (rows.length > 0) return rows;
  const slots = Math.max(1, Math.floor(jc.wipQty || 1));
  const inserts: D1PreparedStatement[] = [];
  for (let i = 1; i <= slots; i++) {
    inserts.push(
      db
        .prepare(
          `INSERT INTO piece_pics
             (jobCardId, pieceNo, pic1Id, pic1Name, pic2Id, pic2Name,
              completedAt, lastScanAt, boundStickerKey)
           VALUES (?, ?, NULL, '', NULL, '', NULL, NULL, NULL)
           ON CONFLICT DO NOTHING`,
        )
        .bind(jc.id, i),
    );
  }
  if (inserts.length > 0) {
    // Two first scans of a card both see no slots and both insert. The loser
    // hits piece_pics_jc_piece_uniq; DO NOTHING lets it read the winner's rows
    // instead of a 500 (BUG-2026-12-02-704).
    await db.batch(inserts);
  }
  const refreshed = await db
    .prepare("SELECT * FROM piece_pics WHERE jobCardId = ? ORDER BY pieceNo")
    .bind(jc.id)
    .all<PiecePicRow>();
  const rows2 = refreshed.results ?? [];
  // DO NOTHING has no target, so it also swallows a primary-key clash (a
  // stale id sequence). Fail loudly then, instead of scanning against no slots.
  if (rows2.length === 0) {
    throw new Error(`piece_pics slots were not created for job card ${jc.id}`);
  }
  return rows2;
}

// Month-based SOH counter.
export async function nextSOHNumber(db: D1Database): Promise<string> {
  const now = new Date();
  const yymmMy = mytYymm(now);
  const yy = yymmMy.slice(0, 2);
  const mm = yymmMy.slice(2);
  const prefix = `SOH-${yy}${mm}-`;
  const res = await db
    .prepare(
      "SELECT companySOId FROM sales_orders WHERE companySOId LIKE ? ORDER BY companySOId DESC LIMIT 1",
    )
    .bind(`${prefix}%`)
    .first<{ companySOId: string }>();
  const seq = res?.companySOId
    ? Number(res.companySOId.split("-").pop()) + 1
    : 1;
  return `${prefix}${String(seq).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// FIX A — the last stage clears the PO's upstream rows, not just its own.
//
// Until now the WIP→FG subtract (Plan B, BUG-2026-04-30-003) took only the
// UPHOLSTERY cards' OWN `wipLabel` rows down, and the branch-terminal consume
// above it reached exactly one card per BOM branch. Anything further upstream
// that nobody ever collected — the floor skipping a stage, or a chain that
// simply has no card between the producer and the last stage — kept its
// +wipQty in `wip_items` forever, on goods that shipped months ago.
//
// `settlePoTerminalWip` is the whole WIP→FG boundary in one place:
//   • the last stage is STRUCTURAL (`wipTerminalCards`) — read off the job
//     cards' own (wipKey, sequence) shape, never a department name, so a
//     department added to the BOM tomorrow settles like every other stage
//     instead of quietly accruing;
//   • the last stage's own rows come off (the original Plan B subtract);
//   • every upstream row this PO left standing comes off too
//     (`poOrphanedUpstream`).
//
// It CANNOT double-decrement what the branch-terminal consume just took:
// `poOrphanedUpstream` treats a card whose chain-terminal is done as already
// collected and excludes it, which is precisely the set that consume targets.
// And it only ever subtracts work the floor actually REPORTED FINISHED, so it
// can never manufacture a negative row on its own.
// ---------------------------------------------------------------------------
export function settlePoTerminalWip(
  poRow: ProductionOrderRow,
  allJcRows: JobCardRow[],
  /**
   * The card whose transition triggered this, and what it was before.
   *
   * Without them the only condition is "is the terminal done", which is TRUE
   * for every later completion on the same order — so the settle ran again on
   * each one, draining the terminal rows and the orphaned upstream another
   * time. Measured on production 2026-09-06: 779 orders have an upstream card
   * finishing AFTER the terminal, worth **2,109 extra settles**. That is the
   * shape of the large negatives (`8" Divan- 5FT` at -446 against an expected
   * 4) — a shared label drained once per catch-up, forever.
   *
   * It is the skip workflow that creates them: complete UPHOLSTERY first, then
   * tick the FRAMING nobody recorded, and the second tick settles the whole
   * order a second time.
   *
   * Optional so the historical callers that pass neither keep the old
   * behaviour rather than silently changing meaning; every live call site
   * passes both.
   */
  trigger?: { jcRow: JobCardRow; prevStatus: string | null },
): WipMove[] {
  if (!isWipTerminalDone(poRow, allJcRows)) return [];
  if (trigger) {
    // Only the transition that MAKES the terminal done may settle. Reading the
    // cards as they stood BEFORE this change is the same technique
    // `unsettlePoTerminalWip` already uses to decide whether a revert is the
    // one that breaks terminal-done — the two are now exact mirrors.
    const asBefore = allJcRows.map((j) =>
      j.id === trigger.jcRow.id
        ? { ...j, status: trigger.prevStatus ?? j.status }
        : j,
    );
    if (isWipTerminalDone(poRow, asBefore)) return []; // already settled earlier
  }
  const moves: WipMove[] = [];
  for (const terminal of wipTerminalCards(poRow, allJcRows)) {
    if (!terminal.wipLabel) continue;
    const subQty = terminal.wipQty || poRow.quantity || 1;
    moves.push({ kind: "add", code: terminal.wipLabel, qty: -subQty });
  }
  for (const orphan of poOrphanedUpstream(poRow, allJcRows)) {
    if (!orphan.label) continue;
    moves.push({ kind: "add", code: orphan.label, qty: -orphan.qty });
  }
  return moves;
}

// ---------------------------------------------------------------------------
// The exact inverse, for the rollback branch. A last stage stepped back out of
// COMPLETED means the goods are WIP again, so everything the settle took has
// to go back — otherwise a complete → revert → complete round trip subtracts
// the same upstream twice and drives the row negative.
//
// The card statuses are read as they were BEFORE the revert (the reverting card
// forced back to `prevStatus`), because that is the state the settle ran
// against; reading the post-revert state would refund rows the settle never
// touched.
// ---------------------------------------------------------------------------
export function unsettlePoTerminalWip(
  poRow: ProductionOrderRow,
  jcRow: JobCardRow,
  allJcRows: JobCardRow[],
  prevStatus: string | null,
): WipMove[] {
  const asBefore = allJcRows.map((j) =>
    j.id === jcRow.id ? { ...j, status: prevStatus ?? j.status } : j,
  );
  // Only the revert that actually BREAKS the terminal-done state undoes the
  // settle. Reverting some upstream card on an already-finished PO must not
  // hand back rows the settle correctly took months ago.
  if (!wipTerminalCards(poRow, asBefore).some((t) => t.id === jcRow.id)) return [];
  if (!isWipTerminalDone(poRow, asBefore)) return [];
  if (isWipTerminalDone(poRow, allJcRows)) return [];
  const moves: WipMove[] = [];
  for (const terminal of wipTerminalCards(poRow, asBefore)) {
    if (!terminal.wipLabel) continue;
    const addQty = terminal.wipQty || poRow.quantity || 1;
    moves.push({ kind: "add", code: terminal.wipLabel, qty: addQty });
  }
  for (const orphan of poOrphanedUpstream(poRow, asBefore)) {
    if (!orphan.label) continue;
    moves.push({ kind: "add", code: orphan.label, qty: orphan.qty });
  }
  return moves;
}

type FabricCard = Pick<JobCardRow, "id" | "productionOrderId" | "departmentCode" | "wipKey" | "wipLabel" | "wipQty"> &
  Pick<ProductionOrderRow, "companySOId" | "companyCOId" | "fabricCode">;
/** What a Fab Sew card's stock move looks up outside its own order. */
type FabricCards = {
  /** Product code -> base model of its newest BOM template. */
  baseModels: Map<string, string | null>;
  /** Fab Cut cards the orders may draw from. */
  cuts: FabricCard[];
  /** Fab Sew cards already done, of the orders and their sofa sets. */
  sewn: FabricCard[];
};

// SOFA cuts merge across the orders of one SO. CO-side ids stand in when the SO
// ids are NULL, or a CO sofa's sewing could not find its merged cut.
const parentDocKey = (po: ProductionOrderRow): string =>
  po.companySOId || po.salesOrderId || po.companyCOId || po.consignmentOrderId || "";

/** Keys a merged cut may carry: per order (BF / ACC), then per SO / CO (SOFA). */
function mergedCutKeys(po: ProductionOrderRow, baseModels: FabricCards["baseModels"]): string[] {
  const baseModel = baseModels.get(po.productCode ?? "") || po.productCode || "";
  return [po.id, parentDocKey(po)].filter(Boolean).map((doc) => `${doc}::${baseModel}::${po.fabricCode || ""}::FAB_CUT`);
}

/** `orders` are those with a Fab Sew card to post. */
async function loadFabricCards(db: D1Database, orders: ProductionOrderRow[]): Promise<FabricCards> {
  const fabric: FabricCards = { baseModels: new Map(), cuts: [], sewn: [] };
  if (orders.length === 0) return fabric;
  const codes = [...new Set(orders.map((po) => po.productCode ?? ""))];
  const templates = await db
    .prepare(
      `SELECT productCode, baseModel FROM bom_templates
        WHERE productCode IN (${marks(codes)}) ORDER BY effectiveFrom DESC`,
    )
    .bind(...codes)
    .all<{ productCode: string; baseModel: string | null }>();
  for (const { productCode, baseModel } of templates.results ?? []) {
    if (!fabric.baseModels.has(productCode)) fabric.baseModels.set(productCode, baseModel);
  }
  const keys = [...new Set(orders.flatMap((po) => mergedCutKeys(po, fabric.baseModels)))];
  const ids = [...new Set(orders.map((po) => po.id))];
  const docs = [...new Set(orders.flatMap((po) => [parentDocKey(po), po.companySOId || po.companyCOId || ""]))].filter(Boolean);
  const inDocs = docs.length > 0 ? `OR po.companySOId IN (${marks(docs)}) OR po.companyCOId IN (${marks(docs)})` : "";
  const select = `SELECT jc.id, jc.productionOrderId, jc.departmentCode, jc.wipKey, jc.wipLabel, jc.wipQty,
                         po.companySOId, po.companyCOId, po.fabricCode
                    FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId`;
  // Past Hyperdrive's cache: which sewing is done was just changed by this save.
  const cards = await freshAll<FabricCard>(
    db,
    db
      .prepare(
        `${select} WHERE jc.departmentCode = 'FAB_CUT' AND jc.wipKey IN (${marks(keys)})
         UNION ALL
         ${select} WHERE (po.id IN (${marks(ids)}) ${inDocs})
            AND (jc.departmentCode = 'FAB_CUT'
                 OR (jc.departmentCode = 'FAB_SEW' AND jc.status IN ('COMPLETED', 'TRANSFERRED')))`,
      )
      .bind(...keys, ...ids, ...docs, ...docs),
  );
  for (const card of cards) {
    (card.departmentCode === "FAB_CUT" ? fabric.cuts : fabric.sewn).push(card);
  }
  return fabric;
}

const isFabSew = (card: JobCardRow): boolean => (card.departmentCode || "").toUpperCase() === "FAB_SEW";

/** The done Fab Sew cards as they were before `later`, cards saved since. */
function sewnBefore(later: SavingCard[], sewn: FabricCard[]): FabricCard[] {
  const changed = later.filter(({ change }) => isFabSew(change.jcRow));
  const ids = new Set(changed.map(({ change }) => change.jcRow.id));
  const undone = changed.filter(({ change }) => SEQUENCE_DONE.has(change.jcRow.status));
  return [
    ...sewn.filter(({ id }) => !ids.has(id)),
    ...undone.map(({ existing: { companySOId, companyCOId, fabricCode }, change }) => ({
      ...change.jcRow,
      companySOId,
      companyCOId,
      fabricCode,
    })),
  ];
}

/** Is another Fab Sew card of this one's merged cut already done? The set takes
 *  the cut once. Per order (BF / ACC), or per SO / CO and fabric (SOFA). */
function cutAlreadyTaken(po: ProductionOrderRow, card: JobCardRow, { sewn }: FabricCards): boolean {
  const others = sewn.filter((sew) => sew.id !== card.id);
  if (po.itemCategory !== "SOFA") return others.some((sew) => sew.productionOrderId === card.productionOrderId);
  const docKey = po.companySOId || po.companyCOId || "";
  return others.some(
    (sew) =>
      docKey !== "" &&
      (sew.companySOId === docKey || sew.companyCOId === docKey) &&
      sew.fabricCode === (po.fabricCode ?? ""),
  );
}

// ---------------------------------------------------------------------------
// resolveUpstreamWip — which wip_items row does THIS job card draw from?
//
// One answer, three callers: the forward consume, the refund when a completed
// card is reverted, and the refund when a started-but-never-completed card is
// put back to WAITING.
//
// It used to be written out twice, and the two copies were not the same. The
// consume had four ways to find a merged FAB_CUT row (constructed wipKey, any
// FC on the PO, a walk across sibling POs of the same SO/CO); the refund had
// one. So a FAB_SEW card whose upstream was found by a fallback consumed a row
// the revert could never find, and the row stayed down forever — the exact
// asymmetry that BUG-CLASSES calls "fixed in the copy in front of the author".
// Extracting it is the fix: there is now no second copy to drift.
//
// Returns the label and the quantity read off the SAME card, because a consume
// that takes N must be handed back N.
// ---------------------------------------------------------------------------
function resolveUpstreamWip(
  poRow: ProductionOrderRow,
  jcRow: JobCardRow,
  allJcRows: JobCardRow[],
  deptUpper: string,
  fabric: FabricCards,
): { label: string | null; wipQty: number | null; side: { label: string; qty: number }[] } {
  let upstreamLabel: string | null = null;
  // What the UPSTREAM card put into that row. The producer-add below binds
  // the producing card's own `wipQty`, so a set-level consume has to take
  // that same number back out — see the merged-FC branch further down, where
  // a hardcoded 1 left `wipQty − 1` behind on every merged card that cuts
  // more than one piece. Always read off the same card the label came from,
  // so the two can never describe different cards.
  let upstreamWipQty: number | null = null;
  // A side-start step feeding this card next to its main-line upstream: Foam
  // Bonding takes the webbed frame AND the cut foam (branch-upstream.ts). Each
  // gives up exactly what its own completion put in.
  const side: { label: string; qty: number }[] = [];
  if (jcRow.wipKey) {
    for (const up of directUpstreamInBranch(jcRow, allJcRows)) {
      if (!up.wipLabel) continue;
      if (isSideStart(up)) {
        side.push({ label: up.wipLabel, qty: up.wipQty || poRow.quantity || 1 });
      } else {
        upstreamLabel = up.wipLabel;
        upstreamWipQty = up.wipQty ?? null;
      }
    }
  }
  // Option C fallback: FAB_SEW's upstream FC is no longer per-piece on
  // the same PO — it's the merged FC JC. Two wipKey shapes depending on
  // category:
  //   SOFA   → `{companySOId}::{baseModel}::{fabric}::FAB_CUT` (cross-PO
  //            merge across same SO).
  //   BF/ACC → `{productionOrderId}::{baseModel}::{fabric}::FAB_CUT`
  //            (per-PO merge inside one set's POs).
  //
  // Try both shapes; whichever matches a real FC JC wins. Falling back
  // to a plain "any FC JC on this PO" lookup catches the BF case where
  // the bom_templates baseModel doesn't match the productCode prefix
  // exactly (legacy BOMs sometimes use different baseModel strings).
  if (!upstreamLabel && deptUpper === "FAB_SEW") {
    const docKey = parentDocKey(poRow);
    const has = (cut: FabricCard) => !!cut.wipLabel;
    const merged =
      mergedCutKeys(poRow, fabric.baseModels)
        .map((key) => fabric.cuts.find((cut) => cut.wipKey === key))
        .find((cut) => cut && has(cut)) ??
      // Last-resort fallback: any FC JC on this PO. Catches the BF case
      // where the constructed wipKey above doesn't match (legacy baseModel
      // mismatch). Safe because Option C guarantees at most one FC JC
      // per PO.
      fabric.cuts.find((cut) => cut.productionOrderId === jcRow.productionOrderId && has(cut)) ??
      // For SOFA cross-PO: when this SEW row is on a sibling PO of a
      // merged sofa group, the FC JC may live on the anchor PO (different
      // productionOrderId). Walk same-(SO|CO) siblings.
      fabric.cuts.find((cut) => docKey && (cut.companySOId === docKey || cut.companyCOId === docKey) && has(cut));
    upstreamLabel = merged?.wipLabel ?? null;
    upstreamWipQty = merged?.wipQty ?? null;
  }
  return { label: upstreamLabel, wipQty: upstreamWipQty, side };
}

// ---------------------------------------------------------------------------
// WIP inventory — mirror of the in-memory applyWipInventoryChange().
// Writes directly to wip_items (code-keyed).
//
// UPHOLSTERY special case: UPHOLSTERY is the terminal WIP dept — once it
// completes, the WIP chain is finished and the piece becomes FG. We therefore
// DO NOT create / bump a new wip_items row for UPH (there's no physical
// "upholstered WIP" sitting on a shelf — it's a finished product). Instead we
// consume (zero out) every earlier-dept wip_items row in the same wipKey
// chain so the WIP board stops showing the intermediate Divan / HB / Cushion
// stock that was upstream of this UPH.
//
// FG stock is NOT written from here — it's derived at render time by
// deriveFGStock() in src/pages/inventory/index.tsx, which counts POs where
// every UPH job_card is completed. So the cascade is:
//   earlier depts COMPLETED → wip_items row added (stock accumulates)
//   UPH COMPLETED → wip_items rows for THIS wipKey zeroed out
//                   → deriveFGStock() now sees PO.jobCards[UPH].allCompleted
//                     and surfaces an FG row
// ---------------------------------------------------------------------------
/** scan-bulk saves many cards in one transaction: Fab Sew cards it completed
 *  before this one are not in the table as done yet, so cutAlreadyTaken
 *  cannot see them. Read those cards once and count them as sewn. */
async function addAlsoDoneSewn(db: D1Database, fabric: FabricCards, ids: string[], selfId: string): Promise<void> {
  const want = [...new Set(ids.filter((id) => id !== selfId && !fabric.sewn.some((sew) => sew.id === id)))];
  if (want.length === 0) return;
  const rows = await db
    .prepare(
      `SELECT jc.id, jc.productionOrderId, jc.departmentCode, jc.wipKey, jc.wipLabel, jc.wipQty,
              po.companySOId, po.companyCOId, po.fabricCode
         FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
        WHERE jc.id IN (${marks(want)})`,
    )
    .bind(...want)
    .all<FabricCard>();
  fabric.sewn.push(...(rows.results ?? []));
}

export async function applyWipInventoryChange(
  db: D1Database,
  poRow: ProductionOrderRow,
  jcRow: JobCardRow,
  newStatus: string,
  allJcRows: JobCardRow[],
  prevStatus: string | null = null,
  options: { orgId?: string; source?: string; writtenAt?: number | null } = {},
): Promise<void> {
  await applyCardWipChange(db, poRow, jcRow, newStatus, allJcRows, prevStatus, options);
  // Every completion path ends here, so an extra piece of a production order
  // enters (or leaves) spare WIP here, whichever path finished it.
  if (poRow.isStock || (poRow as { is_stock?: unknown }).is_stock) {
    await syncStockPiece(db, options.orgId ?? DEFAULT_ORG_ID, jcRow.id);
  }
}

/** `alsoDone`: Fab Sew cards that complete in the same transaction before this
 *  one and are not in the table as done yet (lib/scan-bulk.ts). */
export async function applyCardWipChange(
  db: D1Database,
  poRow: ProductionOrderRow,
  jcRow: JobCardRow,
  newStatus: string,
  allJcRows: JobCardRow[],
  prevStatus: string | null,
  options: { orgId?: string; source?: string; writtenAt?: number | null; alsoDone?: string[] },
): Promise<void> {
  // BUG-2026-04-27-005: a PATCH that re-sends the same status (e.g. duplicate
  // form submit, refresh + retry, two operators racing the same JC) used to
  // fire the cascade twice — once per PATCH — doubling every consume and
  // every producer-add. Short-circuit when the status didn't actually change.
  if (prevStatus !== null && prevStatus === newStatus) return;

  // Callers that pass options.orgId opt into the guard. Callers without
  // orgId (legacy code paths we haven't audited yet, plus the unit tests)
  // skip the guard and behave like before. Once every caller is updated
  // we can flip this to require orgId.
  let overtaken = false;
  if (options.orgId) {
    const claimed = await claimWipTransitions(
      db,
      [{ jcId: jcRow.id, from: prevStatus, to: newStatus, writtenAt: options.writtenAt ?? null }],
      options,
    );
    // This exact event was the last thing we applied to this card (or a
    // concurrent caller just claimed it). Side effects already applied —
    // skip to keep wip_items balanced.
    if (!claimed.has(jcRow.id)) return;
    overtaken = claimed.get(jcRow.id) ?? false;
  }
  const fabric = await loadFabricCards(db, isFabSew(jcRow) ? [poRow] : []);
  if (options.alsoDone?.length && isFabSew(jcRow)) {
    await addAlsoDoneSewn(db, fabric, options.alsoDone, jcRow.id);
  }
  const moves = await planWipMoves(db, poRow, jcRow, newStatus, allJcRows, prevStatus, fabric);
  for (const move of overtaken ? moves.map(onlyIfThere) : moves) await writeWipMove(db, move);
}

/** One change to a wip_items row. */
export type WipMove =
  /** Add to (or, negative, take from) a row that is there. */
  | { kind: "add"; code: string; qty: number }
  /** `take`: a later step draws from the row. `make`: a step's own output.
   *  Both create a missing row. */
  | { kind: "take" | "make"; code: string; qty: number; type: string; product: string; dept: string }
  | { kind: "empty"; code: string }
  /** Take what is there, never below zero. */
  | { kind: "draw"; code: string; qty: number };

type AddingMove = Extract<WipMove, { kind: "add" | "take" | "make" }>;
const isAdding = (move: WipMove): move is AddingMove => move.kind !== "empty" && move.kind !== "draw";
/** For a card moved on by someone else before this was posted: their move took
 *  nothing from a row that is not there, so this one must not create it. */
const onlyIfThere = (move: WipMove): WipMove =>
  isAdding(move) ? { kind: "add", code: move.code, qty: move.qty } : move;

async function writeWipMove(db: D1Database, move: WipMove): Promise<void> {
  switch (move.kind) {
    case "add":
      await db
        .prepare("UPDATE wip_items SET stockQty = stockQty + ? WHERE code = ?")
        .bind(move.qty, move.code)
        .run();
      return;
    // BUG-2026-04-30-001: SELECT-then-(UPDATE-or-INSERT) raced under
    // concurrent PATCHes for the same wipKey — both legs saw "no row"
    // and both INSERTed, producing duplicate codes (329 dup-groups
    // accumulated by 2026-04-30). Migration 0100 added
    // UNIQUE(org_id, code); these are the matching atomic upserts.
    case "take":
      await db
        .prepare(
          `INSERT INTO wip_items (id, code, type, relatedProduct, deptStatus, stockQty, status)
           VALUES (?, ?, ?, ?, ?, ?, 'PENDING')
           ON CONFLICT (org_id, code) DO UPDATE SET
             stockQty = wip_items.stockQty + EXCLUDED.stockQty`,
        )
        .bind(newWipItemId(), move.code, move.type, move.product, move.dept, move.qty)
        .run();
      return;
    case "make":
      await db
        .prepare(
          `INSERT INTO wip_items (id, code, type, relatedProduct, deptStatus, stockQty, status)
           VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED')
           ON CONFLICT (org_id, code) DO UPDATE SET
             stockQty = wip_items.stockQty + EXCLUDED.stockQty,
             deptStatus = EXCLUDED.deptStatus,
             status = 'COMPLETED'`,
        )
        .bind(newWipItemId(), move.code, move.type, move.product, move.dept, move.qty)
        .run();
      return;
    case "empty":
      await db
        .prepare("UPDATE wip_items SET stockQty = 0, status = 'IN_PRODUCTION' WHERE code = ?")
        .bind(move.code)
        .run();
      return;
    case "draw":
      // Atomic conditional UPDATE — was previously SELECT-then-UPDATE,
      // which raced under concurrent WAITING→IN_PROGRESS PATCHes for the
      // same upstream wipLabel (both reads see the pre-decrement stockQty,
      // both writes commit, one decrement is lost).
      await db
        .prepare(
          `UPDATE wip_items
              SET stockQty = GREATEST(0, stockQty - ?),
                  status = CASE
                    WHEN GREATEST(0, stockQty - ?) = 0 THEN 'IN_PRODUCTION'
                    ELSE 'COMPLETED'
                  END
            WHERE code = ?
              AND stockQty > 0`,
        )
        .bind(move.qty, move.qty, move.code)
        .run();
      return;
    default: {
      const unknown: never = move;
      throw new Error(`Unknown WIP move ${JSON.stringify(unknown)}`);
    }
  }
}

const newWipItemId = (): string => `wip-dyn-${crypto.randomUUID().slice(0, 8)}`;

/**
 * Write the moves of many cards in one transaction, one row per code. Same
 * result as writing them in order: each only adds to stockQty, a missing row
 * appears at the first take / make, and only a make sets deptStatus / status.
 */
async function writeWipMoves(db: D1Database, moves: AddingMove[]): Promise<void> {
  const adds = new Map<string, number>();
  const upserts = new Map<string, { type: string; product: string; dept: string; qty: number; made: boolean }>();
  for (const move of moves) {
    const row = upserts.get(move.code);
    if (row) {
      row.qty += move.qty;
      if (move.kind === "make") Object.assign(row, { dept: move.dept, made: true });
    } else if (move.kind === "add") {
      adds.set(move.code, (adds.get(move.code) ?? 0) + move.qty);
    } else {
      const { type, product, dept, qty } = move;
      upserts.set(move.code, { type, product, dept, qty, made: move.kind === "make" });
    }
  }
  // Sorted so the INSERT takes its rows in one order. Postgres does not promise
  // that for UPDATE ... FROM (VALUES).
  const byCode = ([a]: [string, unknown], [b]: [string, unknown]) => a.localeCompare(b);
  const addRows = [...adds].sort(byCode);
  const upsertRows = [...upserts]
    .sort(byCode)
    .map(([code, r]) => [newWipItemId(), code, r.type, r.product, r.dept, r.qty, r.made ? "COMPLETED" : "PENDING"]);
  const statements: D1PreparedStatement[] = [];
  if (addRows.length > 0) {
    statements.push(
      db
        .prepare(
          `UPDATE wip_items SET stockQty = stockQty + CAST(v.column2 AS INTEGER)
             FROM (VALUES ${tuples(addRows)}) AS v
            WHERE wip_items.code = v.column1`,
        )
        .bind(...addRows.flat()),
    );
  }
  if (upsertRows.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO wip_items (id, code, type, relatedProduct, deptStatus, stockQty, status)
           VALUES ${tuples(upsertRows)}
           ON CONFLICT (org_id, code) DO UPDATE SET
             stockQty = wip_items.stockQty + EXCLUDED.stockQty,
             deptStatus = CASE WHEN EXCLUDED.status = 'COMPLETED' THEN EXCLUDED.deptStatus ELSE wip_items.deptStatus END,
             status = CASE WHEN EXCLUDED.status = 'COMPLETED' THEN EXCLUDED.status ELSE wip_items.status END`,
        )
        .bind(...upsertRows.flat()),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}

/** `writtenAt`: when the card itself was written (CardChange), null = now. */
type WipTransition = { jcId: string; from: string | null; to: string; writtenAt: number | null };

// BUG-2026-05-12: structural fix for the FOAM 326 inflation. BUG-005 only
// catches duplicates within ONE PATCH request — it does NOT catch the same
// (jcId, fromStatus, toStatus) replayed from a backfill script, a retry
// handler, or a cross-session re-fire. Every prior WIP inflation traced
// back to one of those replay paths. Idempotency claim ticket: try to
// INSERT a row into wip_cascade_log. If we win the race (changes > 0) the
// cascade proceeds; if somebody already claimed this event we short-circuit
// and skip the side effects. Atomic, concurrent-safe, zero race window.
//
// FIX B (2026-08-08) — the ticket names an OCCURRENCE, not a transition.
//
// The key used to be (org, jc, from, to). A card completed, reverted to
// WAITING and completed again therefore collided with its own first ticket:
// the second WAITING→COMPLETED found `changes = 0` and returned early — but
// the revert's refund had already run. That swallowed re-completion is the
// single biggest source of the drift: the upstream row keeps the refund it
// was given (too HIGH) and the stage's own row never gets its producer-add
// back (too LOW, which is where the negative rows come from). 792 job cards
// on prod have been reverted and redone.
//
// The key is now (org, jc, from, to, attempt) and a replay is recognised by
// what it IS rather than assumed: an incoming (from → to) is a REPLAY only
// when the card's MOST RECENT logged transition is that very same
// (from → to) — i.e. nothing has happened to the card since we last applied
// it. Anything else is a genuine new occurrence and gets the next `attempt`.
//
// Why this cannot double-apply:
//   • For the same event to be admitted twice, the card's last logged
//     transition would have to differ from (from → to) at the second call.
//     That can only happen if some OTHER transition was logged in between —
//     which means the card genuinely moved and came back, making the second
//     call a real second occurrence.
//   • Concurrency: `attempt` is computed INSIDE the INSERT … SELECT, so two
//     racing calls for one event compute the same value and the unique index
//     on (org, jc, from, to, attempt) admits exactly one; if they serialise
//     instead, the loser's predicate sees the winner's row as the card's
//     latest transition and inserts nothing. Either way: one row, one apply.
//   • The failure the predicate CAN have is the opposite one — after a gap
//     in the log it may call a genuine event a replay and skip it. That
//     under-applies, which leaves a row too high; it can never create the
//     negative rows this change exists to stop.
//
// A bulk save claims after its last card write, so another user may have moved
// a card on, and claimed that, in between. Its rows are logged at the time the
// CARD was written, and what matters is the first entry since: a real next move
// starts from where this one ended, so the very same (from → to) there is this
// event again.
/** Claim the transitions not applied yet. Returns the ids of their cards, each
 *  with whether a later move of that card was already claimed. */
async function claimWipTransitions(
  db: D1Database,
  moved: WipTransition[],
  options: { orgId?: string; source?: string },
): Promise<Map<string, boolean>> {
  if (moved.length === 0) return new Map();
  const rows = moved.map(({ jcId, from, to, writtenAt }) => [
    options.orgId, jcId, from, to, options.source || "PATCH", writtenAt,
  ]);
  try {
    // Migrations do NOT auto-apply on deploy — `attempt` / `seq` reach prod
    // only through this runtime self-apply, and it has to be awaited BEFORE
    // the first statement that names them or the claim throws and the guard
    // silently degrades to "no guard" on every request of a cold isolate.
    // Memoized per isolate, so this is one no-op await per request.
    await ensurePendingMigrations(db);
    const claimed = await db
      .prepare(
        `INSERT INTO wip_cascade_log (org_id, job_card_id, from_status, to_status, source, applied_at, attempt)
         SELECT v.column1, v.column2, v.column3, v.column4, v.column5, v.written_at,
                (SELECT COUNT(*) FROM wip_cascade_log prior
                  WHERE prior.org_id = v.column1
                    AND prior.job_card_id = v.column2
                    AND prior.from_status IS NOT DISTINCT FROM v.column3
                    AND prior.to_status = v.column4)
           FROM (SELECT t.*, COALESCE(to_timestamp(CAST(t.column6 AS DOUBLE PRECISION)), NOW()) AS written_at
                   FROM (VALUES ${tuples(rows)}) AS t) AS v
          WHERE CASE WHEN v.column6 IS NULL THEN (
                  SELECT latest.to_status || '>' || COALESCE(latest.from_status, '~')
                    FROM wip_cascade_log latest
                   WHERE latest.org_id = v.column1
                     AND latest.job_card_id = v.column2
                   ORDER BY latest.applied_at DESC, latest.seq DESC
                   LIMIT 1
                ) ELSE (
                  SELECT next.to_status || '>' || COALESCE(next.from_status, '~')
                    FROM wip_cascade_log next
                   WHERE next.org_id = v.column1
                     AND next.job_card_id = v.column2
                     AND next.applied_at >= v.written_at
                   ORDER BY next.applied_at, next.seq
                   LIMIT 1
                ) END IS DISTINCT FROM (v.column4 || '>' || COALESCE(v.column3, '~'))
         ON CONFLICT DO NOTHING
         RETURNING job_card_id AS "jcId",
                   (SELECT COUNT(*) FROM wip_cascade_log later
                     WHERE later.org_id = wip_cascade_log.org_id
                       AND later.job_card_id = wip_cascade_log.job_card_id
                       AND later.applied_at > wip_cascade_log.applied_at) AS "laterMoves"`,
      )
      .bind(...rows.flat())
      .all<{ jcId: string; laterMoves: number }>();
    return new Map(claimed.results.map((r) => [r.jcId, r.laterMoves > 0]));
  } catch (err) {
    // If the claim insert itself fails (DB error, table missing because
    // migration hasn't landed yet), log and proceed without guard rather
    // than blocking the primary write. The cascade is still gated by
    // BUG-005 for same-request duplicates.
    console.warn("[applyWipInventoryChange] cascade-log claim failed", {
      jcIds: moved.map(({ jcId }) => jcId),
      err: err instanceof Error ? err.message : String(err),
    });
    return new Map(moved.map(({ jcId }) => [jcId, false]));
  }
}

/** What one card's transition does to wip_items. Reads, never writes. */
async function planWipMoves(
  db: D1Database,
  poRow: ProductionOrderRow,
  jcRow: JobCardRow,
  newStatus: string,
  allJcRows: JobCardRow[],
  prevStatus: string | null,
  fabric: FabricCards,
): Promise<WipMove[]> {
  const moves: WipMove[] = [];
  const deptCodeRaw = (jcRow.departmentCode || "").toUpperCase();
  // BUG-2026-04-27-016: PACKING is a metadata-only step — it only records the
  // racking_number on the PO row. It does NOT participate in the inventory
  // cascade: no producer-add for FG-level PACKING rows, no consume of UPH
  // wip_items. UPH already wrote the +qty rows (and zeroed its upstream
  // siblings); `deriveFGStock` counts the PO as FG once all UPH JCs are
  // COMPLETED; and the DO/DR flow handles dispatch from FG. The PO-level
  // current_department flip, the PO COMPLETED transition,
  // postProductionOrderCompletion (fg_units / fg_batches), postJobCardLabor,
  // cascadePoCompletionToSO, and cascadeUpholsteryToSO all run in the OUTER
  // PATCH handler (see the body.status branch around lines 1590-1726), NOT
  // here — so PACKING's progression / FG generation / SO cascades all still
  // fire on PACKING completion. This short-circuit only suppresses the
  // wip_items writes.
  const isPacking = deptCodeRaw === "PACKING";
  if (isPacking) return moves;
  // Producer wipLabel — falls back to a synthesized label when the JC was
  // created without BOM (legacy seed via createJobCards()) so the inventory
  // upsert still lands a row. Without this fallback, completing WOOD_CUT (or
  // any producer dept) on a non-BOM PO silently skipped the wip_items
  // upsert, leaving nothing in the warehouse WIP view — reported by user
  // 2026-04-26.
  const wipType = jcRow.wipType;
  const wipKey = jcRow.wipKey;
  const wipQty = jcRow.wipQty || poRow.quantity || 1;
  const wipLabel =
    jcRow.wipLabel ||
    // Synthesize: "<productCode> <wipCode> (<DEPT>)" — keeps each dept's
    // output uniquely keyed so the upsert-by-code accumulates correctly
    // and the JC-derived /api/inventory/wip view groups by dept stage.
    [
      poRow.productCode || "",
      jcRow.wipCode || wipKey || "",
      deptCodeRaw ? `(${deptCodeRaw})` : "",
    ]
      .filter((s) => s && String(s).trim().length > 0)
      .join(" ")
      .trim();
  if (!wipLabel) return moves;

  const isUpholstery = deptCodeRaw === "UPHOLSTERY";

  const shortType = wipItemType(wipType);

  // Generic upstream-consume gate — fires on IN_PROGRESS OR COMPLETED for
  // every non-UPH, non-FAB_CUT, non-WOOD_CUT dept. (PACKING is already
  // bypassed at the top of this function, see BUG-2026-04-27-016.) Date-cell
  // clicks skip IN_PROGRESS (WAITING → COMPLETED directly), which used to
  // orphan upstream stock.
  // BUG-2026-04-27-013: consume is unclamped (no MAX(0)) so a skipped /
  // out-of-order upstream dept surfaces as negative stock_qty rather
  // than being silently swallowed.
  const deptUpper = deptCodeRaw;
  const isFabCut = deptUpper === "FAB_CUT";
  // WOOD_CUT is parallel to FAB_CUT — both are raw-material entry points
  // (wood cut starts the wooden-frame chain, fabric cut starts the fabric
  // chain). Neither has an upstream wip_items to consume.
  const isWoodCut = deptUpper === "WOOD_CUT";
  // A card HOLDS upstream stock from the moment work starts on it until it is
  // put back. PAUSED belongs in that set: the rest of the file already reads it
  // as work in progress (`isInProgress` in the PO status derivation), the floor
  // uses it for "started, stopped for now", and the material is on the bench
  // either way. Leaving it out made PAUSED → IN_PROGRESS look like a fresh
  // start and consume the upstream a second time.
  //
  // Deploy note: no card is PAUSED today (measured 2026-09-06: 0 of 45,511), so
  // nothing is mid-flight across this change. A card paused under the old rule
  // and resumed under the new one would keep a consume it never made — with
  // zero such cards, that window is closed.
  // `isWipActive` — imported, not restated. The derivation that the reconcile
  // report and the WIP reset are built on has to mean the same thing by
  // "started" as the code that moves the stock, or the audit reports drift the
  // cascade never produced.
  const becomingActive = isWipActive(newStatus);
  const wasActive = isWipActive(prevStatus);

  // ---------------------------------------------------------------------
  // BUG-2026-04-27-002 — rollback branch.
  // When a JC transitions OUT of a DONE state (COMPLETED/TRANSFERRED →
  // anything else) we have to undo what the original COMPLETED transition
  // did, otherwise stock drifts on every toggle. Symmetric inverse of the
  // forward paths below:
  //   Non-UPH:   subtract wipQty from this JC's own wip_items row,
  //              refund the same qty to the upstream sibling that the
  //              forward path consumed from.
  //   UPH:       subtract wipQty from UPH's own row, refund each upstream
  //              wipKey sibling that the forward path zeroed.
  // ---------------------------------------------------------------------
  const wasDone =
    prevStatus === "COMPLETED" || prevStatus === "TRANSFERRED";
  // Widened 2026-09-06 from `wasDone && !isDone`. The forward consume fires on
  // IN_PROGRESS as well as COMPLETED, but only a COMPLETED card could ever give
  // the stock back — so a card started and then put back to WAITING kept its
  // upstream consumed with nothing to show for it, and the row stayed down
  // forever. Every step in and out of the active set is now paired.
  //
  // What is undone depends on how far the card got, which is why `wasDone`
  // still gates the parts below: only a COMPLETED card produced its own row or
  // could have settled the order.
  if (wasActive && !becomingActive) {
    const refundQty = wipQty;
    // BUG-2026-04-30-003 reverse symmetry: if the PO's last stage was fully
    // done (so `settlePoTerminalWip` had fired in the forward COMPLETED
    // branch), reverting a card of that last stage means the goods are WIP
    // again. `unsettlePoTerminalWip` re-reads the PO as it stood BEFORE this
    // revert (this card forced back to prevStatus) and adds back exactly what
    // the settle took — the last stage's own rows AND the upstream rows it
    // drained. Without the second half, a complete → revert → complete round
    // trip drains the same upstream twice and drives the row negative. It
    // runs for EVERY department because the last stage is structural, not
    // necessarily UPHOLSTERY, and it no-ops unless this very revert is what
    // breaks the terminal-done state.
    if (wasDone) {
      moves.push(...unsettlePoTerminalWip(poRow, jcRow, allJcRows, prevStatus));
    }

    // UPHOLSTERY consumes its upstream only when it COMPLETES (its consume-all
    // lives in the COMPLETED branch below, not in the becomingActive one). So a
    // UPH card that was merely started has taken nothing and there is nothing
    // to hand back.
    if (isUpholstery && !wasDone) return moves;

    if (isUpholstery) {
      // Net effect on the reverting UPH card's own label: +wipQty (added back
      // by the unsettle) − wipQty (the subtract just below) = 0 — correct,
      // this UPH is no longer producing. Sibling UPH cards that are still
      // COMPLETED keep the +wipQty: the PO is no longer finished, so their
      // output is WIP again.

      // Subtract UPH's own row.
      // BUG-2026-04-27-013: no MAX(0) clamp — symmetric with the forward
      // consume; a rollback before any completion can go negative as a
      // visibility signal.
      moves.push({ kind: "add", code: wipLabel, qty: -refundQty });
      // Refund the upstream the forward UPH-COMPLETED path consumed from.
      //
      // This used to refund EVERY upstream sibling in the wipKey, while the
      // forward consume (BUG-2026-04-27-014) only ever takes the BRANCH
      // TERMINAL of each branch — the deepest card below UPH within each
      // branchKey. Every revert therefore handed back stock to cards that were
      // never decremented, on top of `settlePoTerminalWip`'s own mirror. The
      // refund now walks the identical `branchEndsBelow` set the forward path does,
      // so the two are exact inverses and a revert cannot inflate a row.
      if (wipKey) {
        const upstreamLabels = new Set<string>();
        for (const terminal of branchEndsBelow(jcRow, allJcRows.filter((j) => j.wipLabel))) {
          if (terminal.wipLabel) upstreamLabels.add(terminal.wipLabel);
        }
        for (const label of upstreamLabels) {
          moves.push({ kind: "add", code: label, qty: refundQty });
        }
      }
      return moves;
    }

    // Non-UPH dept rollback: subtract this JC's own row first.
    // BUG-2026-04-27-013: no MAX(0) clamp — symmetric with the forward
    // consume so a "rollback before any completion" goes negative as a
    // visibility signal that something is out of order.
    //
    // Only a card that COMPLETED ever added its own row (the producer-add sits
    // in the COMPLETED branch). Taking it back from a card that was merely
    // started would invent a subtraction — the mirror image of the bug this
    // branch was widened to fix.
    if (wasDone) {
      moves.push({ kind: "add", code: wipLabel, qty: -refundQty });
    }
    // Refund the upstream sibling that the becomingActive branch consumed.
    // FAB_CUT and WOOD_CUT have no upstream so they skip the refund —
    // matches the forward path's `!isFabCut && !isWoodCut && !isUpholstery`
    // gate. Sibling lookup matches by (wipKey, branchKey) — within one
    // wipKey there can be multiple parallel BOM branches that share the
    // wipKey but never each other's upstream/downstream (BUG-2026-04-27:
    // Wood Cut completion was wrongly consuming Fab Sew stock because the
    // old wipKey-only filter pulled siblings from both branches).
    if (!isFabCut && !isWoodCut) {
      // The same resolution the forward consume uses — see resolveUpstreamWip.
      // This path used to carry its own shorter copy, which could not find the
      // merged FAB_CUT rows the consume found through its fallbacks.
      const up = resolveUpstreamWip(poRow, jcRow, allJcRows, deptUpper, fabric);
      const refundLabel = up.label;
      const refundUpstreamWipQty = up.wipQty;
      for (const s of up.side) {
        moves.push({ kind: "add", code: s.label, qty: s.qty });
      }
      if (refundLabel) {
        // Option C dedup-aware refund: forward consume only fired ONCE
        // per merge group (first DONE sibling). Refund must mirror that:
        // ONLY refund when this rollback leaves zero DONE siblings —
        // otherwise the merge group is still partly consumed and the
        // upstream stub stays.
        let actualRefund = refundQty;
        const isMergedFcUpstream = refundLabel.endsWith("(FC)");
        if (isMergedFcUpstream && deptUpper === "FAB_SEW") {
          if (cutAlreadyTaken(poRow, jcRow, fabric)) {
            // Other sibling still DONE — merge group is still consumed.
            // Don't refund (consume stays).
            actualRefund = 0;
          } else {
            // No other DONE sibling — this rollback leaves the group fully
            // un-consumed. Hand back exactly what the forward consume took:
            // the merged FC card's own wipQty, read off the same card.
            actualRefund = Math.max(1, Number(refundUpstreamWipQty ?? 1));
          }
        }
        if (actualRefund > 0) {
          moves.push({ kind: "add", code: refundLabel, qty: actualRefund });
        }
      }
    }
    return moves;
  }

  // FAB_CUT and WOOD_CUT are producer-only stages — nothing upstream to
  // consume. UPH has its own consume-all-upstream logic in the COMPLETED
  // branch below.
  //
  // BUG-2026-04-30-002 — double-consume guard. The original gate fired
  // on `becomingActive` alone, so a JC on the WAITING→IN_PROGRESS→COMPLETED
  // path entered this branch TWICE: once at IN_PROGRESS (consume fires +
  // early `return`) and again at COMPLETED (consume fires AGAIN, then
  // falls through to the producer-add). Net effect: -2 consumes + 1
  // producer = -1 leak per JC that touched both transitions, accruing
  // negative wip_items rows on the upstream sibling. Fix: skip the
  // consume when the JC was already active before this transition
  // (i.e. IN_PROGRESS→COMPLETED), but still allow the IN_PROGRESS
  // early-return so COMPLETED falls through to the producer-add below.
  if (!isFabCut && !isWoodCut && !isUpholstery && becomingActive) {
    // Per-component upstream consume — sibling lookup is now BOM-branch
    // aware (BUG-2026-04-27 fix, migration 0058). Within one wipKey
    // ("DIVAN" / "HEADBOARD" / "SOFA_*") the BOM has parallel branches
    // (e.g. BF Divan: Foam-branch wood chain || Fabric-branch fab chain)
    // that converge only at UPHOLSTERY. The previous wipKey + sequence
    // heuristic flattened them into one chain and a Wood Cut completion
    // wrongly consumed Fab Sew stock (Wei Siang report 2026-04-27).
    // Filter siblings by (wipKey, branchKey) so each branch's consume
    // only reaches its own true upstream.
    // Resolved by resolveUpstreamWip — one implementation shared with both
    // refund paths, so a consume can never take from a row a revert cannot
    // find. Only resolved when this transition actually consumes.
    let upstreamLabel: string | null = null;
    let upstreamWipQty: number | null = null;
    if (!wasActive) {
      const up = resolveUpstreamWip(poRow, jcRow, allJcRows, deptUpper, fabric);
      upstreamLabel = up.label;
      upstreamWipQty = up.wipQty;
      for (const s of up.side) {
        moves.push({ kind: "take", code: s.label, qty: -s.qty, type: shortType, product: poRow.productCode ?? "", dept: "PENDING" });
      }
    }
    if (!wasActive && upstreamLabel) {
      // Option C — when the upstream is a MERGED FC ("X | (FC)" label),
      // multiple per-piece downstream siblings (HB SEW + DV SEW for BF;
      // 2A_LHF / L_RHF / CNR sofa-piece SEWs for sofa) all want to
      // consume from the same upstream wip_items row. Per-piece consume
      // doesn't balance because per-piece wipQty has BOM multipliers
      // (BF DV multiplier=2). Use SET-LEVEL dedup: only the FIRST DONE
      // sibling triggers the consume; subsequent siblings no-op — and it
      // takes back exactly what the FC card's producer-add put in, so the
      // row lands on 0.
      //
      // That last number used to be the literal 1, on the belief stated in
      // the old comment here that a merged FC row IS a set count. It is
      // not: the producer binds the FC card's own `wipQty`, and the
      // aggregator gives a merged card the PIECES it covers — a divan-only
      // bedframe PO cuts 2, a three-piece sectional cuts 3 (337 of 2,045
      // FAB_CUT cards on prod carry more than 1). Consuming 1 against an
      // add of N left N−1 on the shelf forever. This is also what
      // `src/api/lib/wip-expected.ts` has always said the balance should
      // be — "quantity carried = the card's own wipQty", dropping to zero
      // the moment a downstream stage becomes active — so taking `wipQty`
      // makes the cascade agree with the derivation instead of drifting
      // from it. Falls back to 1 when the card carries no wipQty, which is
      // exactly today's behaviour for those cards.
      const isMergedFcUpstream =
        deptUpper === "FAB_SEW" && upstreamLabel.endsWith("(FC)");
      let consumeQty = jcRow.wipQty || poRow.quantity || 1;
      if (isMergedFcUpstream) {
        if (cutAlreadyTaken(poRow, jcRow, fabric)) {
          // Already consumed by an earlier sibling. Skip — cascade is
          // idempotent at the merge-group level.
          consumeQty = 0;
        } else {
          // First sibling to finish. Take the UPSTREAM card's wipQty —
          // what the FC producer-add put in — NOT this SEW card's
          // per-piece wipQty, which carries the BOM multiplier and would
          // over-decrement.
          consumeQty = Math.max(1, Number(upstreamWipQty ?? 1));
        }
      }
      if (consumeQty > 0) {
        // BUG-2026-04-27-013: cascade consume always decrements (no MAX
        // clamp). If the upstream wip_items row doesn't exist (because
        // the upstream JC was skipped / never completed), INSERT one
        // with stock_qty = -consumeQty so the negative number surfaces
        // the missed dept on the WIP board.
        //
        // Type for the stub: when upstream is a merged FC, the stub
        // represents the FC's WIP, NOT this SEW JC's piece. Use
        // itemCategory (BEDFRAME / SOFA / ACCESSORY) so the inventory
        // Type column shows the correct set-level label. Falls back to
        // shortType (SEW's wipType) for the legacy non-FC upstream case.
        const stubType = isMergedFcUpstream
          ? (poRow.itemCategory || shortType)
          : shortType;
        moves.push({ kind: "take", code: upstreamLabel, qty: -consumeQty, type: stubType, product: poRow.productCode ?? "", dept: "PENDING" });
      }
    }
    // For IN_PROGRESS-only we stop here — COMPLETED falls through to
    // upsert its own wip_items row via the COMPLETED branch below.
    if (newStatus === "IN_PROGRESS") return moves;
  }

  if (newStatus === "COMPLETED" || newStatus === "TRANSFERRED") {
    if (isUpholstery) {
      // UPH completion semantics (per user's accounting model):
      //   1. SUBTRACT wipQty from each upstream wipKey sibling's stockQty
      //      (was "zero out the lot" — wrong when the wip_items row covers
      //      a higher cumulative qty than this UPH wave: e.g., Fab Sew has
      //      13 in stock, this UPH consumed 7, the remaining 6 should
      //      stay visible, not zero).
      //   2. Upsert UPH's OWN wip_items row so the inventory board shows
      //      "completed-by-Upholstery" stock until Packing picks it up.
      const consumeQty = jcRow.wipQty || poRow.quantity || 1;
      if (wipKey) {
        // BUG-2026-04-27-014: UPH only consumes the BRANCH TERMINAL of each
        // BOM branch — i.e., within each branchKey, the JC at the highest
        // sequence below UPH's. Earlier upstreams in the chain are NOT
        // UPH's direct upstream; their stock is consumed by their own
        // direct downstream dept (FRAMING consumes WOOD_CUT, WEBBING
        // consumes FRAMING, etc.). Per the user: "Webbing missing should
        // not also make Framing/WoodCut negative — those would only go
        // negative if Webbing itself were marked complete with
        // Framing/WoodCut missing." The previous code flattened every
        // upstream wipKey sibling into a Set and decremented all of them,
        // which for a sofa Base BOM (6 upstream JCs) wrote 6 separate
        // -consumeQty entries instead of 2 (one per branch terminal).
        for (const terminal of branchEndsBelow(jcRow, allJcRows.filter((j) => j.wipLabel))) {
          const label = terminal.wipLabel!;
          // BUG-2026-04-27-013: cascade consume always decrements (no
          // MAX clamp). If the upstream wip_items row doesn't exist
          // (upstream dept was skipped), INSERT one with negative qty
          // so the WIP board surfaces the missed dept.
          moves.push({ kind: "take", code: label, qty: -consumeQty, type: shortType, product: poRow.productCode ?? "", dept: "PENDING" });
        }
      }
      // Add UPH's own wip_items row (treat UPH like every other producer
      // dept).  Prior code skipped this and left FG derivation to the
      // frontend — but the user wants visible per-dept WIP rows, and the
      // upsert is idempotent so multiple UPH JCs in the same wipKey
      // accumulate correctly.
      if (wipLabel) {
        moves.push({ kind: "make", code: wipLabel, qty: consumeQty, type: shortType, product: poRow.productCode ?? "", dept: "UPHOLSTERY" });
      }

      // BUG-2026-04-30-003 (Plan B): WIP→FG transition mirrors frontend
      // `deriveFGStock` rule (src/pages/inventory/index.tsx:307-322). When
      // ALL UPH JCs in this PO are COMPLETED/TRANSFERRED, the goods
      // conceptually transition to FG. Subtract every UPH JC's +wipQty
      // from wip_items so the ledger no longer carries phantom WIP for
      // goods that the frontend treats as FG. Symmetric with the rollback
      // branch above (BUG-2026-04-30-003 reverse). After this fires the
      // DO LOADED / CN dispatch wip_items writes become redundant and have
      // been removed (see delivery-orders.ts + consignment-note-shared.ts).
      //
      // PER-PO trigger: BEDFRAME has DIVAN+HB UPH JCs in one PO; SOFA has
      // BASE+CUSHION+ARMREST UPH JCs in one PO (see _shared/production-builder
      // SOFA-set logic). Accessory: same. allJcRows already reflects the
      // post-update state (refreshed at the call site).
      // HB-only PO: ignore DIVAN UPH JCs in the "all UPH done?" gate so
      // legacy stranded DIVAN rows don't keep the WIP→FG transition from
      // firing. The DIVAN wip_items rows themselves stay where they are
      // (we don't subtract them since their UPH JCs never completed).
      //
      // The gate is now STRUCTURAL (wipTerminalCards): "every card of the PO's
      // last stage is done", where the last stage is read off the job cards'
      // own (wipKey, sequence) shape. On every PO that ends at UPHOLSTERY this
      // is the same set as before.
      moves.push(...settlePoTerminalWip(poRow, allJcRows, { jcRow, prevStatus }));
      return moves;
    }

    // Non-UPH dept: upsert-by-code, accumulate stock on each completion.
    moves.push({ kind: "make", code: wipLabel, qty: wipQty, type: shortType, product: poRow.productCode ?? "", dept: jcRow.departmentCode ?? "" });
    // A PO whose BOM does NOT end at UPHOLSTERY (108 of them on prod today —
    // chains that finish at FAB_SEW or FOAM) used to reach this line and stop:
    // the WIP→FG subtract and the upstream drain both hung off a hardcoded
    // UPHOLSTERY check, so those orders shipped and their rows stayed forever.
    // The settle is structural, so the last stage drains whatever it is.
    moves.push(...settlePoTerminalWip(poRow, allJcRows, { jcRow, prevStatus }));
    return moves;
  }

  if (newStatus === "IN_PROGRESS") {
    const isFabSew =
      (jcRow.departmentCode || "").toUpperCase() === "FAB_SEW";
    const isSofa = (poRow.itemCategory || "").toUpperCase() === "SOFA";

    // Defense-in-depth: UPHOLSTERY's wip_items math fires only at
    // COMPLETED via the branch-terminal loop further up. The IN_PROGRESS
    // default-path consume below relies on `branchKey` being non-empty
    // on the upstream JC AND empty on UPH itself; in today's BOM that's
    // always true so children[0] resolves to undefined and the function
    // safely returns. But the contract is implicit — a future BOM that
    // emits a UPH JC with a non-null branchKey would prematurely consume
    // one branch terminal at IN_PROGRESS. Explicit guard makes this
    // invariant self-documenting.
    if ((jcRow.departmentCode || "").toUpperCase() === "UPHOLSTERY") return moves;

    // Sofa Fab Sew special case: the Fab Cut merge groups a full sofa
    // set (1A(LHF) + 1NA + 1A(RHF) sharing the same bolt) into one
    // sticker. The moment Fab Sew picks up the stack to start sewing
    // ANY piece of the set, the whole batch has left Fab Cut's shelf
    // — it's physically impossible to only grab one. So the first
    // FAB_SEW IN_PROGRESS in a (SO, fabric) group zeroes every
    // upstream FAB_CUT wip_items row in that group. Subsequent sibling
    // FAB_SEW scans are no-ops because the stock is already 0.
    // CO-aware parent-doc id: SO id OR CO id. Without the CO branch
    // every CO sofa FAB_SEW IN_PROGRESS skipped the FAB_CUT zero-out,
    // leaving the merged FC stock floating until a downstream consume
    // happened to drop it.
    const parentDocId =
      poRow.salesOrderId || poRow.consignmentOrderId || "";
    if (isFabSew && isSofa && parentDocId && poRow.fabricCode) {
      const siblingLabels = await db
        .prepare(
          `SELECT DISTINCT jc.wipLabel AS "wipLabel"
             FROM production_orders po
             JOIN job_cards jc ON jc.productionOrderId = po.id
            WHERE (po.salesOrderId = ? OR po.consignmentOrderId = ?)
              AND ? <> ''
              AND po.fabricCode = ?
              AND po.itemCategory = 'SOFA'
              AND jc.departmentCode = 'FAB_CUT'
              AND jc.wipLabel IS NOT NULL`,
        )
        .bind(parentDocId, parentDocId, parentDocId, poRow.fabricCode)
        .all<{ wipLabel: string | null }>();
      const labels = (siblingLabels.results ?? [])
        .map((r) => r.wipLabel)
        .filter((l): l is string => !!l);
      for (const label of labels) {
        moves.push({ kind: "empty", code: label });
      }
      return moves;
    }

    // Default path (BF / accessory / non-sofa Fab Sew chains): consume
    // the immediate upstream wip_items row within the same (wipKey,
    // branchKey) by this JC's own qty. Per-JC consumption — each child
    // scan decrements exactly its own share. (wipKey, branchKey) match
    // is BOM-branch aware (see migration 0058).
    const myBranch = jcRow.branchKey ?? "";
    const children = allJcRows
      .filter(
        (j) =>
          j.wipKey === wipKey &&
          (j.branchKey ?? "") === myBranch &&
          j.sequence < jcRow.sequence,
      )
      .sort((a, b) => b.sequence - a.sequence);
    const child = children[0];
    if (!child || !child.wipLabel) return moves;

    moves.push({ kind: "draw", code: child.wipLabel, qty: wipQty });
  }
  return moves;
}

// The READY_TO_SHIP gate for one sibling PO, shared by the SO / CO forward
// cascades and the SO rollback so the two directions can never disagree.
// `cards` are the PO's cards before PACKING. With UPHOLSTERY cards, those
// decide. A PO with none counts once it is COMPLETED / CANCELLED; a pillow
// (FAB_CUT → FAB_SEW → FIBRE → PACKING) counts as soon as every card before
// PACKING is done, since PACKING only wraps it. An empty set is never "done"
// (DEV-08: pillows still on Fab Sew).
export function siblingUphGateDone(
  po: { status?: string | null; productCode?: string | null; productName?: string | null } | undefined,
  cards: { status: string; departmentCode?: string | null }[],
): boolean {
  const uph = cards.filter((j) => j.departmentCode === "UPHOLSTERY");
  if (uph.length > 0) {
    return uph.every((j) => j.status === "COMPLETED" || j.status === "TRANSFERRED");
  }
  if (po?.status === "COMPLETED" || po?.status === "CANCELLED") return true;
  return po !== undefined && isPillow(po) && cardsBeforePackingDone(cards);
}

type GateCard = Pick<JobCardRow, "productionOrderId" | "status" | "departmentCode" | "wipType">;
type GateOrder = Pick<
  ProductionOrderRow,
  | "id" | "status" | "itemCategory" | "specialOrder" | "productCode" | "productName"
  | "stockedIn" | "salesOrderId" | "consignmentOrderId"
>;

/** What the Upholstery progress of one SO / CO changes. The one place that
 *  decides it. `siblings` are all its orders, `cards` theirs before PACKING. */
function decideReadiness(
  status: string,
  siblings: GateOrder[],
  cards: GateCard[],
): { moveTo: "READY_TO_SHIP" | "IN_PRODUCTION" | null; stockIn: string[]; stockOut: string[] } {
  const nothing = { moveTo: null, stockIn: [], stockOut: [] };
  // HK-0118: an SO with no card before PACKING still runs the rollback half,
  // or un-completing its cards leaves it READY_TO_SHIP with nothing finished.
  // Pillow-only SOs reach READY_TO_SHIP here, before PACKING (isPillow).
  if (cards.length === 0 && status !== "READY_TO_SHIP") return nothing;
  const isDone = (j: GateCard) => j.status === "COMPLETED" || j.status === "TRANSFERRED";
  // HB-only sibling POs: drop their DIVAN UPHOLSTERY JCs so the readiness
  // check doesn't wait for divan pieces the customer never ordered. See
  // filterJcsForCompletionGate above for full context.
  const cardsOf = (po: GateOrder) =>
    filterJcsForCompletionGate(po, cards.filter((j) => j.productionOrderId === po.id));
  const uphDone = new Set(
    siblings.flatMap((po) => {
      const uph = cardsOf(po).filter((j) => j.departmentCode === "UPHOLSTERY");
      return uph.length > 0 && uph.every(isDone) ? [po.id] : [];
    }),
  );
  if (siblings.every((po) => siblingUphGateDone(po, cardsOf(po)))) {
    return {
      // Forward only (BUG-2026-10-17): never pull a shipped / delivered /
      // invoiced / closed / held order back to READY_TO_SHIP.
      moveTo: canAdvanceToReadyToShip(status) ? "READY_TO_SHIP" : null,
      stockIn: siblings.filter((po) => uphDone.has(po.id) && !po.stockedIn).map((po) => po.id),
      stockOut: [],
    };
  }
  if (status !== "READY_TO_SHIP") return nothing;
  return {
    // 2026-04-28: cascade rollback now drops back to IN_PRODUCTION, matching
    // the new "any confirm = in production" semantics. Previously fell back
    // to CONFIRMED, which was a steady state that no longer exists.
    moveTo: "IN_PRODUCTION",
    stockIn: [],
    stockOut: siblings.filter((po) => po.stockedIn && !uphDone.has(po.id)).map((po) => po.id),
  };
}

/** The rule of cascadeUpholsteryToSO on rows already read (lib/scan-bulk.ts):
 *  `orders` is every production order of the SO, `preJcs` their cards before
 *  PACKING. */
export function upholsteryOutcome(
  soStatus: string,
  orders: ProductionOrderRow[],
  preJcs: JobCardRow[],
): { stockedIn: string[]; status: "READY_TO_SHIP" | "IN_PRODUCTION" | null } {
  if (orders.length === 0) return { stockedIn: [], status: null };
  // The one readiness rule (decideReadiness) on rows already read. Forward
  // moves still respect the status ladder, as the DB-side cascade does.
  const decided = decideReadiness(soStatus, orders, preJcs);
  const status =
    decided.moveTo === "READY_TO_SHIP"
      ? canAdvanceToReadyToShip(soStatus)
        ? "READY_TO_SHIP"
        : null
      : decided.moveTo;
  return { stockedIn: decided.stockIn, status };
}

// ---------------------------------------------------------------------------
// Cascade Upholstery completion → SO / CO READY_TO_SHIP + stockedIn flags.
// POs originating from a CO carry consignmentOrderId set + salesOrderId NULL,
// so the CO half no-ops on SO-sourced POs and the SO half on CO-sourced POs:
// callers run both, exactly one fires per PO.
//
// Forward path: every sibling PO has all UPH JCs COMPLETED/TRANSFERRED →
// the SO / CO flips to READY_TO_SHIP and stockedIn=1 is stamped on each
// fully-UPH PO.
// Rollback path: any UPH JC drops back to non-DONE while the SO / CO is at
// READY_TO_SHIP → it drops back to IN_PRODUCTION.
// ---------------------------------------------------------------------------
export async function cascadeUpholsteryToSO(db: D1Database, poId: string): Promise<void> {
  const po = await db
    .prepare("SELECT * FROM production_orders WHERE id = ?")
    .bind(poId)
    .first<ProductionOrderRow>();
  if (po) await applyReadiness(db, "salesOrderId", [po]);
}

export async function cascadeUpholsteryToCO(db: D1Database, poId: string): Promise<void> {
  const po = await db
    .prepare("SELECT * FROM production_orders WHERE id = ?")
    .bind(poId)
    .first<ProductionOrderRow>();
  if (po) await applyReadiness(db, "consignmentOrderId", [po]);
}

/** The same for many SOs, or many COs: `orders` holds one order of each. */
async function applyReadiness(
  db: D1Database,
  parentKey: "salesOrderId" | "consignmentOrderId",
  orders: ProductionOrderRow[],
): Promise<void> {
  // SO / CO id -> the order a CO's history row names.
  const poIdOf = new Map<string, string>();
  for (const po of orders) {
    const parentId = po[parentKey];
    if (parentId) poIdOf.set(parentId, po.id);
  }
  if (poIdOf.size === 0) return;
  const isConsignment = parentKey === "consignmentOrderId";
  const table = isConsignment ? "consignment_orders" : "sales_orders";
  // The CO status UPDATE below is batched with an INSERT into co_status_changes;
  // ensure that table exists (idempotent, memoized) or the whole batch fails
  // and the CO never advances. See ensureCoStatusChangesTable.
  if (isConsignment) await ensureCoStatusChangesTable(db);

  const parentIds = [...poIdOf.keys()];
  const [parentRes, orderRes, cardRes] = await db.batch<unknown>([
    db.prepare(`SELECT id, status FROM ${table} WHERE id IN (${marks(parentIds)})`).bind(...parentIds),
    db
      .prepare(
        `SELECT id, status, itemCategory, specialOrder, productCode, productName, stockedIn, salesOrderId, consignmentOrderId
           FROM production_orders WHERE ${parentKey} IN (${marks(parentIds)})`,
      )
      .bind(...parentIds),
    db
      .prepare(
        `SELECT jc.productionOrderId, jc.status, jc.departmentCode, jc.wipType
           FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
          WHERE jc.departmentCode <> 'PACKING' AND po.${parentKey} IN (${marks(parentIds)})`,
      )
      .bind(...parentIds),
  ]);
  const siblings = orderRes.results as GateOrder[];
  const cards = cardRes.results as GateCard[];

  const now = new Date().toISOString();
  const stockIn: string[] = [];
  const stockOut: string[] = [];
  const ready: string[] = [];
  const back: string[] = [];
  const history: string[][] = [];
  for (const { id, status } of parentRes.results as { id: string; status: string }[]) {
    const mine = siblings.filter((po) => po[parentKey] === id);
    const ids = new Set(mine.map((po) => po.id));
    const decided = decideReadiness(status, mine, cards.filter((j) => ids.has(j.productionOrderId)));
    stockIn.push(...decided.stockIn);
    // An SO's flags are cleared by cascadeUpholsteryRollbackToSO, for the
    // un-completed order only. A CO has no such companion: without this its POs
    // would keep stockedIn=1 forever after a UPH undo (BUG-2026-04-27-020).
    if (isConsignment) stockOut.push(...decided.stockOut);
    if (!decided.moveTo) continue;
    const forward = decided.moveTo === "READY_TO_SHIP";
    (forward ? ready : back).push(id);
    if (!isConsignment) continue;
    const poId = poIdOf.get(id) ?? "";
    history.push([
      `cosc-${crypto.randomUUID().slice(0, 8)}`,
      id,
      status,
      decided.moveTo,
      forward ? "All sibling COs' UPH job cards completed" : "UPH job card rolled back to non-DONE",
      JSON.stringify([
        forward
          ? `PO ${poId} UPH completion bumped CO to READY_TO_SHIP`
          : `PO ${poId} UPH rolled back — CO no longer fully upholstered`,
      ]),
    ]);
  }

  // The SO / CO before its production orders: the SO screens lock them in that
  // order, and the other way round deadlocks with them.
  const writes: D1PreparedStatement[] = [];
  if (ready.length > 0) {
    writes.push(
      db
        .prepare(
          `UPDATE ${table} SET status = 'READY_TO_SHIP', updated_at = ? WHERE id IN (${marks(ready)}) AND ${READY_TO_SHIP_FROM_SQL}`,
        )
        .bind(now, ...ready),
    );
  }
  if (back.length > 0) {
    writes.push(
      db
        .prepare(
          `UPDATE ${table} SET status = 'IN_PRODUCTION', updated_at = ? WHERE id IN (${marks(back)}) AND status = 'READY_TO_SHIP'`,
        )
        .bind(now, ...back),
    );
  }
  if (stockIn.length > 0) {
    writes.push(
      db.prepare(`UPDATE production_orders SET stockedIn = 1 WHERE id IN (${marks(stockIn)})`).bind(...stockIn),
    );
  }
  if (stockOut.length > 0) {
    writes.push(
      db.prepare(`UPDATE production_orders SET stockedIn = 0 WHERE id IN (${marks(stockOut)})`).bind(...stockOut),
    );
  }
  if (history.length > 0) {
    writes.push(coStatusHistory(db, history, now));
  }
  if (writes.length > 0) await db.batch(writes);
}

// ---------------------------------------------------------------------------
// BUG-2026-04-27-020: rollback companion to cascadeUpholsteryToSO.
//
// `cascadeUpholsteryToSO` (the forward path) bumps the SO to READY_TO_SHIP
// once every sibling PO under the SO has all UPH JCs in COMPLETED/TRANSFERRED.
// When an operator un-completes a UPH JC (via the dept Production Sheet
// date-cell or the form), the BUG-2026-04-27-002 rollback inside
// `applyWipInventoryChange` correctly refunds the wip_items numbers, but
// without this companion the SO stays wedged at READY_TO_SHIP — the SO
// thinks it's good to ship even though one of its UPH JCs is back to
// WAITING.
//
// This helper is gated on the JC actually transitioning OUT of a DONE
// status (the caller passes prevStatus from the pre-UPDATE row), and only
// fires for UPH JCs (other depts don't drive the READY_TO_SHIP cascade).
// It re-runs the same condition the forward path uses ("every sibling PO
// is fully UPH-complete"); if it's no longer true and the SO is currently
// at READY_TO_SHIP, we flip back to IN_PRODUCTION and emit a so_status_changes
// audit row mirroring the forward audit pattern in sales-orders.ts.
//
// `stockedIn` on this PO is also cleared, since the corresponding forward
// path sets stockedIn=1 once UPH is done — symmetric reverse keeps the
// flag truthful.
// ---------------------------------------------------------------------------
export async function cascadeUpholsteryRollbackToSO(
  db: D1Database,
  poId: string,
  actorName: string,
): Promise<void> {
  const po = await db
    .prepare("SELECT * FROM production_orders WHERE id = ?")
    .bind(poId)
    .first<ProductionOrderRow>();
  if (!po || !po.salesOrderId) return;

  // Clear stockedIn on this PO — the forward cascade flips it to 1 when UPH
  // completes; rolling a UPH JC back means the PO is no longer fully
  // upholstered and the flag is now wrong.
  if (po.stockedIn) {
    await db
      .prepare("UPDATE production_orders SET stockedIn = 0 WHERE id = ?")
      .bind(po.id)
      .run();
  }

  const so = await db
    .prepare("SELECT id, status FROM sales_orders WHERE id = ?")
    .bind(po.salesOrderId)
    .first<{ id: string; status: string }>();
  if (!so) return;

  // Only act when the SO currently thinks it's READY_TO_SHIP — if it's
  // already IN_PRODUCTION (or any earlier state), there's nothing to undo.
  if (so.status !== "READY_TO_SHIP") return;

  const siblings = await db
    .prepare(
      "SELECT id, status, itemCategory, specialOrder, productCode, productName FROM production_orders WHERE salesOrderId = ? AND status <> 'CANCELLED'",
    )
    .bind(so.id)
    .all<{
      id: string;
      status: string | null;
      itemCategory: string | null;
      specialOrder: string | null;
      productCode: string | null;
      productName: string | null;
    }>();
  const siblingPOs = siblings.results ?? [];
  if (siblingPOs.length === 0) return;

  const sibIds = siblingPOs.map((p) => p.id);
  const placeholders = sibIds.map(() => "?").join(",");
  const uphRes = await db
    .prepare(
      `SELECT productionOrderId, status, wipType, departmentCode FROM job_cards
        WHERE departmentCode <> 'PACKING' AND productionOrderId IN (${placeholders})`,
    )
    .bind(...sibIds)
    .all<{ productionOrderId: string; status: string; wipType: string | null; departmentCode: string }>();
  const preJcs = uphRes.results ?? [];

  // Mirror the forward path: every sibling PO must have all its UPH JCs in
  // COMPLETED/TRANSFERRED for the SO to remain READY_TO_SHIP. POs with no
  // UPH JCs need the PO COMPLETED, or (pillows) every card before PACKING done
  // (same siblingUphGateDone as the forward path).
  // HB-only sibling POs: drop their DIVAN UPH JCs so the rollback decision
  // stays in sync with the forward cascade (which also ignores them).
  const poById = new Map(siblingPOs.map((p) => [p.id, p]));
  const everyUphDone = siblingPOs.every((p) => {
    const minePre = preJcs.filter((j) => j.productionOrderId === p.id);
    return siblingUphGateDone(p, filterJcsForCompletionGate(poById.get(p.id), minePre));
  });
  if (everyUphDone) return; // Forward condition still holds — nothing to undo.

  const now = new Date().toISOString();
  // 2026-04-28: UPH-undo rollback now drops READY_TO_SHIP back to
  // IN_PRODUCTION, matching the new "any confirm = in production" semantics.
  // Previously dropped to CONFIRMED.
  await db.batch([
    db
      .prepare(
        "UPDATE sales_orders SET status = 'IN_PRODUCTION', updated_at = ? WHERE id = ?",
      )
      .bind(now, so.id),
    db
      .prepare(
        `INSERT INTO so_status_changes
           (id, soId, fromStatus, toStatus, changedBy, timestamp, notes, autoActions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `sc-${crypto.randomUUID().slice(0, 8)}`,
        so.id,
        "READY_TO_SHIP",
        "IN_PRODUCTION",
        actorName,
        now,
        "UPH job card rolled back to non-DONE",
        JSON.stringify([
          `PO ${po.poNo} UPH rolled back — SO no longer fully upholstered`,
        ]),
      ),
  ]);
}

// Cascade when a PO itself reaches COMPLETED (not just Upholstery). Bumps SO
// to READY_TO_SHIP once every sibling is fully done.
export async function cascadePoCompletionToSO(
  db: D1Database,
  salesOrderIds: (string | null)[],
): Promise<void> {
  const ready = [...new Set(salesOrderIds)].filter((id) => !!id);
  if (ready.length === 0) return;
  await db
    .prepare(
      `UPDATE sales_orders SET status = 'READY_TO_SHIP', updated_at = ? WHERE id IN (${marks(ready)}) AND ${READY_TO_SHIP_FROM_SQL}
          AND ${allOrdersCompletedSql("sales_orders", "salesOrderId")}`,
    )
    .bind(new Date().toISOString(), ...ready)
    .run();
}

/** The SO / CO has orders, and every one is COMPLETED. */
const allOrdersCompletedSql = (table: string, parentKey: string): string =>
  // A cancelled production order makes nothing: it must not hold the rest
  // back (and an order whose only POs are cancelled is NOT complete).
  `EXISTS (SELECT 1 FROM production_orders po
            WHERE po.${parentKey} = ${table}.id AND COALESCE(po.status, '') <> 'CANCELLED')
   AND NOT EXISTS (SELECT 1 FROM production_orders po
                    WHERE po.${parentKey} = ${table}.id
                      AND COALESCE(po.status, '') NOT IN ('COMPLETED', 'CANCELLED'))`;

// CO-parity twin of cascadePoCompletionToSO. CO inherits the same production
// pipeline through the shared `createProductionOrdersForOrder` helper — POs
// originating from a CO carry consignmentOrderId set + salesOrderId NULL, so
// the same "all sibling POs COMPLETED → parent flips to READY_TO_SHIP" rule
// applies. Both cascades are invoked from the same PO-completion sites; one
// no-ops on null FK while the other fires.
export async function cascadePoCompletionToCO(
  db: D1Database,
  consignmentOrderIds: (string | null)[],
): Promise<void> {
  const ready = [...new Set(consignmentOrderIds)].filter((id) => !!id);
  if (ready.length === 0) return;
  await ensureCoStatusChangesTable(db);
  const cos = await db
    .prepare(
      `SELECT id, status FROM consignment_orders WHERE id IN (${marks(ready)}) AND ${READY_TO_SHIP_FROM_SQL}
          AND ${allOrdersCompletedSql("consignment_orders", "consignmentOrderId")}`,
    )
    .bind(...ready)
    .all<{ id: string; status: string }>();
  const moving = cos.results ?? [];
  if (moving.length === 0) return;
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `UPDATE consignment_orders SET status = 'READY_TO_SHIP', updated_at = ? WHERE id IN (${marks(ready)}) AND ${READY_TO_SHIP_FROM_SQL}
            AND ${allOrdersCompletedSql("consignment_orders", "consignmentOrderId")}`,
      )
      .bind(now, ...ready),
    coStatusHistory(
      db,
      moving.map(({ id, status }) => [
        `cosc-${crypto.randomUUID().slice(0, 8)}`,
        id,
        status,
        "READY_TO_SHIP",
        "All sibling POs COMPLETED",
        JSON.stringify(["PO completion cascade bumped CO to READY_TO_SHIP"]),
      ]),
      now,
    ),
  ]);
}

/** History rows `[id, co_id, from, to, notes, auto_actions]`, only for the COs
 *  this save's guarded UPDATE moved (updated_at is its instant), not one somebody
 *  else shipped meanwhile. */
function coStatusHistory(db: D1Database, history: string[][], movedAt: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO co_status_changes
         (id, co_id, from_status, to_status, changed_by, timestamp, notes, auto_actions)
       SELECT v.column1, v.column2, v.column3, v.column4, 'System', co.updated_at, v.column5, v.column6
         FROM (VALUES ${tuples(history)}) AS v
         JOIN consignment_orders co ON co.id = v.column2
        WHERE co.status = v.column4 AND co.updated_at = ?`,
    )
    .bind(...history.flat(), movedAt);
}

// ----------------------------------------------------------------------------
// CN-completion cascade — DO-parity twin (gap 1, audit fix 2026-04-29).
//
// DO's PUT /:id flips sales_orders.status='DELIVERED' once the DO crosses
// to DELIVERED (delivery-orders.ts ~lines 1633-1660). CN had no parallel:
// once every CN under a CO went FULLY_SOLD or CLOSED, the parent CO sat
// frozen at READY_TO_SHIP forever. This helper closes that gap.
//
// Called from updateConsignmentNoteById (consignment-note-shared.ts) AFTER
// the main UPDATE statement, when nextStatus IN ('FULLY_SOLD','CLOSED')
// AND existing.consignmentOrderId is set. Also called from convert-to-
// invoice in consignment-notes.ts after that route bumps the CN to
// FULLY_SOLD.
//
// Idempotent: if the CO is already DELIVERED, this is a no-op. Re-running
// after every CN status change is safe.
// ----------------------------------------------------------------------------
export async function cascadeCNCompletionToCO(
  db: D1Database,
  consignmentOrderId: string | null,
): Promise<void> {
  if (!consignmentOrderId) return;
  await ensureCoStatusChangesTable(db);
  const co = await db
    .prepare("SELECT id, status FROM consignment_orders WHERE id = ?")
    .bind(consignmentOrderId)
    .first<{ id: string; status: string }>();
  if (!co) return;
  const siblings = await db
    .prepare("SELECT status FROM consignment_notes WHERE consignmentOrderId = ?")
    .bind(consignmentOrderId)
    .all<{ status: string }>();
  const sibList = siblings.results ?? [];
  // Need at least one CN AND every CN must be FULLY_SOLD or CLOSED.
  // RETURNED is intentionally NOT counted as "done" — the goods came back,
  // the CO should not flip DELIVERED.
  const allDone =
    sibList.length > 0 &&
    sibList.every((c) => c.status === "FULLY_SOLD" || c.status === "CLOSED");
  if (allDone && co.status !== "DELIVERED") {
    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare(
          "UPDATE consignment_orders SET status = 'DELIVERED', updated_at = ? WHERE id = ?",
        )
        .bind(now, consignmentOrderId),
      db
        .prepare(
          `INSERT INTO co_status_changes
             (id, co_id, from_status, to_status, changed_by, timestamp, notes, auto_actions)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `cosc-${crypto.randomUUID().slice(0, 8)}`,
          consignmentOrderId,
          co.status,
          "DELIVERED",
          "System",
          now,
          "All sibling CNs FULLY_SOLD or CLOSED",
          JSON.stringify(["CN completion cascade bumped CO to DELIVERED"]),
        ),
    ]);
  }
}

// CN-completion REVERSAL twin. When a CN reverses below FULLY_SOLD AND the
// parent CO has been bumped to DELIVERED by a prior cascadeCNCompletionToCO
// call, flip it back to READY_TO_SHIP so the CO no longer reads as completed.
//
// DO doesn't have an equivalent SO bump-back: once a SO crosses to
// DELIVERED via DO cascade, reversing the DO does not bump the SO back —
// the operator handles that manually if desired (delivery-orders.ts is
// silent on the reverse path for the SO cascade). For CN we mirror that
// model by ONLY bumping back if the CO is currently DELIVERED — otherwise
// we leave it alone. This keeps the cascade strictly additive: no
// surprises, no clobbering an operator-set state.
export async function cascadeCNReversalToCO(
  db: D1Database,
  consignmentOrderId: string | null,
): Promise<void> {
  if (!consignmentOrderId) return;
  await ensureCoStatusChangesTable(db);
  const co = await db
    .prepare("SELECT id, status FROM consignment_orders WHERE id = ?")
    .bind(consignmentOrderId)
    .first<{ id: string; status: string }>();
  if (!co) return;
  if (co.status !== "DELIVERED") return; // Only bump back from DELIVERED.
  // Re-check: if sibling CNs are still all FULLY_SOLD/CLOSED, do nothing.
  const siblings = await db
    .prepare("SELECT status FROM consignment_notes WHERE consignmentOrderId = ?")
    .bind(consignmentOrderId)
    .all<{ status: string }>();
  const sibList = siblings.results ?? [];
  const stillAllDone =
    sibList.length > 0 &&
    sibList.every((c) => c.status === "FULLY_SOLD" || c.status === "CLOSED");
  if (stillAllDone) return;
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "UPDATE consignment_orders SET status = 'READY_TO_SHIP', updated_at = ? WHERE id = ?",
      )
      .bind(now, consignmentOrderId),
    db
      .prepare(
        `INSERT INTO co_status_changes
           (id, co_id, from_status, to_status, changed_by, timestamp, notes, auto_actions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `cosc-${crypto.randomUUID().slice(0, 8)}`,
        consignmentOrderId,
        "DELIVERED",
        "READY_TO_SHIP",
        "System",
        now,
        "CN reversed below FULLY_SOLD — CO no longer fully delivered",
        JSON.stringify(["CN reversal cascade dropped CO from DELIVERED"]),
      ),
  ]);
}

// Track F cost cascade lives in ../lib/po-cost-cascade.ts and is wired
// through postProductionOrderCompletion() + postJobCardLabor() below.

type ProgressCard = {
  status: string;
  completedDate: string | null;
  wipQty: number | null;
  wipType: string | null;
};

/** Status, progress and completion date of a production order, read off its
 *  cards. `dateGuessed`: finished, but no card says when. */
export function derivePoProgress(
  poRow: { completedDate: string | null; itemCategory: string | null; specialOrder: string | null },
  cards: ProgressCard[],
): { status: "PENDING" | "IN_PROGRESS" | "COMPLETED"; progress: number; completedDate: string | null; dateGuessed: boolean } {
  // HB-only PO: drop DIVAN job cards from the completion gate so the HB
  // pieces alone can flip the PO to COMPLETED. Leaves the rows in the DB
  // untouched (per forward-only fix policy) — they just don't block status.
  const allJcs = filterJcsForCompletionGate(poRow, cards);
  const isDone = (s: string) => s === "COMPLETED" || s === "TRANSFERRED";
  let status: "PENDING" | "IN_PROGRESS" | "COMPLETED" = "PENDING";
  if (allJcs.length > 0) {
    if (allJcs.every((j) => isDone(j.status))) status = "COMPLETED";
    else if (allJcs.some((j) => j.status === "IN_PROGRESS" || j.status === "PAUSED")) status = "IN_PROGRESS";
  }
  // Piece-level progress so the dashboard / production page agree.
  let pieces = 0;
  let donePieces = 0;
  for (const j of allJcs) {
    const t = Math.max(1, j.wipQty ?? 1);
    pieces += t;
    if (isDone(j.status)) donePieces += t;
  }
  const progress = pieces > 0 ? Math.round((donePieces / pieces) * 100) : 0;
  if (status !== "COMPLETED") return { status, progress, completedDate: poRow.completedDate ?? null, dateGuessed: false };
  const last = allJcs.map((j) => j.completedDate || "").filter(Boolean).sort().at(-1);
  return {
    status, progress,
    completedDate: last ?? poRow.completedDate ?? todayYmdMY(),
    dateGuessed: !last && !poRow.completedDate,
  };
}

// ---------------------------------------------------------------------------
// recomputePoStatusAndProgress — single source of truth for PO.status +
// PO.progress + PO.completedDate roll-up off the JC view.
//
// FE-BE consistency audit (2026-05-07) found PO.status was set to "PENDING"
// at PO creation (production-builder.ts:804) and never updated again —
// dashboard "Active Jobs" and "In Queue" tiles were silently broken.
// PO.progress was likewise a dead column the FE never read but the API
// surfaced. This helper rolls both forward whenever a JC mutates so any
// reader sees real values.
//
// Rules:
//   • status — All JCs done (COMPLETED/TRANSFERRED) → "COMPLETED".
//     Any JC IN_PROGRESS or PAUSED → "IN_PROGRESS".
//     Otherwise → "PENDING".
//     ON_HOLD / CANCELLED are admin states — left alone.
//   • progress — piece-level (sum of wipQty for done JCs ÷ sum of wipQty
//     for all JCs × 100). Mirrors the production page's cell math so the
//     two views stop disagreeing.
//   • completedDate — only set when transitioning to COMPLETED. Pulled
//     from the latest JC.completedDate; falls back to today if none
//     present (edge case for backfilled rows).
//
// Idempotent — only writes when something actually changed. Never
// overwrites ON_HOLD / CANCELLED. Returns the diff for diagnostics
// (used by the backfill endpoint).
// ---------------------------------------------------------------------------
type PoRollUpState = { status: string; progress: number; completedDate: string | null };
export type PoRollUp = {
  changed: boolean;
  statusChanged: boolean;
  progressChanged: boolean;
  completedDateChanged: boolean;
  before: PoRollUpState | null;
  after: PoRollUpState | null;
};
type RollUpOrder = PoRollUpState & {
  id: string;
  itemCategory: string | null;
  specialOrder: string | null;
};
type RollUpCard = {
  id: string;
  productionOrderId: string;
  status: string;
  completedDate: string | null;
  wipQty: number | null;
  sequence: number;
  wipType: string | null;
  departmentCode: string | null;
  wipKey: string | null;
};
type RollUpReads = { orders: RollUpOrder[]; cards: RollUpCard[] };

/** In a transaction: Hyperdrive may answer a plain SELECT from its cache. */
async function loadRollUpReads(db: D1Database, poIds: string[]): Promise<RollUpReads> {
  const [orders, cards] = await db.batch<unknown>([
    db
      .prepare(
        `SELECT id, status, progress, completedDate, itemCategory, specialOrder
           FROM production_orders WHERE id IN (${marks(poIds)})`,
      )
      .bind(...poIds),
    db
      .prepare(
        `SELECT id, productionOrderId, status, completedDate, wipQty, sequence, wipType, departmentCode, wipKey
           FROM job_cards
          WHERE productionOrderId IN (${marks(poIds)})`,
      )
      .bind(...poIds),
  ]);
  return { orders: orders.results as RollUpOrder[], cards: cards.results as RollUpCard[] };
}

export async function recomputePoStatusAndProgress(
  db: D1Database,
  poId: string,
): Promise<PoRollUp> {
  const rollUps = await recomputePoStatusesAndProgress(db, [poId]);
  return (
    rollUps.get(poId) ?? {
      changed: false,
      statusChanged: false,
      progressChanged: false,
      completedDateChanged: false,
      before: null,
      after: null,
    }
  );
}

/** Many orders at once. Missing, ON_HOLD and CANCELLED orders are not in the result. */
export async function recomputePoStatusesAndProgress(
  db: D1Database,
  poIds: string[],
  reads?: RollUpReads,
): Promise<Map<string, PoRollUp>> {
  const rollUps = new Map<string, PoRollUp>();
  if (poIds.length === 0) return rollUps;
  const { orders, cards: allCards } = reads ?? (await loadRollUpReads(db, poIds));
  // Admin states are sticky — exit before touching anything.
  const open = orders.filter((po) => po.status !== "ON_HOLD" && po.status !== "CANCELLED");
  if (open.length === 0) return rollUps;
  const cards = new Map<string, RollUpCard[]>(open.map((po) => [po.id, []]));
  for (const card of allCards) cards.get(card.productionOrderId)?.push(card);
  const writes: unknown[][] = [];
  for (const po of open) {
    const derived = derivePoProgress(po, cards.get(po.id) ?? []);
    // Finished dead stock has no completion date on purpose: a date would put
    // it in the P&L as goods completed that day (lib/dead-stock-fg.ts).
    if (derived.dateGuessed && (await isDeadStockOrder(db, po.id))) derived.completedDate = null;
    const rollUp = rollUpOf(po, derived);
    rollUps.set(po.id, rollUp);
    if (rollUp.changed && rollUp.after) {
      writes.push([po.id, rollUp.after.status, rollUp.after.progress, rollUp.after.completedDate]);
    }
  }
  if (writes.length > 0) {
    await db
      .prepare(
        `UPDATE production_orders
            SET status = v.column2, progress = CAST(v.column3 AS INTEGER),
                completedDate = v.column4, updated_at = ?
           FROM (VALUES ${tuples(writes)}) AS v
          WHERE production_orders.id = v.column1`,
      )
      .bind(new Date().toISOString(), ...writes.flat())
      .run();
  }
  return rollUps;
}

function deriveRollUp(poRow: RollUpOrder, cards: RollUpCard[]): PoRollUp {
  // HB-only PO: drop DIVAN job cards from the completion gate so the HB
  // pieces alone can flip the PO to COMPLETED. Leaves the rows in the DB
  // untouched (per forward-only fix policy) — they just don't block status.
  const allJcs = filterJcsForCompletionGate(poRow, cards);

  const isDone = (s: string) => s === "COMPLETED" || s === "TRANSFERRED";
  const isInProgress = (s: string) => s === "IN_PROGRESS" || s === "PAUSED";

  let derivedStatus: "PENDING" | "IN_PROGRESS" | "COMPLETED" = "PENDING";
  if (allJcs.length > 0) {
    if (allJcs.every((j) => isDone(j.status))) derivedStatus = "COMPLETED";
    else if (allJcs.some((j) => isInProgress(j.status))) derivedStatus = "IN_PROGRESS";
  }

  // Piece-level progress so the dashboard / production page agree.
  let pieces = 0;
  let donePieces = 0;
  for (const j of allJcs) {
    const t = Math.max(1, j.wipQty ?? 1);
    pieces += t;
    if (isDone(j.status)) donePieces += t;
  }
  const newProgress = pieces > 0 ? Math.round((donePieces / pieces) * 100) : 0;

  let newCompletedDate: string | null = poRow.completedDate ?? null;
  if (derivedStatus === "COMPLETED") {
    const dates = allJcs
      .map((j) => j.completedDate || "")
      .filter(Boolean)
      .sort();
    newCompletedDate =
      dates.length > 0
        ? dates[dates.length - 1]
        : (poRow.completedDate ?? todayYmdMY());
  }

  const statusChanged = poRow.status !== derivedStatus;
  const progressChanged = (poRow.progress ?? 0) !== newProgress;
  const completedDateChanged =
    derivedStatus === "COMPLETED" &&
    (poRow.completedDate ?? null) !== (newCompletedDate ?? null);

  if (!statusChanged && !progressChanged && !completedDateChanged) {
    return {
      changed: false,
      statusChanged: false,
      progressChanged: false,
      completedDateChanged: false,
      before: { ...poRow },
      after: { ...poRow },
    };
  }

  const finalStatus = statusChanged ? derivedStatus : poRow.status;
  const finalCompleted = completedDateChanged
    ? newCompletedDate
    : (poRow.completedDate ?? null);
  return {
    changed: true,
    statusChanged,
    progressChanged,
    completedDateChanged,
    before: { ...poRow },
    after: {
      status: finalStatus,
      progress: newProgress,
      completedDate: finalCompleted,
    },
  };
}


function rollUpOf(poRow: RollUpOrder, derived: ReturnType<typeof derivePoProgress>): PoRollUp {
  const { status: derivedStatus, progress: newProgress, completedDate: newCompletedDate } = derived;
  const statusChanged = poRow.status !== derivedStatus;
  const progressChanged = (poRow.progress ?? 0) !== newProgress;
  const completedDateChanged =
    derivedStatus === "COMPLETED" &&
    (poRow.completedDate ?? null) !== (newCompletedDate ?? null);

  if (!statusChanged && !progressChanged && !completedDateChanged) {
    return {
      changed: false,
      statusChanged: false,
      progressChanged: false,
      completedDateChanged: false,
      before: { ...poRow },
      after: { ...poRow },
    };
  }

  const finalStatus = statusChanged ? derivedStatus : poRow.status;
  const finalCompleted = completedDateChanged
    ? newCompletedDate
    : (poRow.completedDate ?? null);
  return {
    changed: true,
    statusChanged,
    progressChanged,
    completedDateChanged,
    before: { ...poRow },
    after: {
      status: finalStatus,
      progress: newProgress,
      completedDate: finalCompleted,
    },
  };
}

// ---------------------------------------------------------------------------
// The one PO-update path: PUT / PATCH /:id save one row through it, /bulk-patch
// saves any number. Reads and writes are grouped, so a due date costs the same
// few statements for 1 card or 200. Rack writes run card by card.
// ---------------------------------------------------------------------------
export type PoUpdateBody = {
  jobCardId?: string;
  status?: string;
  completedDate?: string | null;
  pic1Id?: string | null;
  pic2Id?: string | null;
  actualMinutes?: number | null;
  dueDate?: string | null;
  rackingNumber?: string | null;
  distributedAt?: string | null;
  quantity?: unknown;
  productCode?: unknown;
  poNo?: unknown;
  targetEndDate?: string | null;
  stockedIn?: unknown;
  /** Stamp the pieces of a card completed with status AND date in one save. */
  stampPieces?: boolean;
};

export type PoUpdateOutcome =
  | { ok: true; movementErrors: string[] }
  | { ok: false; response: Response };

type CardChange = {
  jcRow: JobCardRow;
  updated: JobCardRow;
  sentMove: ReturnType<typeof sentTransition>;
  distributedBy: string | null;
  jcWasCompleted: boolean;
  oldPic1Id: string | null;
  oldPic2Id: string | null;
  uphRollback: boolean;
  guardIds: string[];
  /** When the card was written, in seconds by the database's clock. */
  writtenAt: number | null;
};

type SavingRow = {
  index: number;
  body: PoUpdateBody;
  existing: ProductionOrderRow;
  cards: JobCardRow[];
  change: CardChange | null;
  // Downstream movements that failed AFTER the job card was already committed.
  // The document save is intentionally not rolled back — the cutting physically
  // happened — but a silent failure here is "doc posted, stock never moved",
  // and the operator sees a clean success. Surfaced on the response.
  movementErrors: string[];
};
type SavingCard = SavingRow & { change: CardChange };

type ChunkRow = { index: number; id: string; body: PoUpdateBody };

/** What the chunks of one request share. */
type PoSave = {
  c: Context<Env>;
  solo: boolean;
  workerNames: Map<string, string>;
  actor?: SequenceActor;
  sentBy?: string | null;
  /** Material reads and what is already taken, of every order preloaded so far. */
  consume?: ConsumeReads;
  /** Spare pieces that undone steps put back, for the other orders. */
  backInStock: { codes: string[]; from: string[] };
};

// Postgres allows 65,534 parameters; a card write takes 22 per row.
const CHUNK_ROWS = 1000;
// Completions are written in smaller chunks, so the time guard can stop closer
// to the limit. Their stock and cost is posted per CHUNK_ROWS.
const COMPLETION_CHUNK_ROWS = 100;
// The browser gives up at 30 s. A chunk that started is always posted, so do not
// start one that could end after that. The margin covers the middleware before
// the clock starts, finishing the orders after the last chunk, and the read-back
// and audit reads after the save.
const LAST_CHUNK_START_MS = 16_000;
const LAST_CHUNK_END_MS = 21_000;
// shortcut: one Sheets sync per card, capped at the old bulk maximum (Google
// allows about 60 writes a minute). Batch the writes per tab to lift it.
const SHEET_SYNC_CAP = 50;
const MAX_WRITE_ATTEMPTS = 3;

type TransactingDb = D1Database & Partial<Pick<SupabaseAdapter, "allOrNothing">>;
/** The rows of a group that were saved, and the cards as they then were. */
type Written = Pick<GroupReads, "cards" | "newer"> & { saved: SavingRow[] };
const nothingWritten = (): Written => ({ cards: new Map(), newer: new Map(), saved: [] });

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function applyPoUpdates(
  c: Context<Env>,
  rows: { id: string; body: PoUpdateBody }[],
  // `single` is the PUT / PATCH wrapper: a thrown error is its 500, not a row result.
  { single = false, startedAt = Date.now() }: { single?: boolean; startedAt?: number } = {},
): Promise<PoUpdateOutcome[]> {
  const db: TransactingDb = c.var.DB;
  // Migrations are inert on deploy (CLAUDE.md) — job_cards.completed_at reaches
  // prod only through this awaited self-apply, and it must land before the
  // first statement below that mentions the column.
  await ensureJobCardCompletedAt(db);

  const postsStock = rows.some((r) => r.body.status);
  const outcomes: PoUpdateOutcome[] = [];
  let longestChunkMs = 0;
  let longestPostMs = 0;
  let stampFailure: unknown;
  /** Every row whose card (or order edit) went through, in the order saved. */
  const saved: SavingRow[] = [];
  const backInStock: PoSave["backInStock"] = { codes: [], from: [] };
  const save: PoSave = {
    c,
    solo: single,
    workerNames: await loadWorkerNames(db, rows.map((r) => r.body)),
    backInStock,
  };
  const chunkRows = postsStock ? COMPLETION_CHUNK_ROWS : CHUNK_ROWS;
  // More than one chunk: rows a previous try already saved go last, so
  // applying again after the time guard reaches the rest.
  const held = rows.length > chunkRows ? await rowsAlreadyHeld(db, rows) : new Set<number>();
  const waves = await planWaves(db, rows);
  const outOfTime = (): boolean => {
    const elapsed = Date.now() - startedAt;
    return (
      longestChunkMs > 0 &&
      (elapsed > LAST_CHUNK_START_MS || elapsed + longestChunkMs + longestPostMs > LAST_CHUNK_END_MS)
    );
  };
  const cut = (wave: number[]): number[][] =>
    Array.from({ length: Math.ceil(wave.length / chunkRows) }, (_, n) => wave.slice(n * chunkRows, (n + 1) * chunkRows));
  const chunks = [false, true].flatMap((isHeld) =>
    waves.flatMap((wave) => cut(wave.filter((index) => held.has(index) === isHeld))),
  );
  /** The chunk each row is in when nothing is held: its turn at the material. */
  const turnOf = new Map(waves.flatMap(cut).flatMap((chunk, turn) => chunk.map((index) => [index, turn] as const)));
  const writeGroup = async (group: number[][], written: Written): Promise<void> => {
    const reads = await loadGroup(c.var.DB, group.flat().map((index) => rows[index]));
    written.cards = reads.cards;
    written.newer = reads.newer;
    for (const chunk of group) {
      if (outOfTime()) break;
      const chunkStartedAt = Date.now();
      const chunkSaved = await writeChunk(save, reads, chunk.map((index) => ({ index, ...rows[index] })), outcomes);
      written.saved.push(...chunkSaved);
      longestChunkMs = Math.max(longestChunkMs, Date.now() - chunkStartedAt, 1);
    }
    stampFailure ??= await stampAndLog(save, written.saved.filter(hasCard));
    await postWip(save, written.saved.filter(isMoving));
  };
  // Rows in a row that were saved only outside a transaction. One is a bad row;
  // two is a cause they share, and splitting down to every row would take too long.
  let savedAlone = 0;
  /** A group that fails is split, in order, down to the row at fault. That row goes step by
   *  step, and once `savedAlone` is 2 so does each chunk after it: a crash can then leave
   *  the cards of one chunk without their WIP. */
  const writeTogether = async (group: number[][], written: Written): Promise<void> => {
    if (outOfTime()) return;
    const indexes = group.flat();
    const before = longestChunkMs;
    let part = nothingWritten();
    const cardIds = indexes.flatMap((index) => rows[index].body.jobCardId ?? []);
    if (savedAlone < 2 && (await inOneTransaction(c, cardIds, () => writeGroup(group, part)))) {
      if (part.saved.length > 0) savedAlone = 0;
    } else {
      for (const index of indexes) delete outcomes[index];
      // The undone try does not count as a chunk. Never 0: that lifts the time limit.
      longestChunkMs = Math.max(before, 1);
      if (group.length > 1 || (savedAlone < 2 && indexes.length > 1)) {
        const parts = group.length > 1 ? halves(group) : halves(indexes).map((half) => [half]);
        for (const half of parts) await writeTogether(half, written);
        return;
      }
      part = nothingWritten();
      try {
        await writeGroup(group, part);
      } catch (err) {
        failRows(save, indexes, err, outcomes);
      }
      if (part.saved.length > 0) savedAlone++;
    }
    written.saved.push(...part.saved);
    for (const [id, cards] of part.cards) written.cards.set(id, cards);
    for (const [id, card] of part.newer) written.newer.set(id, card);
  };
  for (const group of groupChunks(chunks, rows)) {
    if (outOfTime()) continue;
    const written = nothingWritten();
    try {
      await (postsStock && rows.length > 1 && db.allOrNothing ? writeTogether : writeGroup)(group, written);
      const postStartedAt = Date.now();
      await postSaved(save, written.saved, materialDraws(written, written.saved, turnOf));
      longestPostMs = Math.max(longestPostMs, Date.now() - postStartedAt);
    } catch (err) {
      failRows(save, group.flat(), err, outcomes);
    }
    saved.push(...written.saved);
  }
  // Once for the whole request, so an order whose cards sat in several waves is
  // finished once. Also after a failed chunk: the cards saved before it count.
  for (let at = 0; at < saved.length; at += CHUNK_ROWS) {
    const rowsToFinish = saved.slice(at, at + CHUNK_ROWS);
    try {
      await finishOrdersOf(save, rowsToFinish);
      for (const { index, movementErrors } of rowsToFinish) outcomes[index] ??= { ok: true, movementErrors };
    } catch (err) {
      failRows(save, rowsToFinish.map(({ index }) => index), err, outcomes);
    }
  }
  // Pieces that undone steps put back go to the other orders that want them.
  // Also after a failed chunk: the pieces are back in stock already.
  await offerStockToOrders(c, { codes: [...new Set(save.backInStock.codes)], notTo: save.backInStock.from });
  if (stampFailure) throw stampFailure;
  // No outcome by now: the time ran out before its chunk.
  for (const index of rows.keys()) {
    outcomes[index] ??= held.has(index)
      ? { ok: true, movementErrors: [] }
      : refuse(c, 503, {
          error: "Not saved: this selection is too large for one go. Apply it again to finish the rest.",
        });
  }
  // Google Sheets sync — fire-and-forget. Push the freshly-updated JC
  // row to its dept tab so the spreadsheet stays mirror-accurate. Helper
  // silently no-ops when GOOGLE_SHEETS_SA_KEY is missing; failures are
  // logged but never void this UPDATE. See docs/SHEETS-SYNC.md.
  const sheetRows = saved.filter(hasCard);
  if (sheetRows.length > SHEET_SYNC_CAP) {
    console.warn(`[sheets-sync] skipped ${sheetRows.length - SHEET_SYNC_CAP} of ${sheetRows.length} cards`);
  }
  for (const { change, existing } of sheetRows.slice(0, SHEET_SYNC_CAP)) {
    scheduleFireAndForget(c, fireAndForgetSyncJc(c, change.updated, existing));
  }
  // A 500 may have come after its card was written.
  if (outcomes.some((o) => o.ok || o.response.status === 500)) {
    // Invalidate every cached GET / read for this org so the operator's own
    // edit is reflected on the very next list fetch. Mirror the scan path: bump
    // the KV version key AND mark the dept-sheet snapshot stale. Bumping the KV
    // version alone left the Layer-2 snapshot serving the pre-edit row for up to
    // ~1-3 min, which the operator saw as their just-removed completion date /
    // PIC flickering back in, then vanishing again once the snapshot finally
    // caught up (BUG-2026-06-09-005). Best-effort: the row is already committed,
    // so a cache hiccup must never 500 the save.
    const orgId = getOrgId(c);
    try {
      await invalidateProductionListCaches(c, orgId);
    } catch (err) {
      console.warn(
        "[applyPoUpdates] cache invalidation failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return outcomes;
}

/** Cards with their stamps, events and WIP stock, all stored or none: a card left
 *  COMPLETED without its WIP looks like one posted long ago. False: it failed. */
async function inOneTransaction(c: Context<Env>, cardIds: string[], write: () => Promise<void>): Promise<boolean> {
  const db = c.var.DB as Required<TransactingDb>;
  try {
    await db.allOrNothing(async (tx) => {
      // The request has one connection: a query beside the transaction would wait for it forever.
      c.set("DB", tx as unknown as D1Database);
      // In one order, so two saves of the same cards wait for each other instead of deadlocking.
      await c.var.DB
        .prepare(`SELECT id FROM job_cards WHERE id IN (${marks(cardIds)}) ORDER BY id FOR UPDATE`)
        .bind(...cardIds)
        .all();
      await write();
    });
    return true;
  } catch (err) {
    console.error("[inOneTransaction] undone, trying smaller parts", errorText(err));
    return false;
  } finally {
    c.set("DB", db);
  }
}

export async function applyPoUpdate(
  c: Context<Env>,
  id: string,
): Promise<Response> {
  const [outcome] = await applyPoUpdates(c, [{ id, body: await c.req.json() }], { single: true });
  if (!outcome.ok) return outcome.response;
  const { movementErrors } = outcome;
  const fresh = await fetchPO(c.var.DB, id);

  // Additive: absent when everything cascaded cleanly, so no existing caller
  // changes behaviour. Present means the DOCUMENT saved but a downstream
  // movement did not — the shape Houzs-ERP's api-fetch-hardening COE calls
  // "doc posted, stock never moved".
  return c.json(
    movementErrors.length > 0
      ? { success: true, data: fresh, movementErrors }
      : { success: true, data: fresh },
  );
}

const refuse = (
  c: Context<Env>,
  status: 403 | 404 | 409 | 500 | 503,
  payload: { error: string; code?: string },
): Extract<PoUpdateOutcome, { ok: false }> => ({ ok: false, response: c.json({ success: false, ...payload }, status) });

/** A single PUT / PATCH throws; a bulk save answers on each row that has no answer yet. */
function failRows(save: PoSave, indexes: number[], err: unknown, outcomes: PoUpdateOutcome[]): void {
  if (save.solo) throw err;
  const error = errorText(err);
  console.error("[applyPoUpdates] failed", { rows: indexes.length, err: error });
  for (const index of indexes) outcomes[index] ??= refuse(save.c, 500, { error });
}

async function loadWorkerNames(
  db: D1Database,
  bodies: PoUpdateBody[],
): Promise<Map<string, string>> {
  const ids = new Set(bodies.flatMap((b) => [b.pic1Id, b.pic2Id]).filter((id) => !!id));
  if (ids.size === 0) return new Map();
  const res = await db
    .prepare(`SELECT id, name FROM workers WHERE id IN (${marks([...ids])})`)
    .bind(...ids)
    .all<{ id: string; name: string }>();
  return new Map((res.results ?? []).map((w) => [w.id, w.name]));
}

const HELD_FIELDS = [
  "status", "completedDate", "dueDate", "pic1Id", "pic2Id", "rackingNumber", "actualMinutes", "distributedAt",
] as const;

/** Rows of orders whose cards already hold every value sent for them. An order
 *  with any row still to save is left whole, so its rows keep their order. */
async function rowsAlreadyHeld(
  db: D1Database,
  rows: { id: string; body: PoUpdateBody }[],
): Promise<Set<number>> {
  const cardIds = rows.flatMap(({ body }) => body.jobCardId ?? []);
  if (cardIds.length === 0) return new Set();
  const cards = await freshAll<JobCardRow>(
    db,
    db.prepare(`SELECT * FROM job_cards WHERE id IN (${marks(cardIds)})`).bind(...cardIds),
  );
  const byId = new Map(cards.map((card) => [card.id, card]));
  const holds = ({ body }: { body: PoUpdateBody }): boolean => {
    const card = byId.get(body.jobCardId ?? "");
    const sent = HELD_FIELDS.filter((k) => body[k] !== undefined);
    return (
      !!card &&
      sent.length > 0 &&
      body.targetEndDate === undefined &&
      body.stockedIn === undefined &&
      sent.every((k) => (card[k] ?? "") === (body[k] ?? ""))
    );
  };
  const pending = new Set(rows.filter((row) => !holds(row)).map((row) => row.id));
  return new Set(rows.flatMap((row, index) => (pending.has(row.id) ? [] : [index])));
}

/**
 * Row numbers grouped into waves that run one after another. Two rows of one
 * card, or two that set the same order's own fields, never share a wave, so the
 * last one sent wins. When a row moves a status, two rows of one order never do
 * either, so with "complete the earlier step too" the later step's sequence
 * check sees the earlier one done (PRD T-013 R6). The same goes for Fab Cut /
 * Fab Sew cards of one sofa set and fabric, whose cut can be on another order.
 * Waves order the card WRITES only: stock is posted once per group, in the order
 * saved, and `sewnBefore` gives each Fab Sew card the state before it.
 */
async function planWaves(
  db: D1Database,
  rows: { id: string; body: PoUpdateBody }[],
): Promise<number[][]> {
  const cutOf = new Map<string, string>();
  const movingIds = rows.flatMap(({ body }) => (body.status && body.jobCardId ? [body.jobCardId] : []));
  if (rows.length > 1 && movingIds.length > 0) {
    const cards = await fetchInChunks<{ id: string; doc: string | null; fabricCode: string | null }>(
      db,
      (ph) =>
        `SELECT jc.id, COALESCE(po.salesOrderId, po.consignmentOrderId, po.companySOId, po.companyCOId) AS doc, po.fabricCode
           FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
          WHERE jc.id IN (${ph}) AND jc.departmentCode IN ('FAB_CUT', 'FAB_SEW') AND po.itemCategory = 'SOFA'`,
      movingIds,
      [],
      [],
      1000,
    );
    for (const card of cards) {
      if (card.doc) cutOf.set(card.id, `cut:${card.doc}|${card.fabricCode ?? ""}`);
    }
  }
  const movesStatus = rows.some(({ body }) => body.status);
  const waves: number[][] = [];
  const nextWave = new Map<string, number>();
  rows.forEach(({ id, body }, index) => {
    const cut = cutOf.get(body.jobCardId ?? "");
    const keys = [`card:${body.jobCardId ?? ""}`];
    if (movesStatus || setsOrderFields(body)) keys.push(`order:${id}`);
    if (cut) keys.push(cut);
    const wave = Math.max(...keys.map((key) => nextWave.get(key) ?? 0));
    for (const key of keys) nextWave.set(key, wave + 1);
    (waves[wave] ??= []).push(index);
  });
  return waves;
}

/** Chunks that are read once and posted once, together. Two rows of one card never
 *  share a group: the second is judged on what the first one posted. */
function groupChunks(chunks: number[][], rows: { body: PoUpdateBody }[]): number[][][] {
  const groups: number[][][] = [];
  let cards = new Set<string>();
  let size = 0;
  for (const chunk of chunks) {
    const ids = chunk.flatMap((index) => rows[index].body.jobCardId ?? []);
    if (groups.length === 0 || size + chunk.length > CHUNK_ROWS || ids.some((id) => cards.has(id))) {
      groups.push([]);
      cards = new Set();
      size = 0;
    }
    groups[groups.length - 1].push(chunk);
    for (const id of ids) cards.add(id);
    size += chunk.length;
  }
  return groups;
}

/** What the chunks of a group are judged against. */
type GroupReads = {
  orders: Map<string, ProductionOrderRow>;
  /** Every card of each order: for the wip cascade and the sequence lock. */
  cards: Map<string, JobCardRow[]>;
  /** The same plus the merged cut that covers them, for orders the lock looks at. */
  lockCards: Map<string, SequenceCard[]>;
  /** Cards written, or read again, since then, by id. */
  newer: Map<string, JobCardRow>;
};

async function loadGroup(db: D1Database, rows: { id: string; body: PoUpdateBody }[]): Promise<GroupReads> {
  const ids = [...new Set(rows.map((r) => r.id))];
  // In a transaction: an earlier group of this request may have just written
  // these rows, and Hyperdrive can answer a plain repeated SELECT from its cache.
  const [orderRes, cardRes] = await db.batch<unknown>([
    db.prepare(`SELECT * FROM production_orders WHERE id IN (${marks(ids)})`).bind(...ids),
    db.prepare(`SELECT * FROM job_cards WHERE productionOrderId IN (${marks(ids)})`).bind(...ids),
  ]);
  const cards = new Map<string, JobCardRow[]>(ids.map((id) => [id, []]));
  for (const card of cardRes.results as JobCardRow[]) cards.get(card.productionOrderId)?.push(card);
  const gated = rows.filter(({ body }) => body.jobCardId && transitionConsumesUpstream(body.status));
  return {
    orders: new Map((orderRes.results as ProductionOrderRow[]).map((po) => [po.id, po])),
    cards,
    lockCards: await withCoveringFabCuts(db, new Map(gated.map(({ id }) => [id, cards.get(id) ?? []]))),
    newer: new Map(),
  };
}

/** Check and write the cards of one chunk. A card somebody else changed since it
 *  was read is not written: it is read, checked and written again, so neither
 *  save is lost. Answers the rows it saved; the others get their outcome here. */
async function writeChunk(
  save: PoSave,
  reads: GroupReads,
  rows: ChunkRow[],
  outcomes: PoUpdateOutcome[],
): Promise<SavingRow[]> {
  const saved: SavingRow[] = [];
  let left = rows;
  try {
    for (let attempt = 1; left.length > 0; attempt++) {
      const tried = await tryWriteChunk(save, reads, left, outcomes);
      saved.push(...tried.saved);
      left = tried.heldBack.map(({ index, existing, body }) => ({ index, id: existing.id, body }));
      await readAgain(save, reads, tried.heldBack, attempt === MAX_WRITE_ATTEMPTS, outcomes);
      left = left.filter(({ index }) => !outcomes[index]);
    }
  } catch (err) {
    // What an earlier try wrote stays saved.
    failRows(save, left.map(({ index }) => index), err, outcomes);
  }
  return saved;
}

/** Read the cards a write left out again, and refuse the ones not worth another
 *  try: held back by a reopened earlier step, or changed at every try. */
async function readAgain(
  save: PoSave,
  reads: GroupReads,
  heldBack: SavingCard[],
  isLastTry: boolean,
  outcomes: PoUpdateOutcome[],
): Promise<void> {
  if (heldBack.length === 0) return;
  const { c } = save;
  const fresh = await loadGroup(c.var.DB, heldBack.map(({ existing, body }) => ({ id: existing.id, body })));
  for (const [id, order] of fresh.orders) reads.orders.set(id, order);
  for (const card of [...fresh.cards.values()].flat()) reads.newer.set(card.id, card);
  for (const { index, existing, change: { jcRow } } of heldBack) {
    const now = fresh.cards.get(existing.id)?.find((card) => card.id === jcRow.id);
    const changed =
      !now ||
      isLocked(fresh.orders.get(existing.id)) ||
      GUARDED.some((field) => (now[field] ?? null) !== (jcRow[field] ?? null));
    if (!changed) outcomes[index] = { ok: false, response: await sequenceRaceRefusal(c.var.DB, c, jcRow) };
    else if (isLastTry) {
      outcomes[index] = refuse(c, 409, {
        code: "CARD_CHANGED",
        error: "Not saved: someone else is changing this card. Reload and try again.",
      });
    }
  }
}

/** One try: the rows saved, and the cards the write left out. */
async function tryWriteChunk(
  save: PoSave,
  reads: GroupReads,
  rows: ChunkRow[],
  outcomes: PoUpdateOutcome[],
): Promise<{ saved: SavingRow[]; heldBack: SavingCard[] }> {
  const db = save.c.var.DB;
  const nowIso = new Date().toISOString();
  // `today` still feeds completed_date, which is date-only BY DESIGN and stays
  // that way. What was missing is the instant beside it — `nowIso` is now also
  // stored, in job_cards.completed_at.
  const today = todayYmdMY();

  const checked = await checkRows(save, reads, rows, { nowIso, today }, outcomes);
  const writing = checked.filter(hasCard);
  let written = new Map<string, number>();
  try {
    written = await writeJobCards(db, writing);
  } catch (err) {
    if (save.solo) throw err;
    // One bad value fails the whole statement and nothing is written: write card
    // by card, so only its row fails.
    for (const row of writing) {
      try {
        for (const [id, at] of await writeJobCards(db, [row])) written.set(id, at);
      } catch (rowErr) {
        outcomes[row.index] = refuse(save.c, 500, { error: errorText(rowErr) });
      }
    }
  }
  const saved: SavingRow[] = [];
  const heldBack: SavingCard[] = [];
  for (const row of checked) {
    if (outcomes[row.index]) continue;
    if (hasCard(row)) {
      const { updated } = row.change;
      const writtenAt = written.get(updated.id);
      if (writtenAt === undefined) {
        heldBack.push(row);
        continue;
      }
      row.change.writtenAt = writtenAt;
      reads.newer.set(updated.id, updated);
    }
    saved.push(row);
  }
  return { saved, heldBack };
}

/** What else follows from the saved cards of one group: rack, labour, material.
 *  Applying again posts whatever is missing of it. */
async function postSaved(save: PoSave, saved: SavingRow[], draws: MaterialDraw[]): Promise<void> {
  const db = save.c.var.DB;
  const cards = saved.filter(hasCard);
  if (cards.length === 0) return;

  await writeSentAuditAndRack(save.c, cards);

  const moving = cards.filter(isMoving);
  const labor = await preloadPostings(save, moving);
  if (labor) {
    try {
      await postJobCardsLabor(db, labor);
    } catch (err) {
      // Nothing was written: postCardLabor posts these card by card.
      console.error("[postJobCardsLabor] failed", err instanceof Error ? err.message : String(err));
    }
  }
  for (const row of moving) await postCardLabor(db, row, labor);
  // Without the preload (one card), or in PREVIEW, finishing the order asks for its rest itself.
  const live = save.consume?.mode === "LIVE";
  await postMaterial(db, draws.filter(({ jobCard }) => jobCard || live), save.consume);
}

/** Answers why a single PATCH's stamps failed. */
async function stampAndLog(save: PoSave, cards: SavingCard[]): Promise<unknown> {
  if (cards.length === 0) return undefined;
  const db = save.c.var.DB;
  let stampFailure: unknown;
  // A failed scan-stamp write must not also cost the cards their stock postings.
  // Retry card by card; a single PATCH reports the failure after those postings.
  try {
    await writePieceStamps(db, cards);
  } catch {
    for (const row of cards) {
      try {
        await writePieceStamps(db, [row]);
      } catch (err) {
        console.error("[writePieceStamps] failed", { jobCardId: row.change.updated.id, err: errorText(err) });
        if (save.solo) stampFailure = err;
        else row.movementErrors.push(`Scan stamps not updated: ${errorText(err)}`);
      }
    }
  }

  // Phase 6 — parallel event log. Diff the JC snapshot before/after and
  // append one row per field that actually changed. `actorUserId` is
  // stashed on the Hono ctx by authMiddleware; for worker-portal calls
  // it's absent (the PIN flow mounts under /api/worker/* which bypasses
  // the dashboard auth gate), so actorUserId may legitimately be null.
  // Source is 'ui' here; the shop-floor scan handlers write 'scan'.
  await recordJobCardEvents(
    db,
    cards.flatMap(({ change }) =>
      diffJobCardEvents(change.jcRow, change.updated, {
        actorUserId:
          (save.c.get as unknown as (k: string) => string | undefined)("userId") ?? null,
        actorName: null,
        source: "ui",
      }),
    ),
  );
  return stampFailure;
}

/** What the saved cards mean for their orders: department, roll-up, finished
 *  goods, then the SO / CO. */
async function finishOrdersOf(save: PoSave, saved: SavingRow[]): Promise<void> {
  const db = save.c.var.DB;
  const nowIso = new Date().toISOString();
  const cards = saved.filter(hasCard);
  // Same rule for the order writes: the cards are saved, so log and carry on to
  // the roll-up and the document cascades.
  try {
    await writeOrderFields(db, saved, nowIso);
  } catch (err) {
    if (save.solo) throw err;
    console.error("[writeOrderFields] failed", errorText(err));
    for (const { body, movementErrors } of saved) {
      if (setsOrderFields(body)) {
        movementErrors.push(`Order fields not saved: ${errorText(err)}`);
      }
    }
  }
  const poIds = [...new Set(saved.map((row) => row.existing.id))];
  let reads: RollUpReads | undefined;
  try {
    reads = await loadRollUpReads(db, poIds);
  } catch (err) {
    // The two steps below then each read for themselves.
    console.error("[loadRollUpReads] failed", errorText(err));
  }
  if (cards.length > 0) {
    try {
      await refreshCurrentDepartments(db, [...new Set(cards.map((row) => row.existing.id))], nowIso, reads?.cards);
    } catch (err) {
      if (save.solo) throw err;
      console.error("[refreshCurrentDepartments] failed", errorText(err));
    }
  }

  // Roll-up: derive PO.status + PO.progress + PO.completedDate off the
  // post-UPDATE JC view. Skips ON_HOLD / CANCELLED. Only writes when
  // something actually changed.
  let rollUps = new Map<string, PoRollUp>();
  try {
    rollUps = await recomputePoStatusesAndProgress(db, poIds, reads);
  } catch (err) {
    console.error("[recomputePoStatusAndProgress] cascade failed", { poIds, err: errorText(err) });
  }
  const documents = planDocumentCascades(save, saved, rollUps);
  const finished = documents.flatMap((doc) => doc.completed);
  const { failed, shortages } = await postProductionOrdersCompletion(db, finished.map((po) => po.id), save.consume);
  // The row that finished an order is its last one.
  const report = (poId: string, ...errors: string[]) =>
    cards.findLast((row) => row.existing.id === poId)?.movementErrors.push(...errors);
  for (const [poId, short] of shortages) report(poId, ...short.map(shortageText));
  for (const [poId, err] of failed) {
    console.error("[postProductionOrdersCompletion] failed", { poId, err: errorText(err) });
    report(poId, `Finished goods not posted: ${errorText(err)}`);
  }
  await cascadeCompleted(db, finished);
  // After the finished orders: this check can take back the READY_TO_SHIP they set.
  const anyOrders = documents.map((doc) => doc.anyOrder);
  await cascadeReadiness(db, "salesOrderId", anyOrders);
  await cascadeReadiness(db, "consignmentOrderId", anyOrders);
  for (const doc of documents) await cascadeRolledBack(save.c, doc);
}

const ORDER_FIELDS = ["targetEndDate", "rackingNumber", "stockedIn"] as const;
const setsOrderFields = (body: PoUpdateBody): boolean => ORDER_FIELDS.some((field) => body[field] !== undefined);
const isMoving = (row: SavingRow): row is SavingCard => hasCard(row) && !!row.body.status;
const hasCard = (row: SavingRow): row is SavingCard => row.change !== null;
const isLocked = (po: ProductionOrderRow | undefined): boolean => po?.status === "ON_HOLD" || po?.status === "CANCELLED";
const isDoneStatus = (status: string | undefined): boolean => status === "COMPLETED" || status === "TRANSFERRED";
const isFinished = ({ body }: SavingRow): boolean => isDoneStatus(body.status);

/** Does the body say who did the step, or when? */
const editsWork = (body: PoUpdateBody): boolean =>
  !!body.jobCardId &&
  (body.status !== undefined || body.completedDate !== undefined || body.pic1Id !== undefined || body.pic2Id !== undefined);
const undoesStep = (card: JobCardRow, body: PoUpdateBody): boolean =>
  isDoneStatus(card.status) &&
  ((!!body.status && !isDoneStatus(body.status)) || (body.completedDate !== undefined && !body.completedDate));
const namesWorker = (body: PoUpdateBody): boolean => !!body.pic1Id || !!body.pic2Id;

/** Refuse what may not be saved, work out the rest. */
async function checkRows(
  save: PoSave,
  reads: GroupReads,
  rows: ChunkRow[],
  now: { nowIso: string; today: string },
  outcomes: PoUpdateOutcome[],
): Promise<SavingRow[]> {
  const { c } = save;
  const db = c.var.DB;
  const { orders, newer } = reads;
  const cardOf = new Map([...reads.cards.values()].flat().map((card) => [card.id, card]));
  const deadStock = await deadStockOrdersAmong(db, rows.filter(({ body }) => editsWork(body)).map(({ id }) => id));
  const filledFromStock = await cardsFilledFromSpare(
    db,
    rows.flatMap(({ body }) => {
      const card = cardOf.get(body.jobCardId ?? "");
      return card && undoesStep(card, body) ? [card.id] : [];
    }),
  );
  const stockSteps = await stockFilledAmong(
    db,
    rows.flatMap(({ body }) => {
      const card = cardOf.get(body.jobCardId ?? "");
      return card && namesWorker(body) && !undoesStep(card, body) ? [card] : [];
    }),
  );
  const checked: SavingRow[] = [];
  for (const { index, id, body } of rows) {
    const existing = orders.get(id);
    if (!existing) {
      outcomes[index] = refuse(c, 404, { error: "Production order not found" });
      continue;
    }
    // Cascade lock — once a Delivery Order (or Consignment Note) references
    // the parent SO/CO, the PO's identity (quantity, productCode, dueDate)
    // is committed downstream and edits would corrupt the shipment trail.
    // Job-card status flips and per-PIC scans bypass the lock — those are
    // operational-flow events, not PO identity edits. Identity edits go
    // through body.quantity / body.productCode / body.targetEndDate / body.poNo.
    const isIdentityEdit =
      body.quantity != null ||
      body.productCode != null ||
      body.targetEndDate != null ||
      body.poNo != null;
    if (isIdentityEdit) {
      const lockMsg = await checkProductionOrderLocked(db, id);
      if (lockMsg) {
        outcomes[index] = { ok: false, response: c.json(lockedResponse(lockMsg), 403) };
        continue;
      }
    }
    const cards = (reads.cards.get(id) ?? []).map((card) => newer.get(card.id) ?? card);
    const row: SavingRow = { index, body, existing, cards, change: null, movementErrors: [] };
    if (!body.jobCardId) {
      checked.push(row);
      continue;
    }
    const found = cards.find((j) => j.id === body.jobCardId);
    if (!found) {
      outcomes[index] = refuse(c, 404, { error: "Job card not found" });
      continue;
    }
    let jcRow: JobCardRow = found;

    // ---- PO lock guard -----------------------------------------------------
    // If the parent PO is ON_HOLD or CANCELLED, reject any job-card mutation
    // from this endpoint. Mirrors the scan-complete guard so the shop floor
    // and admin PATCH path agree: paused/cancelled work cannot advance until
    // the SO supervisor resumes or reopens the order.
    if (isLocked(existing)) {
      outcomes[index] = refuse(c, 409, {
        code: "PO_LOCKED",
        error: `Cannot modify job card — parent PO is ${existing.status}.`,
      });
      continue;
    }

    // ---- Finished dead stock: nobody worked on it, so nothing to edit ------
    // A date or a worker here would count as output and pay. Racks may change.
    if (editsWork(body) && deadStock.has(id)) {
      outcomes[index] = { ok: false, response: c.json(DEAD_STOCK_LOCKED, 409) };
      continue;
    }

    // ---- A step filled from WIP stock carries no worker --------------------
    if (stockSteps.has(jcRow.id)) {
      outcomes[index] = { ok: false, response: c.json(NO_WORKER_ON_STOCK_STEP, 409) };
      continue;
    }

    // ---- Undoing a step filled from spare WIP ------------------------------
    // The piece goes back to spare with ALL its steps, in one transaction. The
    // ordinary undo must not run on such a card: it would take the order's
    // stock off without returning the piece. The return re-opens the card, so
    // its order's cards are read again and the rest of the edit applies to them.
    // It is saved only after the upstream check below has let the edit through.
    let spareBack: SpareReturnPlan | null = null;
    if (undoesStep(jcRow, body) && filledFromStock.has(jcRow.id)) {
      const back = await planSpareReturn(
        db, getOrgId(c), { jobCardId: jcRow.id }, "Completion undone", await spareActor(c),
      );
      if (back.refusal) {
        outcomes[index] = refuse(c, 409, { code: "UNDO_LATER_STEP_FIRST", error: back.refusal });
        continue;
      }
      if (back.statements.length > 0) spareBack = back;
    }

    // ---- Upstream sequence lock -------------------------------------------
    // Restored 2026-09-06, on the owner's instruction — 「上一道工序还没 mark
    // complete，系统应该锁起来」 — and satisfying the condition the 2026-04-26
    // disable-comment set for its own return: "Will be restored once the lock
    // chain is derived from the actual BOM template at runtime."
    //
    // It is. `sequence-lock.ts` reads `branchKey`, which `bom-wip-breakdown.ts`
    // stamps from the BOM tree, so the two faults that killed the earlier
    // attempts are both gone:
    //
    //   · 2026-04-26 — the wipKey+sequence predicate ignored branches and
    //     409'd the fabric branch when Wood Cut completed. Branches are now
    //     independent, and a convergence step (empty branchKey) is the ONLY
    //     thing that waits for all of them.
    //   · 2026-06-08 — `prerequisiteMet` was stale. It is not read at all.
    //
    // A PURE DATE EDIT is never blocked (only a transition that actually
    // consumes upstream WIP is), and the block is escapable — see
    // gateJobCardSequence. A lock with no way out is one the floor routes
    // around. One helper for every path (PRD T-013 R5), not a copy per screen.
    let guardIds: string[] = [];
    if (transitionConsumesUpstream(body.status)) {
      save.actor ??= await resolveSequenceActor(db, c);
      // Judged as the order will be once the spare piece has gone back.
      const reopened = new Set(spareBack?.cardIds ?? []);
      const afterReturn = <Card extends { id: string; status?: string | null }>(j: Card): Card =>
        reopened.has(j.id) ? { ...j, status: "WAITING", completedDate: null } : j;
      const gate = await gateJobCardSequence(db, c, {
        productionOrderId: id,
        cards: [afterReturn(jcRow)],
        siblings: reads.lockCards.get(id)?.map((card) => afterReturn(newer.get(card.id) ?? card)),
        siblingsHaveFabCut: true,
        body,
        actor: save.actor,
      });
      if (gate.response) {
        outcomes[index] = { ok: false, response: gate.response };
        continue;
      }
      guardIds = gate.guardIds;
    }

    // An extra piece that went into stock comes out, or the undo is refused
    // because an order already used it. After every other check: this writes.
    if (existing.isStock && undoesStep(jcRow, body) && body.status && !isDoneStatus(body.status)) {
      const out = await takeStockPieceBack(db, getOrgId(c), jcRow.id, await spareActor(c));
      if (!out.ok) {
        outcomes[index] = refuse(c, 409, { code: "STOCK_PIECE_USED", error: out.error });
        continue;
      }
    }
    if (spareBack) {
      await db.batch(spareBack.statements);
      save.backInStock.codes.push(...spareBack.returned.map((r) => r.wipCode));
      save.backInStock.from.push(id);
      row.cards = await freshAll<JobCardRow>(
        db,
        db.prepare("SELECT * FROM job_cards WHERE productionOrderId = ?").bind(id),
      );
      jcRow = row.cards.find((j) => j.id === body.jobCardId) ?? jcRow;
    }

    // Read once per save, and only when a row is being ticked Sent.
    if (save.sentBy === undefined && sentTransition(jcRow.distributedAt, body.distributedAt) === "sent") {
      save.sentBy = await requestActorName(c);
    }
    checked.push({
      ...row,
      change: { ...changeCard(jcRow, body, { ...now, workerNames: save.workerNames, sentBy: save.sentBy ?? null }), guardIds, writtenAt: null },
    });
  }
  return checked;
}

/** What the body does to one card. Touches no database. */
function changeCard(
  jcRow: JobCardRow,
  body: PoUpdateBody,
  ctx: { nowIso: string; today: string; workerNames: Map<string, string>; sentBy: string | null },
): Omit<CardChange, "guardIds" | "writtenAt"> {
  const { nowIso, today, workerNames, sentBy } = ctx;
  // BUG-2026-04-27-020: true when this edit rolls a UPHOLSTERY JC out of a DONE
  // state, so the SO-rollback companion to cascadeUpholsteryToSO fires after
  // the JC + PO UPDATEs commit.
  let uphRollback = false;
  // Mutate a shallow copy — writeJobCards writes it.
  const updated: JobCardRow = { ...jcRow };
  // Normalise the completion INSTANT onto one key up front. A `SELECT *` row
  // can deliver it as `completedAt` (rename-map folded) or `completed_at`
  // (raw), or not at all on an isolate whose ALTER has not landed yet — and
  // the UPDATE binds a single field, so a value hiding under the other
  // spelling would be silently overwritten with NULL.
  updated.completedAt = readCompletedAt(jcRow);

  if (body.status) {
    updated.status = body.status;
    const isDone = body.status === "COMPLETED" || body.status === "TRANSFERRED";
    const wasDone =
      jcRow.status === "COMPLETED" || jcRow.status === "TRANSFERRED";
    // BUG-2026-04-27-020: detect UPH rollback (DONE → non-DONE on a
    // UPHOLSTERY JC). The SO-rollback helper runs after the PO UPDATE
    // below, mirroring how the forward cascadeUpholsteryToSO is invoked.
    if (
      wasDone &&
      !isDone &&
      (jcRow.departmentCode || "").toUpperCase() === "UPHOLSTERY"
    ) {
      uphRollback = true;
    }
    if (isDone) {
      if (!updated.completedDate) {
        updated.completedDate = today;
        // The card is being observed to complete RIGHT NOW, so this is the
        // one place on the office path where a real instant exists. `today`
        // is the Malaysia date of that same `nowIso` — keep the whole
        // thing here. (Only stamped when we also stamp the date: if the card
        // already carried a date, this transition is a status re-label of an
        // earlier completion, not an observation of one.)
        updated.completedAt = observedCompletionAt(nowIso);
      }
      updated.overdue = "COMPLETED";
    }
    // BUG-2026-05-12: previously this branch auto-cleared completedDate
    // whenever a JC transitioned out of DONE (e.g. status flipped back to
    // WAITING for re-filtering on the production page). Operator domain
    // model treats status as a FILTER label and completedDate as the
    // user-owned source of truth — the system must never silently wipe a
    // date the user explicitly set. Removed the auto-clear entirely. To
    // actually drop a completion date, callers must send
    // `body.completedDate = ""` (or null) explicitly; the block below
    // honours that. Verified in prod via job_card_events audit: 153 COMPLETED_DATE_CLEARED
    // events in 36h, all triggered by COMPLETED -> WAITING status flips,
    // none of which the operator intended to wipe the date.
  }

  // Capture whether this card was completed BEFORE the operator's edit, so an
  // explicit "remove completion date" can also wipe the scan stamps below.
  // Read after the status branch above, so a save with status AND date takes a
  // fresh completion for an old one and stamps no pieces: its labour is then
  // posted without a worker. `stampPieces` (production orders) asks for the
  // state before the edit. The sheet itself is unchanged until the owner decides.
  const jcWasCompleted = body.stampPieces === true ? !!jcRow.completedDate : !!updated.completedDate;
  if (body.completedDate !== undefined) {
    // Guard (owner data-tally audit 2026-07-11): never store a FUTURE
    // completion date — work can't be completed in the future, and a stray
    // future date dates the RM_ISSUE / FG_COMPLETED cost_ledger rows into
    // future months (the 148.7m-BF-in-2026-09 bug). Cap at today; an empty
    // string still clears the date as before.
    const cd = body.completedDate || null;
    updated.completedDate = cd && String(cd).slice(0, 10) > today ? today : cd;
    // An operator typing a date is an ASSERTION about a day, not an
    // observation of an instant — so nothing new is measured here. Keep the
    // instant already on the row only while it still describes the date being
    // written; clearing the date clears it, and re-dating the card to another
    // day drops it (a timestamp contradicting its own date column is worse
    // than no timestamp). Never invent one from the typed date.
    // Reconciled against `updated`, not `jcRow`: when one PATCH carries both
    // `status: COMPLETED` and today's date, the block above has already
    // recorded a genuine observation on `updated`, and reading the pre-edit
    // row here would throw it away.
    updated.completedAt = reconcileCompletedAt(
      updated.completedDate,
      updated.completedAt,
    );
  }

  // Snapshot the PICs BEFORE the body's change is applied, so a PIC swap can
  // be propagated to the piece_pics scan stamps below (the worker "completed
  // products" view credits a worker via piece_pics, not the JC-level pic).
  const oldPic1Id = updated.pic1Id ?? null;
  const oldPic2Id = updated.pic2Id ?? null;

  if (body.pic1Id !== undefined) {
    if (body.pic1Id) {
      updated.pic1Id = body.pic1Id;
      updated.pic1Name = workerNames.get(body.pic1Id) ?? "";
    } else {
      // CLEAR: coerce to null, NOT "". Empty string is not nullish, so the
      // `updated.pic1Id ?? null` bind below kept "" — and piecesDone counts
      // `piece_pics WHERE pic1Id IS NOT NULL`, so a "" stamp still read as
      // "present" and the cleared PIC popped back. Store a real NULL.
      updated.pic1Id = null;
      updated.pic1Name = null;
    }
  }
  if (body.pic2Id !== undefined) {
    if (body.pic2Id) {
      updated.pic2Id = body.pic2Id;
      updated.pic2Name = workerNames.get(body.pic2Id) ?? "";
    } else {
      // CLEAR → real NULL (see the pic1 note above).
      updated.pic2Id = null;
      updated.pic2Name = null;
    }
  }

  if (body.actualMinutes !== undefined) {
    updated.actualMinutes = body.actualMinutes;
  }
  // A hand-typed due date always saves, Sent or not (owner 2026-12-23:
  // 「sent了还是可以改duedate」, replacing the 2026-08-03 refusal). Automatic
  // re-dating still leaves Sent cards alone: sales-orders.ts, production-leadtimes.ts.
  if (body.dueDate !== undefined) updated.dueDate = body.dueDate;
  if (body.rackingNumber !== undefined) {
    updated.rackingNumber = body.rackingNumber;
  }
  // distributedAt — ISO string ("now") to mark the JC as sent to floor;
  // null to untick. The dept-sheet operator clicks the "Sent" checkbox
  // and the FE sends the resolved value. Schema column added by
  // ensurePendingMigrations on first PATCH per isolate.
  if (body.distributedAt !== undefined) {
    updated.distributedAt = body.distributedAt;
  }
  // Who ticked Sent: the server stamps the signed-in user on a tick and clears
  // it on an untick. Never taken from the body.
  const sentMove = sentTransition(jcRow.distributedAt, updated.distributedAt);
  let distributedBy = jcRow.distributedBy ?? jcRow.distributed_by ?? null;
  if (sentMove === "sent") distributedBy = sentBy;
  else if (sentMove === "unsent") distributedBy = null;
  updated.distributedBy = distributedBy;

  return { jcRow, updated, sentMove, distributedBy, jcWasCompleted, oldPic1Id, oldPic2Id, uphRollback };
}

// What a save is decided on and then writes. The other columns it writes follow
// from these: a name from its id, overdue and completedAt from status and date.
const GUARDED = [
  "status", "completedDate", "pic1Id", "pic2Id", "actualMinutes", "dueDate", "rackingNumber", "distributedAt",
] as const;

/** Write the cards in one statement. Answers the ids written, with when. A card
 *  is left out when it is no longer as it was read, its order was put on hold or
 *  cancelled, or an earlier step was reopened. */
async function writeJobCards(db: D1Database, cards: SavingCard[]): Promise<Map<string, number>> {
  if (cards.length === 0) return new Map();
  // Coerce every nullable column to `null` because the Postgres
  // driver rejects `undefined` with UNDEFINED_VALUE. Undefined
  // creeps in for two reasons: (a) a JC row fetched via SELECT *
  // before a self-applying ALTER TABLE landed has the new
  // column key absent from the row object, so spread copies
  // leave it undefined; (b) optional body fields are only
  // assigned in `if (body.X !== undefined)` branches, and an
  // unrelated PATCH path may not initialize them on `updated`
  // at all.
  const values = cards.map(({ change: { jcRow, updated, distributedBy } }) => [
    updated.id,
    updated.status,
    updated.completedDate ?? null,
    updated.completedAt ?? null,
    updated.pic1Id ?? null,
    updated.pic1Name ?? null,
    updated.pic2Id ?? null,
    updated.pic2Name ?? null,
    updated.actualMinutes ?? null,
    updated.dueDate ?? null,
    updated.rackingNumber ?? null,
    updated.overdue ?? null,
    updated.distributedAt ?? null,
    distributedBy,
    ...GUARDED.map((field) => jcRow[field] ?? null),
  ]);
  const asRead = GUARDED.map((field, i) => {
    const column = `v.column${15 + i}`;
    return ` AND job_cards.${field} IS NOT DISTINCT FROM ${field === "actualMinutes" ? `CAST(${column} AS INTEGER)` : column}`;
  }).join("");
  const guards = cards.flatMap(({ change }) => change.guardIds.map((id) => [change.updated.id, id]));
  const written = await db
    .prepare(
      // 2026-05-25: explicit `updated_at` on every JC mutation
      // so the Phase 6 snapshot cache's MAX(job_cards.updated_at)
      // freshness probe sees the bump and invalidates the cached
      // /api/production-orders payload. Without this, batch Apply PIC
      // (and any other PATCH) wrote to job_cards but the next list
      // fetch served stale rows from production_orders_list_snapshot,
      // silently overwriting the FE's optimistic update with the old
      // pic1Id=null. Same fix applied to the production_orders UPDATE
      // path below for symmetry.
      // completedAt travels with completedDate in EVERY statement that writes
      // the date — the two must never be able to disagree. See
      // tests/job-card-completed-at.test.mjs, which fails a completedDate
      // write that leaves completedAt out of the same statement.
      // Everything was read and checked a moment ago; this re-checks it INSIDE
      // the write, the upstream cards included (PRD T-013 R13). If one of them
      // was reopened in between, writeChunk answers 409. Empty guard = nothing
      // upstream to re-check (not a consuming transition, or the operator
      // released the lock and that is audited).
      // clock_timestamp(), not NOW(): that is when the transaction began, before it waited
      // for its cards, so what another user did to one meanwhile would look later than this.
      `UPDATE job_cards SET
         status = v.column2, completedDate = v.column3, completedAt = v.column4,
         pic1Id = v.column5, pic1Name = v.column6, pic2Id = v.column7, pic2Name = v.column8,
         actualMinutes = CAST(v.column9 AS INTEGER), dueDate = v.column10,
         rackingNumber = v.column11, overdue = v.column12,
         distributedAt = v.column13, distributed_by = v.column14,
         updated_at = clock_timestamp()
       FROM (VALUES ${tuples(values)}) AS v
       WHERE job_cards.id = v.column1${sequenceGuardPairsSql(guards)}${asRead}
         AND NOT EXISTS (SELECT 1 FROM production_orders po
                          WHERE po.id = job_cards.productionOrderId AND po.status IN ('ON_HOLD', 'CANCELLED'))
       RETURNING job_cards.id, clock_timestamp() AS "writtenAt"`,
    )
    .bind(...values.flat(), ...guards.flat())
    .all<{ id: string; writtenAt: string | Date }>();
  return new Map((written.results ?? []).map((r) => [r.id, new Date(r.writtenAt).getTime() / 1000]));
}

async function writeSentAuditAndRack(c: Context<Env>, cards: SavingCard[]): Promise<void> {
  // Each Sent / Unsent click goes to the audit log, so the full history of
  // who sent a line survives an untick. emitAudits never throws.
  await emitAudits(
    c,
    cards.flatMap(({ existing, change: { jcRow, updated, sentMove, distributedBy } }) =>
      sentMove
        ? [{
            resource: "job-cards",
            resourceId: updated.id,
            action: sentMove,
            before: { distributedAt: jcRow.distributedAt ?? null },
            after: {
              distributedAt: updated.distributedAt ?? null,
              distributedBy,
              productionOrderId: existing.id,
              departmentCode: jcRow.departmentCode ?? null,
            },
          }]
        : [],
    ),
  );

  // Mirror the rack assignment through the shared writer so the Warehouse
  // rack_items occupancy is populated — the office dropdown now shows the
  // piece under its rack in the Warehouse grid, exactly like the /p/ + worker
  // scans (owner 2026-06-25 (B): set Rack 9 → not in Warehouse).
  // writeJobCards already set job_cards.rackingNumber; applyPackingRack
  // re-affirms it (idempotent), mirrors it onto the PO, and writes/moves/
  // clears the one rack_items row. NOT_PACKING cards are a no-op inside the
  // helper. Best-effort — never block the JC mutation on an occupancy hiccup.
  for (const { body, change: { updated } } of cards) {
    if (body.rackingNumber === undefined) continue;
    try {
      await applyPackingRack(c.var.DB, updated.id, body.rackingNumber);
    } catch (e) {
      console.warn(
        "[production-orders PATCH] rack occupancy mirror skipped",
        e,
      );
    }
  }
}

// Rows per INSERT into piece_pics: 8 parameters each, Postgres allows 65,534.
const STAMP_ROWS = 2000;

/** Bring the per-piece scan stamps (piece_pics) in line with the saved cards. */
async function writePieceStamps(db: D1Database, cards: SavingCard[]): Promise<void> {
  const clearIds: string[] = [];
  const stamping: JobCardRow[] = [];
  // [job card, old PIC, new PIC, new name]
  const pic1Moves: (string | null)[][] = [];
  const pic2Moves: (string | null)[][] = [];
  for (const { body, change } of cards) {
    const { updated, jcWasCompleted, oldPic1Id, oldPic2Id } = change;
    // BUG-2026-06-08 (scan ↔ production sync): when the operator REMOVES the
    // completion on the production page (clears completedDate) on a card that
    // was completed, ALSO clear the underlying piece_pics scan stamps. The
    // card's completion % is re-derived from those stamps, so without this the
    // cleared card "jumps back to complete" on the next refetch (and the PIC,
    // aggregated from the same stamps, reappears). This makes the production-
    // page "undo" reach the scan layer the worker filled. Targeted: only fires
    // on an explicit date-removal of a previously-completed card, so valid
    // IN_PROGRESS partial scans are untouched.
    if (body.completedDate !== undefined && !body.completedDate && jcWasCompleted) {
      clearIds.push(updated.id);
    }

    // BUG-2026-06-08-008 (scan ↔ production sync, the SET mirror of the CLEAR
    // branch above): when the operator SETS a completion on the production page
    // — the card transitions from not-completed to completed and a PIC is
    // recorded — ALSO stamp the underlying piece_pics so the worker phone sees
    // the card as done. The phone's "already done" pre-check AND the backend
    // scan-complete no-op both key off piece_pics (pic1Id IS NOT NULL), NOT the
    // card status, so without this a dashboard-completed card still lets a
    // worker re-scan + re-Mark-Complete (re-dating it / splitting the credit).
    // We fill ONLY un-scanned pieces with the card's PIC and leave real worker
    // stamps intact, so efficiency attribution is unchanged (it already unions
    // the JC-level PIC). Uses `updated.completedDate` (not body.completedDate)
    // so a status→COMPLETED that auto-set the date above also triggers it.
    if (updated.completedDate && !jcWasCompleted && updated.pic1Id) stamping.push(updated);

    // BUG (PIC change ↔ scan sync): when the PIC is CHANGED — not the completion
    // — on a card that STAYS completed, the JC-level pic1Id/pic2Id moved but the
    // piece_pics scan stamps still carry the OLD pic. The worker "completed
    // products" view credits a worker via piece_pics, so the old PIC keeps
    // showing the card (e.g. a PIC removed on the production page still appears
    // as having completed it). Propagate the swap: for this card's pieces stamped
    // with the OLD pic, move them to the NEW pic (or clear when the new pic is
    // null). Pieces a DIFFERENT real scanner filled are left alone (WHERE
    // picXId = old). The SET branch above handles a fresh complete; the CLEAR
    // branch wipes everything on un-complete; this covers the change-in-between.
    if (updated.completedDate && jcWasCompleted) {
      if (oldPic1Id && updated.pic1Id !== oldPic1Id) {
        pic1Moves.push([updated.id, oldPic1Id, updated.pic1Id ?? null, updated.pic1Name ?? ""]);
      }
      if (oldPic2Id && updated.pic2Id !== oldPic2Id) {
        pic2Moves.push([updated.id, oldPic2Id, updated.pic2Id ?? null, updated.pic2Name ?? ""]);
      }
    }

    // BUG (PIC-only clear ↔ scan sync): when a PIC is REMOVED (oldPicId set →
    // new is null) on a card that is NOT completed, the swap branch above does
    // NOT fire (it is gated on `updated.completedDate && jcWasCompleted`), so
    // the matching piece_pics stamp survives. piecesDone counts `piece_pics
    // WHERE pic1Id IS NOT NULL`, so the cleared PIC kept counting as present
    // and popped back on the next refetch. Clear the matching stamp
    // UNCONDITIONALLY on removal — this is the complement of the swap branch
    // (which already clears removed PICs while completed, now that the clear
    // coerces to real NULL). Only fires when the swap branch didn't, so the
    // two never double-run on the same removal. Pieces a DIFFERENT real scanner
    // filled are untouched (WHERE picXId = old).
    const swapHandledRemoval = !!updated.completedDate && jcWasCompleted;
    if (!swapHandledRemoval) {
      if (oldPic1Id && !updated.pic1Id) pic1Moves.push([updated.id, oldPic1Id, null, null]);
      if (oldPic2Id && !updated.pic2Id) pic2Moves.push([updated.id, oldPic2Id, null, null]);
    }
  }

  const stmts: D1PreparedStatement[] = [];
  if (clearIds.length > 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE piece_pics SET pic1Id = NULL, pic1Name = NULL, pic2Id = NULL,
             pic2Name = NULL, completedAt = NULL, lastScanAt = NULL,
             boundStickerKey = NULL WHERE jobCardId IN (${marks(clearIds)})`,
        )
        .bind(...clearIds),
    );
  }
  if (stamping.length > 0) stmts.push(...(await buildCompletionStamps(db, stamping)));
  if (pic1Moves.length > 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE piece_pics SET pic1Id = v.column3, pic1Name = v.column4
             FROM (VALUES ${tuples(pic1Moves)}) AS v
            WHERE piece_pics.jobCardId = v.column1 AND piece_pics.pic1Id = v.column2`,
        )
        .bind(...pic1Moves.flat()),
    );
  }
  if (pic2Moves.length > 0) {
    stmts.push(
      db
        .prepare(
          `UPDATE piece_pics SET pic2Id = v.column3, pic2Name = v.column4
             FROM (VALUES ${tuples(pic2Moves)}) AS v
            WHERE piece_pics.jobCardId = v.column1 AND piece_pics.pic2Id = v.column2`,
        )
        .bind(...pic2Moves.flat()),
    );
  }
  if (stmts.length > 0) await db.batch(stmts);
}

async function buildCompletionStamps(
  db: D1Database,
  cards: JobCardRow[],
): Promise<D1PreparedStatement[]> {
  const ids = cards.map((card) => card.id);
  const res = await db
    .prepare(`SELECT jobCardId, pieceNo, pic1Id FROM piece_pics WHERE jobCardId IN (${marks(ids)})`)
    .bind(...ids)
    .all<{ jobCardId: string; pieceNo: number; pic1Id: string | null }>();
  const slots = new Map<string, { pieceNo: number; pic1Id: string | null }[]>(ids.map((id) => [id, []]));
  for (const slot of res.results ?? []) slots.get(slot.jobCardId)?.push(slot);
  const inserts: unknown[][] = [];
  const fills: unknown[][] = [];
  for (const card of cards) {
    const plan = planCompletionPieceStamps(card.wipQty, slots.get(card.id) ?? []);
    const stamp = [
      card.pic1Id ?? null,
      card.pic1Name ?? "",
      card.pic2Id ?? null,
      card.pic2Name ?? "",
      card.completedDate,
      card.completedDate,
    ];
    for (const pieceNo of plan.insert) inserts.push([card.id, pieceNo, ...stamp]);
    for (const pieceNo of plan.fill) fills.push([card.id, pieceNo, ...stamp]);
  }
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < inserts.length; i += STAMP_ROWS) {
    const rows = inserts.slice(i, i + STAMP_ROWS);
    stmts.push(
      db
        .prepare(
          `INSERT INTO piece_pics
             (jobCardId, pieceNo, pic1Id, pic1Name, pic2Id, pic2Name, completedAt, lastScanAt)
           VALUES ${tuples(rows)}
           ON CONFLICT (jobCardId, pieceNo) DO UPDATE SET
             pic1Id = excluded.pic1Id, pic1Name = excluded.pic1Name, pic2Id = excluded.pic2Id,
             pic2Name = excluded.pic2Name, completedAt = excluded.completedAt,
             lastScanAt = excluded.lastScanAt
           WHERE piece_pics.pic1Id IS NULL`,
        )
        .bind(...rows.flat()),
    );
  }
  for (let i = 0; i < fills.length; i += STAMP_ROWS) {
    const rows = fills.slice(i, i + STAMP_ROWS);
    stmts.push(
      db
        .prepare(
          `UPDATE piece_pics SET pic1Id = v.column3, pic1Name = v.column4, pic2Id = v.column5,
             pic2Name = v.column6, completedAt = v.column7, lastScanAt = v.column8
             FROM (VALUES ${tuples(rows)}) AS v
            WHERE piece_pics.jobCardId = v.column1
              AND piece_pics.pieceNo = CAST(v.column2 AS INTEGER)
              AND piece_pics.pic1Id IS NULL`,
        )
        .bind(...rows.flat()),
    );
  }
  return stmts;
}

/** Read once what labour and material posting would read again for every card:
 *  answers the labour half and adds the material half to `save.consume`. Neither
 *  for one card (it would load every BOM to post one), or when a read fails:
 *  each posting then reads for itself. */
async function preloadPostings(save: PoSave, moving: SavingCard[]): Promise<LaborReads | undefined> {
  const done = moving.filter(isFinished);
  if (done.length < 2) return undefined;
  const db = save.c.var.DB;
  try {
    save.consume ??= { ...(await loadConsumeSettings(db)), state: new Map(), orders: new Map() };
    const { state, orders } = save.consume;
    const labor = await loadLaborReads(db, done.map((row) => row.change.updated.id));
    for (const [id, taken] of await loadConsumeState(db, done.map((row) => row.existing.id))) state.set(id, taken);
    for (const { existing } of done) orders.set(existing.id, existing);
    return labor;
  } catch (err) {
    console.error("[preloadPostings] failed", errorText(err));
    return undefined;
  }
}

/**
 * WIP stock for the saved cards: claim, plan, write. A failure is logged and
 * the save goes on (Bug 3, 2026-04-26: this is inventory bookkeeping and must
 * not void the card the operator saved).
 */
async function postWip(save: PoSave, rows: SavingCard[]): Promise<void> {
  const db = save.c.var.DB;
  if (rows.length === 1) return postCardWip(save.c, db, rows[0]);
  await moveWip(save, db, rows);
  // The one-card path does this inside applyWipInventoryChange. Never throws.
  const extras = rows.filter(({ existing }) => existing.isStock).map(({ change }) => change.updated.id);
  if (extras.length > 0) await syncStockPieces(db, getOrgId(save.c), extras);
}

async function moveWip(save: PoSave, db: D1Database, rows: SavingCard[]): Promise<void> {
  const moved = rows.filter(({ body, change }) => change.jcRow.status !== body.status);
  const claim = (some: SavingCard[]) =>
    claimWipTransitions(
      db,
      some.map(({ body, change: { jcRow, writtenAt } }) => ({ jcId: jcRow.id, from: jcRow.status, to: body.status ?? "", writtenAt })),
      { orgId: getOrgId(save.c), source: "PATCH" },
    );
  let claimed = new Map<string, boolean>();
  try {
    claimed = await claim(moved);
  } catch {
    for (const row of moved) {
      try {
        for (const [id, overtaken] of await claim([row])) claimed.set(id, overtaken);
      } catch (err) {
        logWipFailure(row, err);
      }
    }
  }
  const planning = moved.filter(({ change }) => claimed.has(change.jcRow.id));
  const sewing = planning.filter(({ change }) => isFabSew(change.updated)).map(({ existing }) => existing);
  let fabric: FabricCards | null = null;
  try {
    fabric = await loadFabricCards(db, sewing);
  } catch (err) {
    console.error("[loadFabricCards] failed", errorText(err));
  }
  const plans: { row: SavingCard; moves: WipMove[] }[] = [];
  for (const row of planning) {
    const { body, existing, cards, change: { jcRow, updated } } = row;
    const refreshed = cards.map((j) => (j.id === updated.id ? updated : j));
    try {
      const mine = fabric ?? (await loadFabricCards(db, isFabSew(updated) ? [existing] : []));
      const moves = await planWipMoves(db, existing, updated, body.status ?? "", refreshed, jcRow.status, {
        ...mine,
        sewn: isFabSew(updated) ? sewnBefore(rows.slice(rows.indexOf(row) + 1), mine.sewn) : [],
      });
      plans.push({ row, moves: claimed.get(jcRow.id) ? moves.map(onlyIfThere) : moves });
    } catch (err) {
      logWipFailure(row, err);
    }
  }
  const all = plans.flatMap(({ moves }) => moves);
  // One transaction only when every move adds: a `draw` or `empty` depends on
  // what the moves before it left, so then every card is written move by move.
  if (all.every(isAdding)) {
    try {
      await writeWipMoves(db, all);
      return;
    } catch (err) {
      // Nothing was written: write card by card, so only the one at fault fails.
      console.error("[writeWipMoves] failed", err instanceof Error ? err.message : String(err));
    }
  }
  for (const { row, moves } of plans) {
    try {
      for (const move of moves) await writeWipMove(db, move);
    } catch (err) {
      logWipFailure(row, err);
    }
  }
}

function logWipFailure({ body, existing, change: { updated } }: SavingCard, err: unknown): void {
  console.error("[applyWipInventoryChange] cascade failed", {
    poId: existing.id,
    jobCardId: updated.id,
    dept: updated.departmentCode,
    status: body.status,
    err: err instanceof Error ? err.message : String(err),
  });
}

async function postCardWip(c: Context<Env>, db: D1Database, row: SavingCard): Promise<void> {
  const { body, existing, change: { jcRow, updated, writtenAt } } = row;
  // The one-card path. Logged and swallowed like postWip below (Bug 3): the
  // card is already saved.
  if (body.status) {
    const refreshed = row.cards.map((j) => (j.id === updated.id ? updated : j));
    try {
      // Pass prevStatus (jcRow.status, the pre-update value) so the
      // cascade can detect a DONE → non-DONE rollback and reverse the
      // forward consume + producer-add. See BUG-2026-04-27-002.
      await applyWipInventoryChange(
        db,
        existing,
        updated,
        body.status,
        refreshed,
        jcRow.status,
        { orgId: getOrgId(c), source: "PATCH", writtenAt },
      );
    } catch (err) {
      logWipFailure(row, err);
    }
  }
}

async function postCardLabor(db: D1Database, row: SavingCard, labor: LaborReads | undefined): Promise<void> {
  const { body, existing, change: { updated } } = row;
  // F2 — labor cost posting on job_card COMPLETED/TRANSFERRED transition.
  // Idempotent: postJobCardLabor skips a card that already has LABOR_POSTED in
  // cost_ledger (refType='JOB_CARD'; a bulk save checks its preloaded copy), and
  // labor_post_marks stops two saves posting at once.
  //
  // Same defensive wrap as above — a labor-ledger insert failure must not
  // void the JC status flip. The ledger write is recoverable separately
  // (idempotent re-run via PATCH), so swallowing once is safe.
  if (
    body.status &&
    (body.status === "COMPLETED" || body.status === "TRANSFERRED")
  ) {
    try {
      await postJobCardLabor(db, updated.id, existing.id, labor);
    } catch (err) {
      console.error("[postJobCardLabor] cascade failed", {
        poId: existing.id,
        jobCardId: updated.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

type MaterialDraw = ConsumeAsk & { row: SavingCard };

/** What the cards of a group take from stock, chunk by chunk as the rows were sent: a
 *  chunk's finished cards, then what is left of the orders they finish. This order
 *  decides who gets the last of a cheap batch, so it must be the same when a save is
 *  applied again and its cards are COMPLETED already. */
export function materialDraws(
  reads: Pick<GroupReads, "cards" | "newer">,
  rows: SavingRow[],
  turnOf: Map<number, number> = new Map(),
): MaterialDraw[] {
  const turn = ({ index }: SavingRow): number => turnOf.get(index) ?? 0;
  const sent = [...rows].sort((a, b) => turn(a) - turn(b) || a.index - b.index);
  const done = sent.filter(hasCard).filter(isFinished);
  const cardsOf = new Map<string, SavingCard[]>();
  for (const row of sent.filter(hasCard)) cardsOf.set(row.existing.id, [...(cardsOf.get(row.existing.id) ?? []), row]);
  /** The roll-up of a row's order as its turn left it: the cards of later turns are put back. */
  const rollUpAt = (row: SavingCard) => {
    const { existing } = row;
    const mine = cardsOf.get(existing.id) ?? [];
    // Every card was done before this save: it is applied again, so the later ones were still open the first time.
    const again = mine.filter(isFinished).every(({ change: { jcRow } }) => isDoneStatus(jcRow.status));
    const before = new Map(
      mine
        .filter((other) => turn(other) > turn(row))
        .map((other) => [other.change.jcRow.id, again && isFinished(other) ? { ...other.change.jcRow, status: "WAITING" } : other.change.jcRow]),
    );
    const cards = (reads.cards.get(existing.id) ?? []).map((card) => before.get(card.id) ?? reads.newer.get(card.id) ?? card);
    return deriveRollUp(existing, cards).after;
  };
  const finished = new Set<string>();
  return [...new Set(done.map(turn))].flatMap((now) => {
    const taking = done.filter((row) => turn(row) === now);
    const documents = new Map<string, MaterialDraw[]>(
      sent.filter((row) => turn(row) === now).map(({ existing }) => [documentIdOf(existing), []]),
    );
    for (const row of taking) {
      const { existing } = row;
      if (finished.has(existing.id)) continue;
      const after = rollUpAt(row);
      if (after?.status !== "COMPLETED") continue;
      finished.add(existing.id);
      documents
        .get(documentIdOf(existing))
        ?.push({ row, poId: existing.id, jobCard: null, ledgerDate: after.completedDate });
    }
    return [
      ...taking.map((row) => ({ row, poId: row.existing.id, jobCard: row.change.updated })),
      ...[...documents.values()].flat(),
    ];
  });
}

/**
 * F1 — RM consumption, PER WIP (owner 2026-11-23: 「完成了就扣 每个wip
 * 完成的就扣」). Every JC completion deducts only the BOM lines owned by
 * ITS top-level WIP (wipKey) in ITS department — fabric at FAB_CUT, fibre
 * at FOAM / FIBRE, wood at WOOD_CUT, as the BOM authors them. Idempotent
 * per (PO, wipKey, dept) via rm_consume_marks; POs already deducted under
 * the old whole-PO-at-first-FAB_CUT rule are left alone. History: whole PO
 * at PO completion → whole PO at first FAB_CUT (2026-05-07) → per WIP.
 *
 * All cards in one go on one connection: different orders draw on the same
 * batches, so side by side they would fight over them.
 */
async function postMaterial(
  db: D1Database,
  draws: MaterialDraw[],
  reads: ConsumeReads | undefined,
): Promise<void> {
  if (draws.length === 0) return;
  let results: ConsumeResult[];
  try {
    results = await consumeRawMaterials(db, draws, { reads });
  } catch (err) {
    if (draws.length > 1) {
      // Nothing was written: in smaller groups, down to the card at fault.
      for (const half of halves(draws)) await postMaterial(db, half, reads);
      return;
    }
    const [{ row: { existing, change: { updated }, movementErrors } }] = draws;
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[consumeRawMaterials] cascade failed", {
      poId: existing.id,
      jobCardId: updated.id,
      dept: updated.departmentCode,
      err: msg,
    });
    // The job card is already committed and MUST stay committed — the
    // cutting physically happened. But a swallowed failure here means the
    // meters never left the roll in the books and no RM_ISSUE reached the
    // cost ledger, while the operator sees a clean save. Report it on the
    // response instead of only in a log nobody reads.
    movementErrors.push(`Raw-material consumption failed: ${msg}`);
    return;
  }
  // A SHORTAGE is not an exception — the consume succeeds and returns
  // the lines it could not satisfy, and every caller was throwing that
  // list away. Those metres were cut but never left the roll in the
  // books and never reached the cost ledger, so the job costs less than
  // it did. Same discarded-shortfall shape as the FG side, which
  // /api/reports/cogs-integrity.json now measures.
  for (const [i, { shortages }] of results.entries()) {
    for (const sh of shortages) draws[i].row.movementErrors.push(shortageText(sh));
  }
}

const shortageText = (sh: ConsumeResult["shortages"][number]): string =>
  `Not enough ${sh.materialName} in stock — ${sh.shortageQty} short, so this job is under-costed.`;

/** PO-level scalar fields. Only what a body supplies is written: a scan may set
 *  rackingNumber or stockedIn while a large save is running. */
async function writeOrderFields(db: D1Database, rows: SavingRow[], nowIso: string): Promise<void> {
  // One row per order: UPDATE ... FROM would pick any of several. Each field ends
  // with the last value sent for it.
  const perOrder = new Map<string, PoUpdateBody>();
  for (const { body, existing } of rows) {
    const sent = ORDER_FIELDS.filter((field) => body[field] !== undefined).map((field) => [field, body[field]]);
    perOrder.set(existing.id, { ...perOrder.get(existing.id), ...Object.fromEntries(sent) });
  }
  // [id, then (value, supplied) per column]
  const values = [...perOrder].map(([poId, body]) => [
    poId,
    body.targetEndDate ?? null,
    body.targetEndDate !== undefined ? 1 : 0,
    body.rackingNumber ?? null,
    body.rackingNumber !== undefined ? 1 : 0,
    body.stockedIn ? 1 : 0,
    body.stockedIn !== undefined ? 1 : 0,
  ]);
  // status / progress / completedDate are NOT touched here — those are derived
  // by recomputePoStatusAndProgress() off the fresh JC view, which is the single
  // source of truth for the roll-up.
  await db
    .prepare(
      `UPDATE production_orders SET
         targetEndDate = CASE WHEN CAST(v.column3 AS INTEGER) = 1 THEN v.column2 ELSE production_orders.targetEndDate END,
         rackingNumber = CASE WHEN CAST(v.column5 AS INTEGER) = 1 THEN v.column4 ELSE production_orders.rackingNumber END,
         stockedIn = CASE WHEN CAST(v.column7 AS INTEGER) = 1 THEN CAST(v.column6 AS INTEGER) ELSE production_orders.stockedIn END,
         updated_at = ?
       FROM (VALUES ${tuples(values)}) AS v
       WHERE production_orders.id = v.column1`,
    )
    .bind(nowIso, ...values.flat())
    .run();
}

/** The orders of one SO / CO whose finished state may have moved. */
type DocumentCascade = {
  /** Orders now COMPLETED: post finished goods and check the SO / CO. */
  completed: ProductionOrderRow[];
  /** Orders whose UPHOLSTERY card was un-completed. */
  rolledBack: ProductionOrderRow[];
  /** Any order of the document: the upholstery check reads its siblings. */
  anyOrder: ProductionOrderRow;
};

const documentIdOf = (po: ProductionOrderRow): string => po.salesOrderId || po.consignmentOrderId || po.id;

/** Every SO / CO of the saved rows, once. */
function planDocumentCascades(
  save: PoSave,
  rows: SavingRow[],
  rollUps: Map<string, PoRollUp>,
): DocumentCascade[] {
  const documents = new Map<string, DocumentCascade>();
  // The last thing this save did to each card: one undone and done again is done.
  const endedAs = new Map(rows.filter(hasCard).map(({ change: { updated } }) => [updated.id, updated.status]));
  for (const { body, existing, change } of rows) {
    const rollUp = rollUps.get(existing.id);
    const effectiveStatus = rollUp?.after?.status ?? existing.status;
    // One row posts finished goods again on every save, as it always has. The
    // posting is idempotent, so a bulk due date need not repeat it per order.
    const statusMoved = save.solo || !!body.status || !!rollUp?.statusChanged;
    const docId = documentIdOf(existing);
    const doc = documents.get(docId) ?? { completed: [], rolledBack: [], anyOrder: existing };
    if (change && effectiveStatus === "COMPLETED" && statusMoved && !doc.completed.some((po) => po.id === existing.id)) {
      doc.completed.push(existing);
    }
    if (change?.uphRollback && !SEQUENCE_DONE.has(endedAs.get(change.updated.id) ?? "")) doc.rolledBack.push(existing);
    documents.set(docId, doc);
  }
  return [...documents.values()];
}

/** Upholstery check for the SO, or the CO, of each order. One that fails costs
 *  only its own document. */
async function cascadeReadiness(
  db: D1Database,
  parentKey: "salesOrderId" | "consignmentOrderId",
  orders: ProductionOrderRow[],
): Promise<void> {
  try {
    await applyReadiness(db, parentKey, orders);
  } catch (err) {
    if (orders.length > 1) {
      for (const half of halves(orders)) await cascadeReadiness(db, parentKey, half);
      return;
    }
    console.error("[applyReadiness] cascade failed", { poId: orders[0]?.id, parentKey, err: errorText(err) });
  }
}

// SO cascades.  Wrapped in try/catch for the same reason as the WIP +
// labor cascades above (Bug 3, 2026-04-26): a downstream cascade failure
// must not void the JC + PO scalar UPDATEs that already committed.
async function cascadeCompleted(db: D1Database, orders: ProductionOrderRow[]): Promise<void> {
  if (orders.length === 0) return;
  try {
    await cascadePoCompletionToSO(db, orders.map((po) => po.salesOrderId));
    // CO-parity twin: a CO's orders carry consignmentOrderId instead.
    await cascadePoCompletionToCO(db, orders.map((po) => po.consignmentOrderId));
  } catch (err) {
    // In smaller groups, so a document that cannot move costs only itself.
    if (orders.length > 1) {
      for (const half of halves(orders)) await cascadeCompleted(db, half);
      return;
    }
    console.error("[cascadePoCompletion] cascade failed", { poId: orders[0].id, err: errorText(err) });
  }
}

async function cascadeRolledBack(c: Context<Env>, doc: DocumentCascade): Promise<void> {
  // BUG-2026-04-27-020: SO-rollback companion. Fires only when this save
  // moved a UPHOLSTERY JC out of a DONE state. Defensive try/catch — same
  // contract as the cascades above: a rollback bookkeeping miss must not
  // void the operator's primary write.
  for (const { id } of doc.rolledBack) {
    try {
      const actorUserId =
        (c.get as unknown as (k: string) => string | undefined)("userId") ??
        null;
      await cascadeUpholsteryRollbackToSO(c.var.DB, id, actorUserId ?? "System");
    } catch (err) {
      console.error("[cascadeUpholsteryRollbackToSO] cascade failed", {
        poId: id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// ROUTES
// Order matters: specific routes BEFORE /:id.
// ---------------------------------------------------------------------------

// GET /api/production-orders
//
// Query params (all optional; omitting them preserves backward-compatible
// "return everything with JCs inlined" behavior for any legacy consumer):
//
//   ?status=PENDING,IN_PROGRESS,ON_HOLD
//     Comma-separated list. Applied as SQL `WHERE status IN (...)` so we
//     don't ship COMPLETED/CANCELLED POs to the Production page.
//
//   ?include=jobCards
//     Whether to inline job_cards (and piece_pics) on each PO. Defaults to
//     `jobCards` (included) to stay backward-compatible. Callers that only
//     need PO headers can pass `?include=` to skip the JC joins.
//
//   ?page=N&limit=M
//     Opt-in pagination. When either is supplied, response includes
//     { page, limit } and `data` is sliced. When both omitted, the full
//     result set is returned (backward compatible). Default page=1,
//     default limit=50, hard cap limit=500. Slicing happens AFTER status
//     filter and AFTER rowToPO shaping, so `total` is always the filtered
//     total (not the page length).
//
//   ?includeArchive=true
//     Phase-5 historical-report hook. When set, UNIONs
//     production_orders + production_orders_archive (and same for
//     job_cards) before filtering/ordering. Default off — hot only.

// ---------------------------------------------------------------------------
// GET /api/production-orders/overdue-counts[?dept=WOOD_CUT]
//
// Aggregate replacement for the bare `?fields=minimal` fetch the Production
// page used to do solely to compute the two top-bar pills + the breakdown
// drill-down panel. Mirrors `isOverduePO` + `earliestOverdueDateOnPO` in
// src/pages/production/utils.ts:
//
//   ?dept missing  → Overview rule: the PO's SO "Our Expected DD"
//                    (sales_orders.hookkaExpectedDD) < today AND any
//                    UPHOLSTERY JC still open.  earliest = that DD. A PO with
//                    no DD (empty / CO-origin) is never overdue (2026-06-10 —
//                    was keyed off PO.targetEndDate).
//   ?dept=<code>   → Per-dept rule: that dept's JC dueDate passed AND open.
//                    earliest = MIN(such JC.dueDate).
//
// Skips COMPLETED / CANCELLED POs in both modes (matches the predicate).
//
// Per-piece ship-exclusion (2026-06-12, owner-verified): in BOTH modes a PO is
// also excluded when the piece is already on a dispatched/delivered DO — it
// appears in delivery_order_items joined to a delivery_orders row whose status
// IN ('LOADED','IN_TRANSIT','DELIVERED','INVOICED'). Checked PER PIECE via the
// PO's own delivery linkage, NOT by SO status: a partially invoiced SO can read
// INVOICED at SO level while a specific overdue piece is still in the factory,
// so excluding by SO status would wrongly drop genuinely-overdue pieces.
//
// Count units differ (owner rule): BEDFRAME = overdue PIECES (sold per SKU, so
// each overdue bedframe PO counts 1); SOFA = overdue SETS = distinct SOs with a
// sofa piece overdue (the -01/-02/-03 pieces of one SO = one set).
// Server SQL replaces a ~8MB / 800-PO + 12k-JC payload that the page used
// to mash through in JS — see Phase B notes 2026-05-08. Response is one
// breakdown row per (companySOId / salesOrderId / companyCOId /
// consignmentOrderId) group with overdue POs in it, plus the per-category
// totals the FE renders as "Bedframe Overdue: N" / "Sofa Overdue: N".
// ---------------------------------------------------------------------------
// NOTE: SQL aliases must use snake_case so postgres.js's snake→camel
// transform turns them back into camelCase here. An unquoted `AS poStatus`
// would land as Postgres-lowercased `postatus`, which the transform leaves
// alone (no underscore = no rename), and `row.poStatus` reads undefined.
export type OverduePoRow = {
  id: string;
  companySOId: string | null;
  salesOrderId: string | null;
  companyCOId: string | null;
  consignmentOrderId: string | null;
  customerName: string | null;
  itemCategory: string | null;
  poStatus: string;        // SQL: po.status AS po_status
  earliestOverdue: string | null;  // SQL: ... AS earliest_overdue
};

export type OverdueBreakdownRow = {
  soId: string;
  displaySoId: string;
  customer: string;
  totalPos: number;
  overduePos: number;
  earliest: string;
  poStatus: string;
  salesOrderId: string;
  overdueCategories: string[];
};

// ---------------------------------------------------------------------------
// Phase 2.5-C — KV cache for GET /api/production-orders.
// ---------------------------------------------------------------------------
// The list endpoint joins production_orders + job_cards across an entire org
// and the comment in deploy.yml + observability tags note it routinely takes
// 5-17s on Hyperdrive. With 3-5 operators opening the matrix in a short
// window, that's 30-80s of duplicated DB work. KV wraps each (orgId, query)
// tuple with a 60s TTL.
//
// Invalidation uses a per-org monotonic "version" key — every mutation
// (applyPoUpdate at the end of every PUT/PATCH) bumps the version, which
// changes every subsequent cache key under that prefix. Old cache values
// expire naturally via TTL (no manual delete needed; KV doesn't support
// prefix-delete cheaply anyway).
//
// 60s TTL is generous because:
//   1. The user's OWN mutation bumps the version → next read misses → fresh
//      data within ~50ms. Operator never sees their own write delayed.
//   2. Other operators in the same org see staleness up to 60s. Phase 2.5-D
//      (Supabase Realtime) closes that gap.
//
// 2026-07-22: poListCacheVersion / bumpPoListCacheVersion moved verbatim to
// src/api/lib/po-list-cache.ts (imported at the top of this file) so writers
// outside this module can invalidate too — the SO ON_HOLD / CANCELLED cascade
// rewrites production_orders.status and has to reach these same dept sheets.

export function buildPoListCacheKey(orgId: string, version: string, url: URL): string {
  // Canonicalise query params (sorted) so semantically-identical URLs share
  // a cache key. EVERY param is kept, empty values included — see
  // buildPoListBodyKey below for why dropping them corrupted the list payload.
  const pairs = Array.from(url.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b));
  const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `pos:${orgId}:v${version}:${qs}`;
}

// ---------------------------------------------------------------------------
// KV-layer serve-stale for the non-paginated list (2026-07-03, Phase 1 of the
// visibility/perf plan). Measured on prod: a KV HIT serves in ~0.77s but any
// write bumps the org version, and the next poll then pays the snapshot path —
// a ~10MB snapshot row read from Postgres + JSON.parse + JSON.stringify,
// 1.3-1.8s warm and up to ~5.4s on a full recompute. During an active shift
// scans bump the version every 10-20s while the page polls every 8s, so
// operators sat on the slow path ~half the time.
//
// Fix: store the response body under a STABLE key (no version in the key) and
// stamp the org version into KV *metadata*. On version mismatch, serve the
// previous body immediately (X-Cache: STALE) and refresh in the background.
// Freshness semantics are unchanged — the snapshot layer's own
// serve-stale-while-revalidate already hands back the pre-write copy once
// after every write (see the 2026-06-06 mark-stale note above); this just cuts
// what that stale serve costs from 1.3-5.4s to a ~0.1s KV read. The page's 8s
// poll picks up the refreshed body one cycle later exactly as before, and
// in-page cell edits stay protected by the drafts/pending-patch overlay.
// ---------------------------------------------------------------------------
export const PO_LIST_BODY_TTL_S = 300;

// An empty param VALUE is a claim, not a blank — do NOT drop it from the key.
//
// BUG-2026-09-11 (Violet, SO-2608-202): the Production Overview showed blank
// department cells and "0/0 cells complete" while the per-dept sheets showed
// Fab Cut / Fab Sew completed.
//
// Both key builders used to run `.filter(([, v]) => v !== "")` ("drop empty
// values to be conservative"). But this endpoint DISTINGUISHES the two cases:
// production-orders.ts:750-761 reads `include` absent  -> includeJobCards TRUE,
// and `include=` present-but-empty -> [""] -> includeJobCards FALSE. Sales /
// Consignment / Warehouse send the empty form deliberately to drop the ~12MB
// job-card tree.
//
// After the filter, `?fields=minimal&include=` (no job cards) and the
// Overview-while-searching URL `?fields=minimal` (index.tsx:1028-1035 drops
// excludeCompleted + the date window while a search is active) canonicalised
// to the SAME key. Whichever page loaded first won, and for the 300s TTL the
// other was served its body. The Overview then held POs with `jobCards: []`,
// so cellFor() (src/pages/production/utils.ts:82) reported every cell empty.
//
// The snapshot layer was never wrong — its key (production-orders.ts:879)
// keeps `include=`. But KV sits IN FRONT of it (production-orders.ts:946-993
// returns before the snapshot path is reached), so a correct snapshot could
// not save the request. A cache key must never be coarser than the handler
// whose output it names — docs/BUG-CLASSES.md C22, and see BUG-2026-09-11-180
// in docs/BUG-HISTORY.md. Same family as C15 ("`0` is a claim, not a blank").
export function buildPoListBodyKey(orgId: string, url: URL): string {
  const pairs = Array.from(url.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b));
  const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  return `pos:body:${orgId}:${qs}`;
}

// Single-flight guard so a burst of stale serves (several operators polling
// the same sheet) triggers ONE background rebuild, not one per request.
export const inFlightPoListBodyRefreshes = new Set<string>();

export function schedulePoListBodyRefresh(
  c: Context<Env>,
  orgId: string,
  bodyKey: string,
  build: () => Promise<unknown>,
): void {
  const kv = c.env.SESSION_CACHE;
  if (!kv) return;
  let waitUntil: ((p: Promise<unknown>) => void) | undefined;
  try {
    const ctx = c.executionCtx;
    if (ctx?.waitUntil) waitUntil = ctx.waitUntil.bind(ctx);
  } catch {
    waitUntil = undefined;
  }
  if (!waitUntil || inFlightPoListBodyRefreshes.has(bodyKey)) return;
  inFlightPoListBodyRefreshes.add(bodyKey);
  const task = (async () => {
    try {
      // Read the version BEFORE the compute. Writers bump it after their
      // commit, so a write landing mid-build leaves this stamp behind and the
      // next poll refreshes again. Reading it after stamped the pre-write body
      // with the new version and served it as fresh (BUG-2026-10-16-295).
      const v = await poListCacheVersion(c, orgId);
      const body = JSON.stringify(await build());
      await kv.put(bodyKey, body, {
        expirationTtl: PO_LIST_BODY_TTL_S,
        metadata: { v, h: await poListBodyHash(body) },
      });
    } catch (err) {
      console.error("[poList cache] stale refresh failed", err);
    } finally {
      inFlightPoListBodyRefreshes.delete(bodyKey);
    }
  })();
  waitUntil(task);
}

// ETag for the list body. /production polls every 8s and the body is usually
// unchanged (906 KB on the wire, measured 2026-10-15), so a matching
// If-None-Match gets a bodyless 304 and the browser reuses its copy.
export async function poListBodyHash(body: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function poListBodyResponse(
  ifNoneMatch: string | undefined,
  body: string,
  h: string | undefined,
  xCache: string,
): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-Cache": xCache };
  if (h) {
    headers.ETag = `"${h}"`;
    // Cloudflare weakens the tag when it compresses, so the browser echoes W/"…".
    const match = ifNoneMatch?.split(",").some((t) => t.trim().replace(/^W\//, "") === headers.ETag);
    if (match) return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

// ── jobCards-lite: the Planning board's slim job-card projection ─────────────
// Planning (src/pages/planning/index.tsx) pulls the whole ~10MB
// ?fields=minimal&include=jobCards&excludeCompleted=true payload but reads ONLY
// these 12 fields off each job card (audited 2026-07-14: every access is `jc.X`
// in a local loop — no spread, no destructure, never passed to a helper).
// `include=jobCards-lite` ships ONLY these → ~half the wire vs the full ~25-field
// MinimalJobCardOut. Byte-identical FOR PLANNING (its sole consumer); every other
// page keeps include=jobCards (the full shape) untouched. Applied as a post-pass
// on the assembled list so it needs no threading through fetchFilteredPOs /
// rowToMinimalPO / rowToMinimalJobCard (blast radius = the lite request only).
// (jc.actualMinutes is read too but was never in the payload → already undefined,
// so it is intentionally NOT added here.)
export function slimJobCardsToPlanningLite(pos: unknown[]): void {
  for (const po of pos as Array<{ jobCards?: MinimalJobCardOut[] }>) {
    if (!Array.isArray(po.jobCards)) continue;
    po.jobCards = po.jobCards.map((jc) => ({
      id: jc.id,
      departmentCode: jc.departmentCode,
      status: jc.status,
      dueDate: jc.dueDate,
      completedDate: jc.completedDate,
      estMinutes: jc.estMinutes,
      pic1Id: jc.pic1Id,
      pic1Name: jc.pic1Name,
      pic2Id: jc.pic2Id,
      pic2Name: jc.pic2Name,
      wipLabel: jc.wipLabel,
      wipQty: jc.wipQty,
    })) as unknown as MinimalJobCardOut[];
  }
}

// After a worker QR scan completes job cards, the operator-facing production
// dept sheets read from a cache-aside snapshot (production_orders_list_snapshot)
// plus the KV list cache. The snapshot freshness probe compares MAX(updated_at)
// across production_orders (updated_at is TEXT, stored as ISO "…T…Z") and
// job_cards (TIMESTAMP, "… …") — a lexical compare over mixed formats the
// codebase documents as unreliable ("the probe lies"; see snapshot.ts
// invalidateHubChangeSnapshots). So a scan could leave the dept sheet showing
// the pre-scan status (e.g. Fab Cut stuck PENDING while the card is already
// COMPLETED — the SO-2605-305-03 report, 2026-06-06). Explicitly bump the KV
// version AND wipe the per-org snapshot rows so the next operator fetch
// recomputes fresh — for EVERY scan dept (Fab Cut / Fab Sew / Upholstery /
// Packing). Best-effort: never throws into the scan's success path.
//
// 2026-06-06: changed from DELETE to mark-stale (built_from = epoch) so the
// serve-stale-while-revalidate read path keeps the prior copy to hand back
// instantly instead of paying a cold recompute on the next operator open.
// Resolve the org for a SCAN-path write. Worker-token scans carry NO dashboard
// user, so getOrgId(c) would throw ("orgId not resolved on request context") —
// which is exactly what crashed worker scan-completion. Fall back to the default
// org (single-tenant today) so a worker's scan completes AND invalidates the
// operator's dept-sheet snapshot; a dashboard scan still gets its own resolved
// org via tryGetOrgId.
export function scanOrgId(c: Context<Env>): string {
  return tryGetOrgId(c) ?? DEFAULT_ORG_ID;
}

// Invalidate every cached read of GET /api/production-orders for one org:
//   (1) bump the KV version key so the 60s Layer-1 cache is skipped, AND
//   (2) DELETE the Layer-2 dept-sheet snapshot rows so the next read does a
//       COLD recompute and returns FRESH data. We previously only marked them
//       stale (built_from = epoch) and leaned on serve-stale-while-revalidate,
//       but the background revalidation did NOT reliably rewrite the snapshot —
//       a dept-cell edit with no PO-status change (PIC / completion-date) stayed
//       invisible for a FULL DAY across many refreshes, and the stale blank got
//       re-cached into the 60s KV layer on every read (the 2026-06-24 WOOD_CUT
//       incident: SO-2606-160/161/152 WOOD_CUT was COMPLETED + had a PIC in
//       job_cards but the grid showed WAITING / blank). A hard DELETE forces
//       freshness regardless of the (mixed TEXT/TIMESTAMP) updated_at probe AND
//       the flaky revalidation. Cost: one ~2-3s cold recompute on the first
//       read after a write — correctness wins over the snapshot optimization.
//
// EVERY production-order write path — scan completion AND dashboard edit — must
// do BOTH steps; doing only the KV bump leaves the snapshot stale for ~1-3 min
// (the operator-visible flicker, BUG-2026-06-09-005). Callers pass their own
// resolved orgId (dashboard: getOrgId; scan: scanOrgId) and own the try/catch.
// 2026-07-23: the implementation moved to src/api/lib/po-list-cache.ts and is
// imported at the top of this file. Six route modules write production_orders;
// they now share ONE helper instead of each carrying a copy that can drift.
// tests/production-write-invalidation-class.test.mjs enumerates them.

export async function invalidateProductionCachesAfterScan(
  c: Context<Env>,
): Promise<void> {
  try {
    await invalidateProductionListCaches(c, scanOrgId(c));
  } catch (err) {
    console.warn(
      "[invalidateProductionCachesAfterScan] failed:",
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function applyPoStatusChange(
  c: Context<Env>,
  id: string,
  next: "ON_HOLD" | "PENDING" | "CANCELLED" | "UNCANCEL",
): Promise<Response> {
  const db = c.var.DB;
  const existing = await db
    .prepare("SELECT * FROM production_orders WHERE id = ?")
    .bind(id)
    .first<ProductionOrderRow>();
  if (!existing) {
    return c.json({ success: false, error: "Production order not found" }, 404);
  }

  // A dead stock piece leaves or returns through Stock Adjustments only.
  if (await isDeadStockOrder(db, id)) return c.json(DEAD_STOCK_LOCKED, 409);
  // An extra piece's finished steps went into stock when it was cancelled.
  const isExtra = (next === "CANCELLED" || next === "UNCANCEL") && (await isPartStockOrder(db, id));
  if (isExtra && next === "UNCANCEL") {
    return c.json({ success: false, error: "This was an extra piece for stock. Open a new production order for it instead." }, 409);
  }

  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  const reason =
    typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";

  // Gate the transition against the current status.
  const from = existing.status;
  if (next === "ON_HOLD") {
    if (from !== "PENDING" && from !== "IN_PROGRESS") {
      return c.json(
        {
          success: false,
          error: `Cannot hold a ${from} production order. Only PENDING or IN_PROGRESS POs can be held.`,
        },
        409,
      );
    }
  } else if (next === "PENDING") {
    if (from !== "ON_HOLD") {
      return c.json(
        {
          success: false,
          error: `Cannot resume a ${from} production order. Only ON_HOLD POs can be resumed.`,
        },
        409,
      );
    }
  } else if (next === "CANCELLED") {
    if (from === "COMPLETED" || from === "CANCELLED") {
      return c.json(
        {
          success: false,
          error: `Cannot cancel a ${from} production order. Completed work is locked; if you need to back out a completed PO, contact admin.`,
        },
        409,
      );
    }
  } else if (next === "UNCANCEL") {
    if (from !== "CANCELLED") {
      return c.json(
        {
          success: false,
          error: `Only a CANCELLED production order can be un-cancelled. This one is ${from}.`,
        },
        409,
      );
    }
  }

  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  // Spare pieces go back first, so their cards are open and cancelled with the
  // rest below.
  let spareNotes: string[] = [];
  let spareCards = 0;
  let steps: Awaited<ReturnType<typeof finishedSteps>> = [];
  const backInStock: string[] = [];
  if (next === "CANCELLED") {
    const back = await planSpareReturn(
      db, getOrgId(c), { poIds: [id] }, "Production order cancelled", await spareActor(c),
    );
    statements.push(...back.statements);
    spareNotes = describeReturn(back);
    spareCards = back.cardIds.length;
    if (isExtra) steps = await finishedSteps(db, getOrgId(c), id, back.cardIds);
    backInStock.push(...back.returned.map((r) => r.wipCode), ...steps.map((s) => s.spec.wipCode));
  }

  // Un-cancel restores whatever the PO was BEFORE the cancel. Rows cancelled
  // before this column existed have nothing recorded, so they land on PENDING —
  // the safe floor state, since a PENDING PO is simply waiting to be scanned.
  const preCancel =
    ((existing as { pre_cancel_status?: string | null; preCancelStatus?: string | null })
      .pre_cancel_status ??
      (existing as { preCancelStatus?: string | null }).preCancelStatus ??
      "") || "";
  const target = next === "UNCANCEL" ? preCancel || "PENDING" : next;

  statements.push(
    next === "CANCELLED"
      ? db
          .prepare(
            // Remember where it came from IN THE SAME WRITE, so a cancel can
            // never land without the information needed to reverse it.
            `UPDATE production_orders
                SET status = ?, pre_cancel_status = ?, updated_at = ?
              WHERE id = ?`,
          )
          .bind(target, from, now, id)
      : next === "UNCANCEL"
        ? db
            .prepare(
              `UPDATE production_orders
                  SET status = ?, pre_cancel_status = NULL, updated_at = ?
                WHERE id = ?`,
            )
            .bind(target, now, id)
        : db
            .prepare(
              `UPDATE production_orders SET status = ?, updated_at = ? WHERE id = ?`,
            )
      .bind(target, now, id),
  );

  // CANCEL also cascades down: any non-terminal JC under this PO becomes
  // CANCELLED. Completed/transferred JCs stay — they represent real
  // production output (cost_ledger / fg_units already posted).
  let jcCascadeCount = 0;
  if (next === "CANCELLED") {
    statements.push(
      db
        .prepare(
          // Capture each card's own prior status in the same write. Without
          // this the cascade is lossy — WAITING, IN_PROGRESS and PAUSED all
          // collapse to CANCELLED and the floor cannot be put back.
          // Already-CANCELLED cards are excluded so a second cancel can never
          // overwrite a pre_cancel_status with 'CANCELLED'.
          `UPDATE job_cards
              SET pre_cancel_status = status, status = 'CANCELLED', updated_at = ?
            WHERE productionOrderId = ?
              AND status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')`,
        )
        .bind(now, id),
    );
    // Count for response transparency (best-effort — small overhead).
    try {
      const r = await db
        .prepare(
          `SELECT COUNT(*) AS c FROM job_cards
             WHERE productionOrderId = ?
               AND status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')`,
        )
        .bind(id)
        .first<{ c: number }>();
      jcCascadeCount = Number(r?.c ?? 0);
    } catch {
      /* non-fatal */
    }
  } else if (next === "UNCANCEL") {
    statements.push(
      db
        .prepare(
          // Restore ONLY the cards this cancel took down — `pre_cancel_status
          // IS NOT NULL` is the marker. A card cancelled for some other reason
          // has none and must stay cancelled; un-cancelling a PO is not a
          // licence to revive unrelated work.
          `UPDATE job_cards
              SET status = COALESCE(pre_cancel_status, 'PENDING'),
                  pre_cancel_status = NULL,
                  updated_at = ?
            WHERE productionOrderId = ?
              AND status = 'CANCELLED'
              AND pre_cancel_status IS NOT NULL`,
        )
        .bind(now, id),
    );
    try {
      const r = await db
        .prepare(
          `SELECT COUNT(*) AS c FROM job_cards
             WHERE productionOrderId = ?
               AND status = 'CANCELLED'
               AND pre_cancel_status IS NOT NULL`,
        )
        .bind(id)
        .first<{ c: number }>();
      jcCascadeCount = Number(r?.c ?? 0);
    } catch {
      /* non-fatal */
    }
  }

  if (steps.length > 0) {
    const saved = await cancelIntoSpare(db, getOrgId(c), id, steps, await spareActor(c), statements);
    if (!saved.ok) return c.json({ success: false, error: saved.error }, 409);
    spareNotes.push(...steps.map((s) => `Put into spare: ${s.spec.wipCode} x${s.qty}.`));
  } else {
    await db.batch(statements);
  }
  jcCascadeCount += spareCards;
  if (next === "UNCANCEL" && existing.salesOrderId) {
    spareNotes = (await giveSpareToOrder(c, existing.salesOrderId)).notes;
  } else if (next === "CANCELLED") {
    spareNotes.push(...(await offerStockToOrders(c, { codes: backInStock, notTo: [id] })));
  } else if (next === "PENDING") {
    spareNotes = await offerStockToOrders(c, { wantedBy: [id] });
  }

  // Audit trail — single row capturing the before/after PO snapshot plus
  // the operator-supplied reason. Forensic queries can trace any PO that
  // suddenly went ON_HOLD / CANCELLED to who pressed the button and why.
  try {
    await emitAudit(c, {
      resource: "production-orders",
      resourceId: id,
      action:
        next === "ON_HOLD"
          ? "hold"
          : next === "PENDING"
            ? "resume"
            : next === "UNCANCEL"
              ? "uncancel"
              : "cancel",
      before: { status: from },
      after: { status: target, reason, jcCascadeCount, ...(spareNotes.length > 0 ? { spareNotes } : {}) },
    });
  } catch {
    /* audit best-effort, don't fail the action */
  }

  return c.json({
    success: true,
    id,
    status: target,
    previousStatus: from,
    jcCascadeCount,
    reason,
    spareNotes,
  });
}

// ---------------------------------------------------------------------------
// Upstream sequence lock — the ONE gate every everyday completion path calls.
//
// PRD T-013 (2026-09-17). Before this there were three copies of the check
// (the grid PATCH, the sticker scan, the fan-out scans) and each had its own
// `canSelfUnlock: true`, its own optional reason, and its own idea of who the
// actor was. Now: one permission check (R8), one reason validation (R9), one
// audit writer that records the real person (R10), and one place a future
// endpoint can be made to call (R5). tests/sequence-lock-side-doors.test.mjs
// enumerates every job_cards status write and fails the build for a new one
// that does not come through here.
// ---------------------------------------------------------------------------

export type SequenceActor = {
  kind: "USER" | "WORKER" | "SYSTEM";
  id: string;
  name: string | null;
};

/**
 * Who is acting. Desktop = the signed-in user (name looked up so the review
 * does not read a uuid); shop floor = the worker whose token signed the scan;
 * SYSTEM is passed explicitly by automated paths and never inferred.
 */
export async function resolveSequenceActor(
  db: D1Database,
  c: Context<Env>,
  worker?: { id: string; name?: string | null } | null,
): Promise<SequenceActor> {
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId");
  if (userId) {
    let name: string | null = null;
    try {
      const u = await db
        .prepare("SELECT displayName, email FROM users WHERE id = ? LIMIT 1")
        .bind(userId)
        .first<{ displayName?: string | null; display_name?: string | null; email?: string | null }>();
      name = u?.displayName ?? u?.display_name ?? u?.email ?? null;
    } catch {
      // The id is the record; the name is a courtesy to whoever reads it.
    }
    return { kind: "USER", id: userId, name };
  }
  if (worker?.id) {
    return { kind: "WORKER", id: worker.id, name: worker.name ?? null };
  }
  return { kind: "SYSTEM", id: "unknown", name: null };
}

/**
 * Who may release the lock (owner 2026-12-15, option 1 of three offered):
 * Super Admin, Admin, Office and Production — signed-in ERP accounts only.
 * Workers and operator leaders on the worker portal may NOT: the person who
 * releases a skip must be someone other than the bench that wants to skip.
 * This is the ONE place that decides (R8); every refusal carries the server's
 * answer as `canSelfUnlock`, so no client infers it.
 */
export function canSequenceUnlock(c: Context<Env>, actor: SequenceActor): boolean {
  if (actor.kind !== "USER") return false;
  const role = (c as unknown as { get: (k: string) => string | undefined })
    .get("userRole")
    ?.toUpperCase();
  return !!role && SEQUENCE_UNLOCK_ROLES.has(role);
}

const SEQUENCE_DONE: ReadonlySet<string> = new Set(["COMPLETED", "TRANSFERRED"]);

type SequenceGateInput = {
  productionOrderId: string;
  /** The cards about to move. Cards already COMPLETED/TRANSFERRED are skipped:
   *  they are not moving, so a re-scan of a finished department is never
   *  "not your turn" (R14). */
  cards: SequenceCard[];
  /** Every card on the order, if the caller already has them; else fetched. */
  siblings?: SequenceCard[];
  /** `siblings` already went through withCoveringFabCuts. */
  siblingsHaveFabCut?: boolean;
  /** The request body — `unlock: { reason }` is read from it. */
  body: unknown;
  actor: SequenceActor;
  /** An automated path that may not ask anyone: release and record it as such
   *  (the Google Sheets sync, R3). */
  autoUnlock?: { reason: string; code: UnlockReasonCode };
};

export type SequenceGateResult = {
  /** A 409 / 400 / 403 to return, or null to proceed. */
  response: Response | null;
  /** Ids of the structurally-upstream cards of the first gated card, for the
   *  caller to re-check inside its own UPDATE (R13). Empty when the lock was
   *  released (audited) or nothing was gated. */
  guardIds: string[];
};

export async function gateJobCardSequence(
  db: D1Database,
  c: Context<Env>,
  input: SequenceGateInput,
): Promise<SequenceGateResult> {
  const { productionOrderId, body, actor } = input;
  const moving = input.cards.filter(
    (jc) => !SEQUENCE_DONE.has(String(jc.status ?? "").toUpperCase()),
  );
  if (moving.length === 0) return { response: null, guardIds: [] };

  let all = input.siblings;
  if (!all) {
    const res = await db
      .prepare(
        "SELECT id, departmentCode, status, sequence, wipKey, branchKey, wipType FROM job_cards WHERE productionOrderId = ?",
      )
      .bind(productionOrderId)
      .all<SequenceCard>();
    all = res.results ?? [];
  }
  if (!input.siblingsHaveFabCut) {
    all = await withCoveringFabCut(db, productionOrderId, all);
  }

  const blocked = moving
    .map((jc) => ({ jc, blockers: enforcedSequenceBlockers(jc, all as SequenceCard[]) }))
    .filter((x) => x.blockers.length > 0);
  if (blocked.length === 0) {
    return { response: null, guardIds: sequenceGuardIdsFor(moving[0], all) };
  }

  const canUnlock = canSequenceUnlock(c, actor);
  const unlock = (body as { unlock?: { reason?: unknown } } | null | undefined)?.unlock;

  if (!unlock && !input.autoUnlock) {
    const merged = [
      ...new Map(blocked.flatMap((b) => b.blockers).map((b) => [b.id, b])).values(),
    ];
    return {
      response: c.json(
        {
          success: false,
          code: "UPSTREAM_INCOMPLETE",
          error: blockerMessage(merged),
          blockedBy: merged,
          blockedCards: blocked.map((b) => b.jc.id),
          canSelfUnlock: canUnlock,
        },
        409,
      ),
      guardIds: [],
    };
  }

  let reason: string;
  let code: UnlockReasonCode;
  if (input.autoUnlock && !unlock) {
    reason = input.autoUnlock.reason;
    code = input.autoUnlock.code;
  } else {
    if (!canUnlock) {
      return {
        response: c.json(
          {
            success: false,
            code: "UNLOCK_FORBIDDEN",
            error: "Only a supervisor or the office can release this lock.",
          },
          403,
        ),
        guardIds: [],
      };
    }
    const check = validateUnlockReason(unlock?.reason);
    if (!check.ok) {
      return {
        response: c.json(
          { success: false, code: "UNLOCK_REASON_REQUIRED", error: check.error },
          400,
        ),
        guardIds: [],
      };
    }
    reason = check.reason;
    code = check.code;
  }

  for (const b of blocked) {
    await recordSequenceUnlock(db, {
      jobCard: {
        id: b.jc.id,
        productionOrderId,
        departmentCode: b.jc.departmentCode ?? null,
      },
      blockers: b.blockers,
      reason,
      code,
      actor,
    });
  }
  return { response: null, guardIds: [] };
}

/**
 * The cards structurally upstream of `card` — the ones whose status the write
 * must re-check — computed by the SAME rule with every status treated as open,
 * so nothing here re-derives the order (R13 without a second rule).
 */
export function sequenceGuardIdsFor(
  card: SequenceCard,
  all: SequenceCard[],
): string[] {
  const asOpen = all.map((x) => ({ ...x, status: "WAITING" }));
  return enforcedSequenceBlockers({ ...card, status: "WAITING" }, asOpen).map((b) => b.id);
}

/**
 * The order's cards plus the merged Fab Cut card(s) that cut its fabric when
 * that card lives on ANOTHER order (a sofa set's Fab Cut sits on its first
 * order only). Only orders with a Fab Sew card need it. See
 * sequence-lock-scope.ts "Fabric Cutting -> Fabric Sewing across the Option C
 * merge".
 */
export async function withCoveringFabCut(
  db: D1Database,
  productionOrderId: string,
  cards: SequenceCard[],
): Promise<SequenceCard[]> {
  const covered = await withCoveringFabCuts(db, new Map([[productionOrderId, cards]]));
  return covered.get(productionOrderId) ?? cards;
}

/** The same for many orders: cards by order id in, cards by order id out. */
export async function withCoveringFabCuts(
  db: D1Database,
  cardsByOrder: Map<string, SequenceCard[]>,
): Promise<Map<string, SequenceCard[]>> {
  const covered = new Map(cardsByOrder);
  const sewing = [...cardsByOrder]
    .filter(([id, cards]) => id && cards.some((x) => String(x.departmentCode ?? "").toUpperCase() === "FAB_SEW"))
    .map(([id]) => id);
  if (sewing.length === 0) return covered;
  const pos = await db
    .prepare(
      `SELECT po.*,
              (SELECT bt.baseModel FROM bom_templates bt
                WHERE bt.productCode = po.productCode
                ORDER BY CASE WHEN bt.versionStatus = 'ACTIVE' THEN 0 ELSE 1 END, bt.effectiveFrom DESC
                LIMIT 1) AS "bomBaseModel"
         FROM production_orders po WHERE po.id IN (${marks(sewing)})`,
    )
    .bind(...sewing)
    .all<Record<string, unknown>>();
  const orders = (pos.results ?? []).map((po) => {
    const pick = (a: string, b: string) => {
      const v = po[a] ?? po[b];
      return v == null ? null : String(v);
    };
    return {
      id: String(po.id),
      itemCategory: pick("itemCategory", "item_category"),
      companySOId: pick("companySOId", "company_so_id"),
      salesOrderId: pick("salesOrderId", "sales_order_id"),
      companyCOId: pick("companyCOId", "company_co_id"),
      consignmentOrderId: pick("consignmentOrderId", "consignment_order_id"),
      fabricCode: pick("fabricCode", "fabric_code"),
      productCode: pick("productCode", "product_code"),
      baseModel: pick("bomBaseModel", "bombasemodel"),
    };
  });
  if (orders.length === 0) return covered;
  const groupOf = (o: { salesOrderId: string | null; consignmentOrderId: string | null }) =>
    o.salesOrderId || o.consignmentOrderId || "";
  const ids = orders.map((o) => o.id);
  const groups = [...new Set(orders.map(groupOf).filter(Boolean))];
  const inGroups = groups.length
    ? ` OR p.salesOrderId IN (${marks(groups)}) OR p.consignmentOrderId IN (${marks(groups)})`
    : "";
  const res = await db
    .prepare(
      `SELECT jc.id, jc.departmentCode, jc.status, jc.sequence, jc.wipKey, jc.branchKey,
              jc.productionOrderId, p.salesOrderId, p.consignmentOrderId
         FROM job_cards jc
         JOIN production_orders p ON p.id = jc.productionOrderId
        WHERE jc.departmentCode = 'FAB_CUT'
          AND (p.id IN (${marks(ids)})${inGroups})`,
    )
    .bind(...ids, ...groups, ...groups)
    .all<
      SequenceCard & {
        productionOrderId: string;
        salesOrderId: string | null;
        consignmentOrderId: string | null;
      }
    >();
  for (const order of orders) {
    const cards = covered.get(order.id) ?? [];
    const group = groupOf(order);
    const near = (res.results ?? []).filter(
      (fc) =>
        fc.productionOrderId === order.id ||
        (group !== "" && (fc.salesOrderId === group || fc.consignmentOrderId === group)),
    );
    const have = new Set(cards.map((x) => x.id));
    covered.set(order.id, [...cards, ...coveringFabCut(order, near).filter((x) => !have.has(x.id))]);
  }
  return covered;
}

/** `AND NOT EXISTS (...)` for the guard ids, bound after the statement's own
 *  parameters. Empty ids = empty string. */
export function sequenceGuardSql(guardIds: string[]): string {
  if (guardIds.length === 0) return "";
  const marks = guardIds.map(() => "?").join(", ");
  return ` AND NOT EXISTS (SELECT 1 FROM job_cards b WHERE b.id IN (${marks}) AND b.status NOT IN ('COMPLETED','TRANSFERRED','CANCELLED'))`;
}

/** The same guard for a grouped write: [card, upstream card] pairs. */
function sequenceGuardPairsSql(pairs: string[][]): string {
  if (pairs.length === 0) return "";
  return ` AND job_cards.id NOT IN (
         SELECT g.column1 FROM (VALUES ${tuples(pairs)}) AS g JOIN job_cards b ON b.id = g.column2
          WHERE b.status NOT IN ('COMPLETED','TRANSFERRED','CANCELLED'))`;
}

/** The write's guard held it back: the upstream moved between check and
 *  write. Re-read so the refusal names what is open NOW. */
export async function sequenceRaceRefusal(
  db: D1Database,
  c: Context<Env>,
  jc: SequenceCard & { productionOrderId?: string | null },
): Promise<Response> {
  const res = await db
    .prepare(
      "SELECT id, departmentCode, status, sequence, wipKey, branchKey, wipType FROM job_cards WHERE productionOrderId = ?",
    )
    .bind(jc.productionOrderId ?? "")
    .all<SequenceCard>();
  const all = await withCoveringFabCut(db, jc.productionOrderId ?? "", res.results ?? []);
  const blockers = enforcedSequenceBlockers(jc, all);
  return c.json(
    {
      success: false,
      code: "UPSTREAM_INCOMPLETE",
      error: blockers.length
        ? `${blockerMessage(blockers)} (an earlier step was reopened while you saved)`
        : "An earlier step was reopened while you saved. Reload and try again.",
      blockedBy: blockers,
      blockedCards: [jc.id],
      canSelfUnlock: false,
    },
    409,
  );
}

/**
 * Record that someone released a sequence lock, and against what.
 *
 * Reuses `scan_override_audit` — the table the 2026-06-08 force-scan path
 * already wrote to — rather than adding one. The point of the shadow phase is
 * this row: a skip stops being invisible and becomes a question somebody can
 * ask on Monday. `workerId`/`workerName` carry whoever acted — a worker on the
 * floor or a user at a desk (R10) — and `actor_kind` says which.
 *
 * Deliberately non-fatal. If the audit INSERT fails the work still goes
 * through: refusing a completion because a log line could not be written would
 * stop the factory for the sake of the record. One real execution proved the
 * insert (BUG-2026-09-07-179); the columns below are self-applied in
 * ensurePendingMigrations, awaited here before the INSERT that names them.
 */
export async function recordSequenceUnlock(
  db: D1Database,
  entry: {
    jobCard: { id: string; productionOrderId: string; departmentCode: string | null };
    blockers: SequenceBlocker[];
    reason: string;
    code: UnlockReasonCode;
    actor: SequenceActor;
  },
): Promise<void> {
  try {
    await ensurePendingMigrations(db);
    // 'UPSTREAM_LOCKED', not the refusal code the client sees. The column
    // carries a CHECK from migration 0022 that allows exactly
    // PREREQUISITE_NOT_MET / UPSTREAM_LOCKED, so 'UPSTREAM_INCOMPLETE' throws —
    // and because this write is non-fatal by design, it would have thrown
    // SILENTLY on every unlock and left the weekly review permanently empty.
    // Measured on production 2026-09-07 by an insert that actually ran
    // (BUG-2026-09-07-179). The reason text below says which override it was.
    const waiting = [...new Set(entry.blockers.map((b) => b.departmentCode))].join(", ");
    await db
      .prepare(
        `INSERT INTO scan_override_audit
           (id, workerId, workerName, jobCardId, productionOrderId,
            overrideCode, reason, reason_code, department_code, blocked_by, actor_kind, created_at)
         VALUES (?, ?, ?, ?, ?, 'UPSTREAM_LOCKED', ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `soa-${crypto.randomUUID().slice(0, 8)}`,
        entry.actor.id,
        entry.actor.name ?? entry.actor.id,
        entry.jobCard.id,
        entry.jobCard.productionOrderId,
        `${entry.jobCard.departmentCode ?? ""} unlocked past ${waiting} — ${entry.reason}`,
        entry.code,
        entry.jobCard.departmentCode ?? null,
        waiting,
        entry.actor.kind,
        new Date().toISOString(),
      )
      .run();
  } catch (e) {
    console.error("[sequence-lock] audit write failed (work still applied):", e);
  }
}
