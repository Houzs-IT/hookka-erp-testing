// ---------------------------------------------------------------------------
// Stock Adjustments — manual inventory corrections for RM / WIP / FG.
//
// Each adjustment is a 4-row atomic write:
//   1. stock_adjustments         — the adjustment record (who / when / why)
//   2. stock_movements           — audit-ledger entry (physical movement)
//   3. cost_ledger               — financial impact (qty × unitCost, signed)
//   4. UPDATE the parent item    — raw_materials.balanceQty,
//                                  wip_items.stockQty, OR
//                                  fg_batches.remainingQty
//
// Plus, for RM with a positive delta we ALSO insert an rm_batches row so
// the FIFO cost layer has the correct on-hand cost basis going forward.
// For RM with a negative delta we WALK rm_batches in receivedDate ASC and
// decrement each layer's remainingQty until the requested qty is fully
// consumed — keeping balanceQty in lockstep with sum(remainingQty) and
// generating per-batch cost_ledger rows that carry each layer's true
// unitCostSen. Residual qty (when balanceQty has drifted above
// sum(remainingQty) on legacy data) falls back to the operator-provided
// unitCostSen and emits a "no batch" residual cost_ledger row.
//
// Per user 2026-04-28:
//   • No approver — adjustments take effect immediately. Audit trail
//     is the safety net.
//   • Reason is required (FOUND / DAMAGED / COUNT_CORRECTION /
//     WRITE_OFF / OTHER).
//   • Cost impact recorded — for write-offs the operator sees how much
//     stock value left the books.
//
// Cost basis: for RM IN the operator's submitted unitCostSen sets the new
// FIFO layer (frontend pre-fills from current weighted-avg). For RM OUT
// the operator's unitCostSen is ignored at the cost-ledger level — FIFO
// from rm_batches is authoritative. WIP/FG honor the operator value as
// before.
// ---------------------------------------------------------------------------
import { Hono, type Context } from "hono";
import type { Env } from "../worker";
import { freshReads } from "../lib/worker-perf";
import { bumpWorkers } from "../lib/worker-pack-version";
import { dropFgStockSnapshot } from "../lib/snapshot";
import { idempotent } from "../lib/idempotency";
import { hasAnyRead, requireAnyRead, requirePermission } from "../lib/rbac";
import { STOCK_ADJUSTMENT_VALUES_READ, STOCK_ADJUSTMENTS_READ, withoutMoney } from "../lib/read-gates";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import { BAD_CURSOR, cutPage, olderPage, readListAsk } from "../lib/older-list";
import { loadWentTo } from "../lib/adjustment-orders";
import { mytYymm } from "../../lib/doc-number";
import { docNoGuardStatements, withDocNoRetry } from "../lib/doc-no-guard";
import { roundSen, todayYmdMY } from "../../lib/utils";
import {
  applySpareAdjustments, MAX_SPARE_LINES, loadSpareCatalog, loadSpareOnHand, loadSpareVariantConfig, modelOptions, spareModels,
  type ShortLine, type SpareAdjustmentLine, type SpareAdjustmentOutcome,
} from "../lib/spare-wip-store";
import { offerFinishedToOrders, offerStockToOrders, refreshAfterPieces, spareActor } from "../lib/spare-wip-hooks";
import { loadOutOrders, planDamaged, type DamagedPlan } from "../lib/order-pieces";
import { ensurePendingMigrations } from "./production-orders/_helpers";
import { isDeadStockOrder } from "../lib/dead-stock-marks";
import { describeGiven, type FinishedGiven } from "../lib/fg-offer";
import { applyDeadStockFg, loadDeadStockOptions, loadDeadStockShelf, type DeadStockLine } from "../lib/dead-stock-fg";
import { invalidateProductionListCaches } from "../lib/po-list-cache";
import { nextMonthlyNumber } from "../lib/monthly-number";

const app = new Hono<Env>();

type AdjustmentType = "RM" | "WIP" | "FG";
type AdjustmentReason =
  | "FOUND"
  | "DAMAGED"
  | "COUNT_CORRECTION"
  | "WRITE_OFF"
  | "SERVICE_REPLACEMENT"
  | "OTHER";

type StockAdjustmentRow = {
  id: string;
  adjNo: string | null;
  type: AdjustmentType;
  itemId: string;
  itemCode: string;
  itemName: string | null;
  qtyDelta: number;
  unitCostSen: number;
  totalCostSen: number;
  direction: "IN" | "OUT";
  reason: AdjustmentReason;
  notes: string | null;
  adjustedBy: string | null;
  adjustedByName: string | null;
  adjustedAt: string;
  // Service-case backlink (SERVICE_REPLACEMENT issues from the case detail
  // page). Runtime-added lowercase column (migration 0164) — read dual-key.
  caseId?: string | null;
  caseid?: string | null;
};

const VALID_TYPES: AdjustmentType[] = ["RM", "WIP", "FG"];
const VALID_REASONS: AdjustmentReason[] = [
  "FOUND",
  "DAMAGED",
  "COUNT_CORRECTION",
  "WRITE_OFF",
  "SERVICE_REPLACEMENT",
  "OTHER",
];

// Self-applying migration — 0164. caseid is the optional service_cases.id
// backlink for SERVICE_REPLACEMENT adjustments (the "Replacement Parts" card
// on the case detail page). Module-level promise = one ALTER per isolate.
let pendingColumns = false;
async function ensureStockAdjustmentColumns(db: D1Database): Promise<void> {
  if (pendingColumns) return;

  try {
    await db
      .prepare("ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS caseid TEXT")
      .run();
  } catch {
    // ignore — column may already exist or DDL transiently rejected
  }
  pendingColumns = true;
}

function genId(): string {
  return `adj-${crypto.randomUUID().slice(0, 8)}`;
}

// ADJ-YYMM-NNN sequential, human-readable adjustment number. Added
// 2026-04-28 — older rows have NULL adjNo until backfilled.
export async function nextAdjNo(db: D1Database): Promise<string> {
  const yymm = mytYymm();
  return nextMonthlyNumber(db, { table: "stock_adjustments", column: "adjNo" }, `ADJ-${yymm}-`);
}

function rowToApi(r: StockAdjustmentRow) {
  return {
    id: r.id,
    adjNo: r.adjNo ?? "",
    type: r.type,
    itemId: r.itemId,
    itemCode: r.itemCode,
    // Lines saved before 2026-12-26 say "Spare"; the word is "Dead stock".
    itemName: (r.itemName ?? "").replace(/^Spare, /, "Dead stock, "),
    qtyDelta: r.qtyDelta,
    unitCostSen: r.unitCostSen,
    totalCostSen: r.totalCostSen,
    direction: r.direction,
    reason: r.reason,
    notes: r.notes ?? "",
    adjustedBy: r.adjustedBy ?? "",
    adjustedByName: r.adjustedByName ?? "",
    adjustedAt: r.adjustedAt,
    caseId: r.caseId ?? r.caseid ?? "",
  };
}

/**
 * The instant a YYYY-MM-DD starts in Malaysia (`days` later), written as
 * adjustedAt is (UTC ISO). Null for anything else, which is compared as sent.
 */
export function malaysiaMidnight(day: string, days = 0): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const start = Date.parse(`${day}T00:00:00+08:00`);
  return Number.isNaN(start) ? null : new Date(start + days * 86_400_000).toISOString();
}

// ---------------------------------------------------------------------------
// GET /api/stock-adjustments — list, optionally filtered by type / itemId /
// date range. Newest first.
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  const denied = await requireAnyRead(c, STOCK_ADJUSTMENTS_READ);
  if (denied) return denied;
  await ensureStockAdjustmentColumns(c.var.DB);
  const type = c.req.query("type");
  const itemId = c.req.query("itemId");
  const caseId = c.req.query("caseId");
  const from = c.req.query("from");
  const to = c.req.query("to");
  const ask = { ...readListAsk(c), words: [] };
  if (ask.badCursor) return c.json(BAD_CURSOR, 400);
  const orgId = getOrgId(c);
  const clauses: string[] = ["orgId = ?"];
  const params: string[] = [orgId];
  if (type) {
    clauses.push("type = ?");
    params.push(type);
  }
  if (itemId) {
    clauses.push("itemId = ?");
    params.push(itemId);
  }
  if (caseId) {
    clauses.push("caseid = ?");
    params.push(caseId);
  }
  if (from) {
    clauses.push("adjustedAt >= ?");
    params.push(malaysiaMidnight(from) ?? from);
  }
  if (to) {
    // A plain date means the whole of that day, so stop before the next one.
    const nextDay = malaysiaMidnight(to, 1);
    clauses.push(nextDay ? "adjustedAt < ?" : "adjustedAt <= ?");
    params.push(nextDay ?? to);
  }
  const page = olderPage(ask, clauses, params, "adjusted_at");
  const res = await c.var.DB
    .prepare(`SELECT * FROM stock_adjustments ${page.sql}`)
    .bind(...page.binds)
    .all<StockAdjustmentRow>();
  const cut = cutPage(c, ask, res.results, (r) => r.adjustedAt);
  const list = cut.items.map(rowToApi);
  // Which order took the pieces, or that they are still dead stock.
  const went = await loadWentTo(freshReads(c.var.DB), list);
  const rows = list.map((r) => (went.has(r.id) ? { ...r, wentTo: went.get(r.id) } : r));
  const data = (await hasAnyRead(c, STOCK_ADJUSTMENT_VALUES_READ)) ? rows : withoutMoney(rows);
  return c.json({ success: true, data, total: data.length, nextCursor: cut.nextCursor });
});

// ---------------------------------------------------------------------------
// Spare WIP: finished pieces no order owns (lib/spare-wip-store.ts).
//
// GET  /spare-options                    the models to pick from, plus lists
// GET  /spare-on-hand                    spare pieces on hand, one row per piece
// GET  /spare-options?category=&model=   one model: parts, departments, sizes
// POST /wip-bulk                         many lines, all or none
//   { requestId, lines: [{ category, model, partId, deptCode, sizeCode?, anySize?,
//       specials?, fabricCode?, divanHeightInches?, totalHeightInches?,
//       direction: "IN"|"OUT", qty, reason, notes? }] }
//   or { wipItemId, direction, qty, reason, notes? } for a row in the WIP list,
//   or { jobCardId, direction: "OUT", reason, notes? } for a finished piece of
//   an order (lib/order-pieces.ts). Its steps are to be made again.
// POST /wip-out-orders  { lines }: which orders the OUT lines would take from
// ---------------------------------------------------------------------------
app.get("/spare-options", async (c) => {
  const denied = await requirePermission(c, "inventory", "read");
  if (denied) return denied;
  const db = c.var.DB;
  const [catalog, config] = await Promise.all([loadSpareCatalog(db, getOrgId(c)), loadSpareVariantConfig(db)]);
  const category = c.req.query("category") ?? "";
  const model = c.req.query("model") ?? "";
  if (!model) return c.json({ success: true, data: { models: spareModels(catalog), config } });
  return c.json({ success: true, data: modelOptions(catalog, category, model, config.sofaSizes) });
});

app.get("/spare-on-hand", async (c) => {
  const denied = await requirePermission(c, "inventory", "read");
  if (denied) return denied;
  return c.json({ success: true, data: await loadSpareOnHand(freshReads(c.var.DB), getOrgId(c)) });
});

async function auditSpare(c: Context<Env>, requestId: string, out: SpareAdjustmentOutcome): Promise<void> {
  if (!out.ok || out.replayed) return;
  await emitAudit(c, {
    resource: "stock-adjustments",
    resourceId: requestId,
    action: "create",
    after: { type: "WIP", spare: out.saved },
  });
}

/** What was put in goes to the orders waiting for it. */
async function offerStockIn(c: Context<Env>, out: SpareAdjustmentOutcome): Promise<void> {
  if (!out.ok || out.replayed) return;
  await offerStockToOrders(c, { codes: out.saved.filter((s) => s.direction === "IN").map((s) => s.wipCode) });
}

app.post("/wip-bulk", async (c) => {
  const denied = await requirePermission(c, "inventory", "create");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { requestId?: unknown; lines?: unknown } | null;
  if (!body) return c.json({ success: false, error: "Invalid request body", errors: [] }, 400);
  const requestId = String(body.requestId ?? "");
  const lines = body.lines as SpareAdjustmentLine[];
  const actor = await spareActor(c);
  const db = freshReads(c.var.DB);
  // A line can name a finished piece of an order.
  let damaged: DamagedPlan | null = null;
  if (Array.isArray(lines) && lines.length <= MAX_SPARE_LINES && lines.some((l) => l?.jobCardId)) {
    const notAllowed = await requirePermission(c, "production-orders", "update");
    if (notAllowed) return notAllowed;
    await ensurePendingMigrations(c.var.DB);
    damaged = await planDamaged(db, getOrgId(c), actor, lines);
  }
  const out = await applySpareAdjustments(db, {
    orgId: getOrgId(c), actor, requestId, lines, pieces: damaged?.pieces, also: damaged?.also,
  });
  if (!out.ok) return c.json({ success: false, error: out.error, errors: out.errors }, out.status);
  if (damaged && !out.replayed) await bumpWorkers(db, damaged.people);
  await auditSpare(c, requestId, out);
  if (damaged && !out.replayed) {
    await Promise.all(damaged.taken.map((x) => {
      const adjNo = out.saved.find((s) => s.line === x.line)?.adjNo ?? "";
      return emitAudit(c, {
        resource: x.docType, resourceId: x.docId, action: "piece-out",
        after: { note: `Piece taken out of stock by ${adjNo}. To make again: ${x.steps.join(", ")}`, wipCode: x.wipCode, qty: x.qty, from: x.poNo, reason: lines[x.line - 1].reason },
      });
    }));
    await refreshAfterPieces(c, damaged.poIds, damaged.poIds);
  }
  await offerStockIn(c, out);
  return c.json({ success: true, data: out.saved, replayed: out.replayed }, out.replayed ? 200 : 201);
});

app.post("/wip-out-orders", async (c) => {
  const denied = await requirePermission(c, "inventory", "create");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { lines?: unknown } | null;
  const lines = body?.lines as SpareAdjustmentLine[];
  if (!Array.isArray(lines)) return c.json({ success: false, error: "Invalid request body", errors: [] }, 400);
  const db = freshReads(c.var.DB);
  const short: ShortLine[] = [];
  const own = lines.filter((l) => l?.jobCardId);
  const rest = lines.map((l, i) => ({ l, i })).filter((x) => !x.l?.jobCardId);
  if (rest.length === 0) return c.json({ success: true, data: [] });
  const out = await applySpareAdjustments(db, {
    orgId: getOrgId(c), actor: { id: null, name: null }, requestId: `look-${crypto.randomUUID()}`, lines: rest.map((x) => x.l),
    onShort: (s) => short.push({ ...s, line: rest[s.line - 1].i + 1 }),
  });
  if (!out.ok) {
    return c.json({ success: false, error: out.error, errors: out.errors.map((e) => ({ ...e, line: rest[e.line - 1].i + 1 })) }, out.status);
  }
  return c.json({ success: true, data: await loadOutOrders(db, getOrgId(c), short, own.map((l) => String(l.jobCardId))) });
});

// ---------------------------------------------------------------------------
// Finished dead stock: finished goods no order owns (lib/dead-stock-fg.ts).
//
// GET  /fg-options   products with a BOM, what each varies by, and the lists
// GET  /fg-shelf     what is on the shelf now, one row per exact build
// POST /fg-bulk      many lines, all or none
//   { requestId, lines: [
//       { direction: "IN", productCode, fabricCode?, seatSize?, divanHeightInches?,
//         gapInches?, legHeightInches?, specials?, qty, reason, notes? },
//       { direction: "OUT", shelfKey, qty, reason, notes? } ] }
// ---------------------------------------------------------------------------
app.get("/fg-options", async (c) => {
  const denied = await requirePermission(c, "inventory", "read");
  if (denied) return denied;
  return c.json({ success: true, data: await loadDeadStockOptions(c.var.DB, getOrgId(c)) });
});

app.get("/fg-shelf", async (c) => {
  const denied = await requirePermission(c, "inventory", "read");
  if (denied) return denied;
  return c.json({ success: true, data: await loadDeadStockShelf(freshReads(c.var.DB), getOrgId(c)) });
});

app.post("/fg-bulk", async (c) => {
  const denied = await requirePermission(c, "inventory", "create");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { requestId?: unknown; lines?: unknown } | null;
  if (!body) return c.json({ success: false, error: "Invalid request body", errors: [] }, 400);
  const requestId = String(body.requestId ?? "");
  const out = await applyDeadStockFg(freshReads(c.var.DB), {
    orgId: getOrgId(c),
    actor: await spareActor(c),
    requestId,
    lines: body.lines as DeadStockLine[],
  });
  if (!out.ok) return c.json({ success: false, error: out.error, errors: out.errors }, out.status);
  let given: FinishedGiven[] = [];
  if (!out.replayed) {
    await emitAudit(c, {
      resource: "stock-adjustments", resourceId: requestId, action: "create",
      after: { type: "FG", deadStock: out.saved },
    });
    if (out.saved.some((s) => s.direction === "IN")) given = await offerFinishedToOrders(c);
    // The adjustment is saved: a failed cache wipe must not turn it into an error.
    await invalidateProductionListCaches(c, getOrgId(c)).catch((e: unknown) => {
      console.error("[stock-adjustments] saved, but the sheets could not be refreshed", e);
    });
    await dropFgStockSnapshot(c.var.DB, getOrgId(c));
  }
  return c.json({ success: true, data: out.saved, given, notes: describeGiven(given), replayed: out.replayed }, out.replayed ? 200 : 201);
});

// ---------------------------------------------------------------------------
// POST /api/stock-adjustments — create one adjustment, atomically post the
// inventory + cost-ledger + audit entries.
//
// Body: {
//   type: 'RM'|'WIP'|'FG',
//   itemId: string,         // raw_materials.id | wip_items.id | fg_batches.id
//   qtyDelta: number,       // signed; positive = add, negative = subtract
//   unitCostSen: number,    // per-unit cost at adjustment time (from UI prefill)
//   reason: 'FOUND'|'DAMAGED'|'COUNT_CORRECTION'|'WRITE_OFF'|'SERVICE_REPLACEMENT'|'OTHER',
//   notes?: string,
//   adjustedBy?: string,    // user id (frontend pulls from auth)
//   adjustedByName?: string,
//   caseId?: string,        // service_cases.id — SERVICE_REPLACEMENT backlink
// }
// ---------------------------------------------------------------------------
// The batch is one transaction. A subtraction that would leave less than zero
// raises (the CAST of a value naming a column cannot be folded early), so the
// whole batch rolls back — same marker pattern as grn.ts GRN_LINE_RACE_MARKER.
const STOCK_SHORT_MARKER = "stock_adj_short";
function outGuarded(
  db: D1Database,
  table: string,
  col: string,
  id: string,
  qty: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE ${table}
          SET ${col} = CASE
                WHEN ${col} >= ? THEN ${col} - ?
                ELSE CAST('${STOCK_SHORT_MARKER}:' || id AS DOUBLE PRECISION)
              END
        WHERE id = ?`,
    )
    .bind(qty, qty, id);
}

app.post("/", idempotent(), async (c) => {
  const denied = await requirePermission(c, "inventory", "create");
  if (denied) return denied;
  await ensureStockAdjustmentColumns(c.var.DB);
  try {
    const body = await c.req.json();
    const type = body.type as AdjustmentType;
    const itemId = body.itemId as string;
    const qtyDelta = Number(body.qtyDelta);
    const unitCostSen = roundSen(Number(body.unitCostSen) || 0);
    const reason = body.reason as AdjustmentReason;

    // ---- validate ----
    if (!type || !VALID_TYPES.includes(type)) {
      return c.json(
        { success: false, error: "type must be RM, WIP, or FG" },
        400,
      );
    }
    if (!itemId) {
      return c.json({ success: false, error: "itemId is required" }, 400);
    }
    if (!Number.isFinite(qtyDelta) || qtyDelta === 0) {
      return c.json(
        { success: false, error: "qtyDelta must be non-zero" },
        400,
      );
    }
    if (!reason || !VALID_REASONS.includes(reason)) {
      return c.json(
        {
          success: false,
          error:
            "reason must be one of FOUND/DAMAGED/COUNT_CORRECTION/WRITE_OFF/SERVICE_REPLACEMENT/OTHER",
        },
        400,
      );
    }
    // An RM stock-IN with no cost writes a 0-sen FIFO layer that later
    // consumption values at zero. WIP/FG write no layer and have no cost source.
    if (qtyDelta > 0 && type === "RM" && !(unitCostSen > 0)) {
      return c.json(
        { success: false, error: "Unit cost must be greater than 0 for a raw-material stock-in" },
        400,
      );
    }
    // WIP goes through the spare record, or the next reset would wipe it. Taking
    // off is limited to the spare: the rest belongs to orders.
    if (type === "WIP") {
      const requestId = c.req.header("Idempotency-Key") || crypto.randomUUID();
      const db = freshReads(c.var.DB);
      const out = await applySpareAdjustments(db, {
        orgId: getOrgId(c),
        actor: await spareActor(c),
        requestId,
        lines: [{
          wipItemId: itemId,
          direction: qtyDelta > 0 ? "IN" : "OUT",
          qty: Math.abs(qtyDelta),
          reason,
          notes: (body.notes as string) ?? "",
        }],
      });
      if (!out.ok) {
        return c.json({ success: false, error: out.errors[0]?.message ?? out.error }, out.status);
      }
      await auditSpare(c, requestId, out);
      await offerStockIn(c, out);
      const row = await db
        .prepare("SELECT * FROM stock_adjustments WHERE id = ?")
        .bind(out.saved[0].id)
        .first<StockAdjustmentRow>();
      return c.json({ success: true, data: row ? rowToApi(row) : out.saved[0] }, 201);
    }
    const caseId =
      typeof body.caseId === "string" && body.caseId.trim()
        ? body.caseId.trim()
        : null;

    // ---- look up the item to get itemCode + itemName + current qty ----
    let itemCode = "";
    let itemName: string | null = null;
    let currentQty = 0;

    if (type === "RM") {
      const row = await c.var.DB
        .prepare(
          // `description` — raw_materials has no item_name. Every RM stock
          // adjustment died here on a column that does not exist.
          `SELECT itemCode, description, balanceQty FROM raw_materials WHERE id = ?`,
        )
        .bind(itemId)
        .first<{ itemCode: string; description: string | null; balanceQty: number }>();
      if (!row) {
        return c.json({ success: false, error: "Raw material not found" }, 404);
      }
      itemCode = row.itemCode;
      itemName = row.description;
      currentQty = row.balanceQty;
    } else {
      // FG: itemId points at fg_batches.id
      const row = await c.var.DB
        .prepare(
          `SELECT id, productId, productionOrderId, remainingQty FROM fg_batches WHERE id = ?`,
        )
        .bind(itemId)
        .first<{ id: string; productId: string; productionOrderId: string | null; remainingQty: number }>();
      if (!row) {
        return c.json({ success: false, error: "FG batch not found" }, 404);
      }
      // The lot alone would move and leave the piece itself on the shelf.
      if (row.productionOrderId && (await isDeadStockOrder(c.var.DB, row.productionOrderId))) {
        return c.json(
          { success: false, error: "This is finished dead stock. Take it off by picking it from the dead stock shelf." },
          409,
        );
      }
      const prod = await c.var.DB
        .prepare(`SELECT code, name FROM products WHERE id = ?`)
        .bind(row.productId)
        .first<{ code: string; name: string }>();
      itemCode = prod?.code ?? row.productId;
      itemName = prod?.name ?? null;
      currentQty = row.remainingQty;
    }

    // ---- guard against negative-going-below-zero adjustments ----
    if (qtyDelta < 0 && currentQty + qtyDelta < 0) {
      return c.json(
        {
          success: false,
          error: `Cannot subtract ${Math.abs(qtyDelta)} — only ${currentQty} currently on hand for ${itemCode}.`,
        },
        409,
      );
    }

    // ---- compose all writes ----
    const id = genId();
    let adjNo = await nextAdjNo(c.var.DB);
    const direction: "IN" | "OUT" = qtyDelta > 0 ? "IN" : "OUT";
    const nowIso = new Date().toISOString();
    const today = todayYmdMY();

    // FIFO consumption plan for RM OUT — walk rm_batches in receivedDate
    // ASC, id ASC and decide how much to take from each layer. We do this
    // BEFORE composing statements so the cost_ledger / stock_adjustments
    // rows can use the FIFO-derived true cost instead of the operator's
    // claimed unitCostSen (which was a v1 simplification — pre-fill from
    // weighted-avg, accept whatever the user typed).
    type FifoConsumption = {
      batchId: string;
      qty: number;
      unitCostSen: number;
      totalCostSen: number;
    };
    const fifoPlan: FifoConsumption[] = [];
    if (type === "RM" && direction === "OUT") {
      const remaining = Math.abs(qtyDelta);
      const batchesRes = await c.var.DB
        .prepare(
          `SELECT id, remainingQty, unitCostSen
             FROM rm_batches
            WHERE rmId = ? AND remainingQty > 0
            ORDER BY receivedDate ASC, id ASC`,
        )
        .bind(itemId)
        .all<{ id: string; remainingQty: number; unitCostSen: number }>();
      const batches = batchesRes.results ?? [];
      let stillToConsume = remaining;
      for (const b of batches) {
        if (stillToConsume <= 0) break;
        const take = Math.min(b.remainingQty, stillToConsume);
        if (take <= 0) continue;
        const layerCost = Math.round(take * b.unitCostSen);
        fifoPlan.push({
          batchId: b.id,
          qty: take,
          unitCostSen: b.unitCostSen,
          totalCostSen: layerCost,
        });
        stillToConsume -= take;
      }
      // If we couldn't satisfy from FIFO (e.g. balanceQty drifted from
      // sum(remainingQty) on legacy adjustments), fall back to the
      // operator's claimed cost for the residual. That keeps the
      // adjustment runnable while making the FIFO drift visible in the
      // ledger as a residual-cost entry.
      if (stillToConsume > 0) {
        const residualCost = Math.round(stillToConsume * unitCostSen);
        fifoPlan.push({
          batchId: "",
          qty: stillToConsume,
          unitCostSen,
          totalCostSen: residualCost,
        });
      }
    }
    // Effective unitCost + total cost for the stock_adjustments row.
    // For RM OUT the FIFO plan is authoritative; everything else uses the
    // operator-supplied unitCostSen as before.
    const totalCostSen =
      type === "RM" && direction === "OUT"
        ? fifoPlan.reduce((s, l) => s + l.totalCostSen, 0)
        : Math.round(Math.abs(qtyDelta) * unitCostSen);
    const effectiveUnitCostSen =
      type === "RM" && direction === "OUT" && Math.abs(qtyDelta) > 0
        ? Math.round(totalCostSen / Math.abs(qtyDelta))
        : unitCostSen;

    const stmts: D1PreparedStatement[] = [];

    // 1. stock_adjustments — the canonical record. unitCostSen reflects the
    // FIFO-derived effective cost for RM OUT (vs the operator's claimed
    // pre-fill); totalCostSen is the true cost out of stock.
    // H3 B2: the batch opens with the numbering lock + "still free" check
    // (doc-no-guard.ts); on a clash the number is re-read and both swapped.
    const headerInsert = (no: string): D1PreparedStatement =>
      c.var.DB.prepare(
        `INSERT INTO stock_adjustments (id, adjNo, type, itemId, itemCode, itemName,
           qtyDelta, unitCostSen, totalCostSen, direction, reason, notes,
           adjustedBy, adjustedByName, adjustedAt, caseid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        no,
        type,
        itemId,
        itemCode,
        itemName,
        qtyDelta,
        effectiveUnitCostSen,
        totalCostSen,
        direction,
        reason,
        (body.notes as string) ?? null,
        (body.adjustedBy as string) ?? null,
        (body.adjustedByName as string) ?? null,
        nowIso,
        caseId,
        nowIso,
      );
    stmts.push(...docNoGuardStatements(c.var.DB, "stock_adjustments", adjNo), headerInsert(adjNo));

    // 2. stock_movements — audit ledger ("what physically moved")
    const movementType = direction === "IN" ? "STOCK_IN" : "STOCK_OUT";
    stmts.push(
      c.var.DB.prepare(
        `INSERT INTO stock_movements (id, type, productCode, productName,
           quantity, reason, performedBy, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        `mv-${id}`,
        movementType,
        itemCode,
        itemName,
        Math.abs(qtyDelta),
        `${reason}: stock adjustment ${id}${body.notes ? " — " + body.notes : ""}`,
        (body.adjustedByName as string) ?? null,
        nowIso,
      ),
    );

    // 3. cost_ledger — financial impact. For RM OUT we emit one row per
    // FIFO layer consumed so each entry carries the batchId + that layer's
    // true unitCostSen — auditors can reconstruct the consumption trail.
    // Other paths (RM IN, WIP, FG) keep the single-row behaviour.
    if (type === "RM" && direction === "OUT" && fifoPlan.length > 0) {
      for (let i = 0; i < fifoPlan.length; i++) {
        const layer = fifoPlan[i];
        stmts.push(
          c.var.DB.prepare(
            `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
               qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
             VALUES (?, ?, 'ADJUSTMENT', 'RM', ?, ?, ?, 'OUT', ?, ?, 'STOCK_ADJUSTMENT', ?, ?)`,
          ).bind(
            `cl-${id}-${i}`,
            today,
            itemId,
            layer.batchId || null,
            layer.qty,
            layer.unitCostSen,
            layer.totalCostSen,
            id,
            `${reason} (FIFO layer ${i + 1}/${fifoPlan.length}${
              layer.batchId ? "" : " — residual, no batch"
            })${body.notes ? ": " + body.notes : ""}`,
          ),
        );
      }
    } else {
      stmts.push(
        c.var.DB.prepare(
          `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
             qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
           VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, ?, 'STOCK_ADJUSTMENT', ?, ?)`,
        ).bind(
          `cl-${id}`,
          today,
          type,
          itemId,
          null,
          Math.abs(qtyDelta),
          direction,
          unitCostSen,
          totalCostSen,
          id,
          `${reason}${body.notes ? ": " + body.notes : ""}`,
        ),
      );
    }

    // 4. UPDATE the parent item's qty + (for RM IN) create FIFO batch.
    // A subtraction re-checks the on-hand qty inside the batch (outGuarded):
    // the guard above read it before the batch, so two saves at once could
    // both pass it and take the qty below zero.
    const qtyUpdate = (table: string, col: string): D1PreparedStatement =>
      direction === "OUT"
        ? outGuarded(c.var.DB, table, col, itemId, -qtyDelta)
        : c.var.DB.prepare(
            `UPDATE ${table} SET ${col} = ${col} + ? WHERE id = ?`,
          ).bind(qtyDelta, itemId);
    if (type === "RM") {
      stmts.push(qtyUpdate("raw_materials", "balanceQty"));
      // Positive delta on RM = new FIFO cost layer.
      if (direction === "IN") {
        stmts.push(
          c.var.DB.prepare(
            `INSERT INTO rm_batches (id, rmId, source, sourceRefId, receivedDate,
               originalQty, remainingQty, unitCostSen, created_at, notes)
             VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            `batch-${id}`,
            itemId,
            id,
            today,
            qtyDelta,
            qtyDelta,
            unitCostSen,
            nowIso,
            `Stock adjustment (${reason})`,
          ),
        );
      }
      // RM with negative delta — consume the FIFO layers we computed up
      // front. Each plan entry knows exactly how much to take from a
      // specific batch; we DECREMENT remainingQty so sum(rm_batches.
      // remainingQty) stays in lockstep with raw_materials.balanceQty.
      // Residual entries (batchId="") leave a cost_ledger trail but no
      // rm_batches mutation — those are the "balanceQty drift" cases.
      if (direction === "OUT") {
        for (const layer of fifoPlan) {
          if (!layer.batchId) continue;
          stmts.push(
            outGuarded(c.var.DB, "rm_batches", "remainingQty", layer.batchId, layer.qty),
          );
        }
      }
    } else {
      // FG: adjust the batch's remaining qty
      stmts.push(qtyUpdate("fg_batches", "remainingQty"));
    }

    try {
      await withDocNoRetry(async (tryNo) => {
        if (tryNo > 0) {
          adjNo = await nextAdjNo(c.var.DB);
          stmts.splice(0, 3, ...docNoGuardStatements(c.var.DB, "stock_adjustments", adjNo), headerInsert(adjNo));
        }
        await c.var.DB.batch(stmts);
      });
    } catch (e) {
      if (String(e instanceof Error ? e.message : e).includes(STOCK_SHORT_MARKER)) {
        return c.json(
          {
            success: false,
            error: `Cannot subtract ${Math.abs(qtyDelta)} from ${itemCode} — another save just took that stock. Nothing was saved. Reload and try again.`,
          },
          409,
        );
      }
      throw e;
    }

    const created = await c.var.DB
      .prepare(`SELECT * FROM stock_adjustments WHERE id = ?`)
      .bind(id)
      .first<StockAdjustmentRow>();
    if (!created) {
      return c.json(
        { success: false, error: "Failed to reload after insert" },
        500,
      );
    }
    // The module header says "No approver — adjustments take effect
    // immediately. Audit trail is the safety net." That safety net did not
    // exist: this endpoint rewrites raw_materials.balanceQty / wip_items.stockQty
    // / fg_batches.remainingQty and writes cost_ledger value off the books with
    // no audit_events row. `before` is the on-hand quantity as read for the
    // below-zero guard, so a disputed count correction or write-off can be
    // traced to who made it.
    await emitAudit(c, {
      resource: "stock-adjustments",
      resourceId: id,
      action: "create",
      before: { type, itemId, itemCode, itemName, qty: currentQty },
      after: rowToApi(created),
    });
    return c.json({ success: true, data: rowToApi(created) }, 201);
  } catch (err) {
    return c.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Invalid request body",
      },
      400,
    );
  }
});

export default app;
