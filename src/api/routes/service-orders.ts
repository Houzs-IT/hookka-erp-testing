// ---------------------------------------------------------------------------
// Service Orders (换货服务) — Phase 3.
//
// A Service Order is a customer-reported defect on a SHIPPED unit. Source
// MUST be a SHIPPED Sales Order or SHIPPED Consignment Order (status IN
// ('SHIPPED','DELIVERED','INVOICED','CLOSED' for SO; equivalents for CO)).
// We validate that server-side on POST — never trust the client to filter.
//
// Three resolution modes (chosen at creation):
//   • REPRODUCE  — open a NEW production_order with service_order_id set
//                  and cost_category='REPAIR'. Mirrors the SO/CO PO shape
//                  but is its own cost bucket.
//   • STOCK_SWAP — pick an existing fg_batch and decrement its qty. The
//                  swapped FG ships immediately via the normal delivery
//                  flow (no new PO).
//   • REPAIR     — wait for the customer to return the defective unit;
//                  factory's REPAIR dept fixes it; reships.
//
// Lifecycle: OPEN → IN_PRODUCTION (A) | RESERVED (B) | IN_REPAIR (C)
//                 → READY_TO_SHIP → DELIVERED → CLOSED
//                 (CANCELLED only allowed from OPEN)
//
// We do NOT integrate with the shared production-builder for Mode A — that
// builder fans out into job_cards / WIP based on the BOM, which is the
// right thing for a fresh order but overkill for a single-unit replacement.
// Phase 3 keeps it simple: a 1-line production_orders row with the same
// shape as a normal PO, status PENDING, cost_category='REPAIR'. The user
// can manually create the job_cards through the existing scan flow if
// they want full WIP tracking — out of scope for v1.
// ---------------------------------------------------------------------------
import { todayYmdMY } from "../../lib/utils";
import { Hono } from "hono";
import type { Env } from "../worker";
import { gateExchange } from "../lib/service-approval";
import { requireAnyRead, requirePermission } from "../lib/rbac";
import { customerScopeSql, denyForeignRecord } from "../lib/customer-scope";
import { invalidateProductionListCaches } from "../lib/po-list-cache";
import { getOrgId } from "../lib/tenant";
import { operatorSafeError } from "../../lib/humanize-error";
import {
  SERVICE_MODE_SPECS,
  modeSpec,
  spawnProblemsMessage,
  validateSpawnLines,
  type CatalogueProduct,
  type SpawnLineInput,
  type ValidatedLine,
} from "../../lib/service-order-modes";
import { BAD_CURSOR, cutPage, likeTest, olderPage, readListAsk, rowsForIds, searchSql, statusCounts } from "../lib/older-list";
import { mytYymm } from "../../lib/doc-number";
import { SERVICE_CASES_READ } from "../lib/read-gates";
import { nextMonthlyNumber } from "../lib/monthly-number";
import { orderHasPieceOut } from "../lib/order-pieces-out";
import { freshReads } from "../lib/db-reads";
import { onceSelfApply } from "../lib/self-apply";
import { marks } from "../lib/sql-values";
import { ensurePendingMigrations } from "./production-orders/_helpers";

const app = new Hono<Env>();

// The affected-item rules (which mode needs a real `products` row, and the
// tolerant `1041 (Q)` → `1041-(Q)` lookup) live in src/lib/service-order-modes
// so the Spawn dialog refuses on exactly the same rule this route refuses on.
// Before 2026-08-10 each side had its own idea and they contradicted: the
// dialog called the code "optional", this route bound `productId ?? ""` into
// `production_orders.product_id` (a FK to `products`), and Postgres rejected
// the whole insert with a constraint name the operator was then shown.
async function loadCatalogue(db: D1Database): Promise<CatalogueProduct[]> {
  const res = await db
    .prepare("SELECT id, code, name FROM products")
    .all<{ id: string; code: string | null; name: string | null }>();
  return (res.results ?? []).map((p) => ({
    id: p.id,
    code: p.code ?? "",
    name: p.name ?? "",
  }));
}

/**
 * Find the finished-goods batch a STOCK_SWAP line will draw from.
 *
 * The caller may pass an explicit batch id, but every picker in the app has
 * been feeding this field a PRODUCT id: they are all populated from
 * `/api/inventory`, whose `finishedProducts` is the `products` table, not
 * `fg_batches` (ids look like `prod-53` vs `FGB-260505-03-e9e0b7`). So a hint
 * that is not a batch is ignored rather than 404'd, and we select FIFO from
 * the resolved product's own batches — which is what the operator meant and
 * the only thing that can actually succeed.
 */
async function resolveSwapBatch(
  db: D1Database,
  productId: string,
  qty: number,
  hint: string | null,
): Promise<
  | { ok: true; batchId: string }
  | { ok: false; reason: "wrong-product" | "none" | "short"; onHand: number }
> {
  if (hint) {
    const explicit = await db
      .prepare("SELECT id, productId, remainingQty FROM fg_batches WHERE id = ?")
      .bind(hint)
      .first<{ id: string; productId: string; remainingQty: number }>();
    if (explicit) {
      if (explicit.productId !== productId)
        return { ok: false, reason: "wrong-product", onHand: 0 };
      if (explicit.remainingQty < qty)
        return { ok: false, reason: "short", onHand: explicit.remainingQty };
      return { ok: true, batchId: explicit.id };
    }
    // Not a batch id — fall through to FIFO on the product.
  }

  const batch = await db
    .prepare(
      `SELECT id, remainingQty FROM fg_batches
        WHERE productId = ? AND remainingQty >= ?
        ORDER BY completedDate ASC, id ASC LIMIT 1`,
    )
    .bind(productId, qty)
    .first<{ id: string; remainingQty: number }>();
  if (batch) return { ok: true, batchId: batch.id };

  const total = await db
    .prepare(
      "SELECT COALESCE(SUM(remainingQty), 0) AS onHand FROM fg_batches WHERE productId = ?",
    )
    .bind(productId)
    .first<{ onHand: number }>();
  const onHand = Number(total?.onHand ?? 0);
  return { ok: false, reason: onHand > 0 ? "short" : "none", onHand };
}

function swapProblem(
  line: ValidatedLine,
  qty: number,
  r: { reason: "wrong-product" | "none" | "short"; onHand: number },
): string {
  const label = line.productCode
    ? `Line ${line.lineNo} (${line.productCode})`
    : `Line ${line.lineNo}`;
  if (r.reason === "wrong-product")
    return `${label}: the finished-goods batch picked for this line belongs to a different product. Pick the item again. Nothing was created.`;
  if (r.reason === "none")
    return `${label}: there is no finished-goods stock for this product, so there is nothing to swap. Use Reproduce to build a replacement, or Repair if the customer sends the unit back. Nothing was created.`;
  return `${label}: ${r.onHand} in finished-goods stock but no single batch holds the ${qty} needed. Swap fewer, or use Reproduce for the rest. Nothing was created.`;
}

// SHIPPED-equivalent statuses on the source order. Server-side guard for
// "we don't open service orders for stuff that hasn't gone out yet".
// COs additionally have PARTIALLY_SOLD / FULLY_SOLD as post-ship states
// (see migration 0064 status CHECK) — both qualify, since the unit is
// already in the customer's possession when those flags fire.
const SHIPPED_STATUSES_SO = ["SHIPPED", "DELIVERED", "INVOICED", "CLOSED"];
const SHIPPED_STATUSES_CO = [
  "SHIPPED",
  "DELIVERED",
  "INVOICED",
  "CLOSED",
  "PARTIALLY_SOLD",
  "FULLY_SOLD",
];

type Mode = "REPRODUCE" | "STOCK_SWAP" | "REPAIR";
type Status =
  | "OPEN"
  | "IN_PRODUCTION"
  | "RESERVED"
  | "IN_REPAIR"
  | "READY_TO_SHIP"
  | "DELIVERED"
  | "CLOSED"
  | "CANCELLED";

const VALID_MODES: Mode[] = ["REPRODUCE", "STOCK_SWAP", "REPAIR"];
const VALID_STATUSES: Status[] = [
  "OPEN",
  "IN_PRODUCTION",
  "RESERVED",
  "IN_REPAIR",
  "READY_TO_SHIP",
  "DELIVERED",
  "CLOSED",
  "CANCELLED",
];

// Adjacency-list of allowed status transitions. Drives the PUT /:id/status
// validator. Mode is checked at the call site — REPRODUCE goes to
// IN_PRODUCTION, STOCK_SWAP goes to RESERVED, REPAIR goes to IN_REPAIR;
// each mode has its own one-step path out of OPEN.
const STATUS_TRANSITIONS: Record<Status, Status[]> = {
  OPEN: ["IN_PRODUCTION", "RESERVED", "IN_REPAIR", "CANCELLED"],
  IN_PRODUCTION: ["READY_TO_SHIP", "CANCELLED"],
  RESERVED: ["READY_TO_SHIP", "CANCELLED"],
  IN_REPAIR: ["READY_TO_SHIP", "CANCELLED"],
  READY_TO_SHIP: ["DELIVERED"],
  DELIVERED: ["CLOSED"],
  CLOSED: [],
  // Cancel is undoable back to the stage it came from (owner 2026-08-04:
  // "i silap cancel"). `pre_cancel_status` records that stage; the undo also
  // restores the resolution production orders this cancel took down and
  // re-consumes the stock a STOCK_SWAP cancel handed back.
  CANCELLED: ["OPEN", "IN_PRODUCTION", "RESERVED", "IN_REPAIR"],
};

type SourceType = "SO" | "CO" | "EXTERNAL";

type ServiceOrderRow = {
  id: string;
  serviceOrderNo: string;
  // 0074: parent service_cases.id (NOT NULL). All case-level fields
  // (issue, photos, RCA, prevention, customer) live on the case, not
  // duplicated here.
  caseId: string;
  // Source order — denormalised from the parent case for convenience.
  // SO/CO/EXTERNAL.
  sourceType: SourceType;
  sourceId: string | null;
  sourceNo: string | null;
  customerId: string;
  customerName: string;
  // Nullable since 0072 — order can start mode-less ("Decide later")
  mode: Mode | null;
  status: Status;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string | null;
  closedAt: string | null;
  notes: string | null;
};

type ServiceOrderLineRow = {
  id: string;
  serviceOrderId: string;
  sourceLineId: string | null;
  productId: string | null;
  productCode: string | null;
  productName: string | null;
  qty: number;
  issueSummary: string | null;
  resolutionProductionOrderId: string | null;
  resolutionFgBatchId: string | null;
};

type ServiceOrderReturnRow = {
  id: string;
  serviceOrderId: string;
  serviceOrderLineId: string | null;
  productId: string | null;
  productCode: string | null;
  receivedAt: string;
  receivedBy: string | null;
  receivedByName: string | null;
  condition: "PENDING_DECISION" | "REPAIRABLE" | "SCRAPPED";
  repairNotes: string | null;
  repairedAt: string | null;
  repairedBy: string | null;
  repairedByName: string | null;
  scrappedViaAdjustmentId: string | null;
  notes: string | null;
  createdAt: string | null;
};

function genSvcId(): string {
  return `svc-${crypto.randomUUID().slice(0, 8)}`;
}
function genLineId(): string {
  return `svcl-${crypto.randomUUID().slice(0, 8)}`;
}
function genReturnId(): string {
  return `svcr-${crypto.randomUUID().slice(0, 8)}`;
}

// SVC-YYMM-NNN. The MM segment helps the user spot recent ones at a glance
// (a year of service orders at the bottom of the list otherwise blends
// into a wall of identical-looking IDs).
export async function nextServiceOrderNo(
  db: D1Database,
  now: Date,
): Promise<string> {
  return nextMonthlyNumber(db, { table: "service_orders", column: "serviceOrderNo" }, `SVC-${mytYymm(now)}-`);
}

function rowToApi(
  row: ServiceOrderRow,
  lines: ServiceOrderLineRow[],
  returns: ServiceOrderReturnRow[],
) {
  return {
    id: row.id,
    serviceOrderNo: row.serviceOrderNo,
    caseId: row.caseId,
    sourceType: row.sourceType,
    sourceId: row.sourceId ?? "",
    sourceNo: row.sourceNo ?? "",
    customerId: row.customerId,
    customerName: row.customerName,
    mode: row.mode,
    status: row.status,
    // Stage the cancel interrupted — the detail page offers to return here.
    // Dual-keyed: the column is snake_case but may come back camelCased.
    preCancelStatus:
      (row as { preCancelStatus?: string | null }).preCancelStatus ??
      (row as { pre_cancel_status?: string | null }).pre_cancel_status ??
      "",
    createdBy: row.createdBy ?? "",
    createdByName: row.createdByName ?? "",
    createdAt: row.createdAt ?? "",
    closedAt: row.closedAt ?? "",
    notes: row.notes ?? "",
    lines: lines
      .filter((l) => l.serviceOrderId === row.id)
      .map((l) => ({
        id: l.id,
        serviceOrderId: l.serviceOrderId,
        sourceLineId: l.sourceLineId ?? "",
        productId: l.productId ?? "",
        productCode: l.productCode ?? "",
        productName: l.productName ?? "",
        qty: l.qty,
        issueSummary: l.issueSummary ?? "",
        resolutionProductionOrderId: l.resolutionProductionOrderId ?? "",
        resolutionFgBatchId: l.resolutionFgBatchId ?? "",
      })),
    returns: returns
      .filter((r) => r.serviceOrderId === row.id)
      .map((r) => ({
        id: r.id,
        serviceOrderId: r.serviceOrderId,
        serviceOrderLineId: r.serviceOrderLineId ?? "",
        productId: r.productId ?? "",
        productCode: r.productCode ?? "",
        receivedAt: r.receivedAt,
        receivedBy: r.receivedBy ?? "",
        receivedByName: r.receivedByName ?? "",
        condition: r.condition,
        repairNotes: r.repairNotes ?? "",
        repairedAt: r.repairedAt ?? "",
        repairedBy: r.repairedBy ?? "",
        repairedByName: r.repairedByName ?? "",
        scrappedViaAdjustmentId: r.scrappedViaAdjustmentId ?? "",
        notes: r.notes ?? "",
        createdAt: r.createdAt ?? "",
      })),
  };
}

// ---------------------------------------------------------------------------
// Source-order lookup. Returns the validated SO/CO header (or 4xx info).
// ---------------------------------------------------------------------------
type SourceOrderSummary = {
  id: string;
  customerId: string;
  customerName: string;
  status: string;
  companyOrderId: string;
  customerState: string | null;
  // Delivery hub of the source order — copied onto the service order at
  // creation so a service PO dispatched to a DO resolves the SAME
  // hub/address/state a normal sales order would (DO-2606-030 printed a blank
  // Deliver-To because the service chain carried no hub at all).
  hubId: string | null;
};

async function loadSourceOrder(
  db: D1Database,
  sourceType: "SO" | "CO",
  sourceId: string,
): Promise<SourceOrderSummary | null> {
  if (sourceType === "SO") {
    const row = await db
      .prepare(
        `SELECT id, customerId, customerName, status, companySOId, customerState, hubId
         FROM sales_orders WHERE id = ?`,
      )
      .bind(sourceId)
      .first<{
        id: string;
        customerId: string;
        customerName: string;
        status: string;
        companySOId: string | null;
        customerState: string | null;
        hubId: string | null;
      }>();
    if (!row) return null;
    return {
      id: row.id,
      customerId: row.customerId,
      customerName: row.customerName,
      status: row.status,
      companyOrderId: row.companySOId ?? "",
      customerState: row.customerState,
      hubId: row.hubId,
    };
  }
  const row = await db
    .prepare(
      `SELECT id, customerId, customerName, status, companyCOId, customerState, hubId
       FROM consignment_orders WHERE id = ?`,
    )
    .bind(sourceId)
    .first<{
      id: string;
      customerId: string;
      customerName: string;
      status: string;
      companyCOId: string | null;
      customerState: string | null;
      hubId: string | null;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    customerId: row.customerId,
    customerName: row.customerName,
    status: row.status,
    companyOrderId: row.companyCOId ?? "",
    customerState: row.customerState,
    hubId: row.hubId,
  };
}

// ---------------------------------------------------------------------------
// GET /api/service-orders — list with optional filters.
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  const denied = await requireAnyRead(c, SERVICE_CASES_READ);
  if (denied) return denied;
  const status = c.req.query("status");
  const customerId = c.req.query("customerId");
  const sourceType = c.req.query("sourceType");
  const ask = readListAsk(c);
  if (ask.badCursor) return c.json(BAD_CURSOR, 400);
  const clauses: string[] = [];
  const params: string[] = [];
  if (status) {
    clauses.push("status = ?");
    params.push(status);
  }
  if (customerId) {
    clauses.push("customerId = ?");
    params.push(customerId);
  }
  if (sourceType) {
    clauses.push("sourceType = ?");
    params.push(sourceType);
  }
  // Owner 2026-08-05: "service case 和 Service Order，那就是看他自己的客户的."
  const scope = await customerScopeSql(c, "customerId");
  if (scope.clause) {
    clauses.push(scope.clause);
    params.push(...scope.binds);
  }
  const search = searchSql(ask.words, ["service_order_no", "customer_name", "source_no"].map(likeTest));
  clauses.push(...search.clauses);
  params.push(...search.binds);
  const page = olderPage(ask, clauses, params);

  const orderRes = await c.var.DB.prepare(`SELECT * FROM service_orders ${page.sql}`)
    .bind(...page.binds)
    .all<ServiceOrderRow>();
  const { items: orders, nextCursor } = cutPage(c, ask, orderRes.results);
  const ids = orders.map((r) => r.id);
  const [lines, returns] = await Promise.all([
    rowsForIds<ServiceOrderLineRow>(c.var.DB, (holes) => `SELECT * FROM service_order_lines WHERE serviceOrderId IN (${holes})`, ids),
    rowsForIds<ServiceOrderReturnRow>(c.var.DB, (holes) => `SELECT * FROM service_order_returns WHERE serviceOrderId IN (${holes})`, ids),
  ]);
  const data = orders.map((r) => rowToApi(r, lines, returns));
  return c.json({ success: true, data, total: data.length, nextCursor });
});

// ---------------------------------------------------------------------------
// GET /api/service-orders/counts — per-status figures for a cut list.
// Registered before "/:id".
// ---------------------------------------------------------------------------
app.get("/counts", async (c) => {
  const denied = await requireAnyRead(c, SERVICE_CASES_READ);
  if (denied) return denied;
  const scope = await customerScopeSql(c, "customerId");
  const res = await c.var.DB
    .prepare(`SELECT status, COUNT(*) AS n FROM service_orders ${scope.clause ? `WHERE ${scope.clause}` : ""} GROUP BY status`)
    .bind(...scope.binds)
    .all<{ status: string; n: number | string }>();
  return c.json({ success: true, data: statusCounts(res.results) });
});

// ---------------------------------------------------------------------------
// GET /api/service-orders/:id — one with lines + returns nested.
// ---------------------------------------------------------------------------
app.get("/:id", async (c) => {
  const denied = await requireAnyRead(c, SERVICE_CASES_READ);
  if (denied) return denied;
  const id = c.req.param("id");
  const [row, lineRes, returnRes] = await Promise.all([
    c.var.DB.prepare("SELECT * FROM service_orders WHERE id = ?")
      .bind(id)
      .first<ServiceOrderRow>(),
    c.var.DB.prepare(
      "SELECT * FROM service_order_lines WHERE serviceOrderId = ?",
    )
      .bind(id)
      .all<ServiceOrderLineRow>(),
    c.var.DB.prepare(
      "SELECT * FROM service_order_returns WHERE serviceOrderId = ? ORDER BY received_at DESC",
    )
      .bind(id)
      .all<ServiceOrderReturnRow>(),
  ]);
  if (!row) {
    return c.json({ success: false, error: "Service order not found" }, 404);
  }
  return c.json({
    success: true,
    data: rowToApi(row, lineRes.results ?? [], returnRes.results ?? []),
  });
});

// ---------------------------------------------------------------------------
// POST /api/service-orders — spawn a service order from a parent case.
//
// Per migration 0074: every service order belongs to a parent service_case.
// The case carries the customer + issue + photos + RCA fields; the order
// carries only resolution-specific data (mode, lines, returns).
//
// Body: {
//   caseId: string,                          // REQUIRED — parent case id
//   mode?: 'REPRODUCE'|'STOCK_SWAP'|'REPAIR' | null,
//   notes?: string,
//   createdBy?: string, createdByName?: string,
//   lines: [{
//     sourceLineId?: string,
//     productId?: string, productCode?: string, productName?: string,
//     qty: number,
//     issueSummary?: string,
//     resolutionFgBatchId?: string,         // STOCK_SWAP only
//   }],
// }
//
// Side effects per mode:
//   REPRODUCE  — INSERT production_orders rows (cost_category='REPAIR'),
//                status flips to IN_PRODUCTION.
//   STOCK_SWAP — decrement fg_batches.remainingQty, status flips to RESERVED.
//   REPAIR     — no side effects beyond the SVC + lines rows; status stays
//                OPEN until a return is logged.
//   null       — "Decide later"; no side effects, status stays OPEN.
//                Pick mode later via PUT /:id/mode.
// ---------------------------------------------------------------------------

const SVC_STATUS_MOVED = "SVC_STATUS_MOVED";
const SVC_STOCK_GONE = "SVC_STOCK_GONE";

// Columns this file writes, added before the first write: a deploy runs no
// migration. A failed round is tried again by the next request.
const ensureServiceOrderMigrations = onceSelfApply("service-orders", [
  // 0158 — delivery hub inherited from the source SO/CO so service POs
  // dispatch with a real address/state (DO-2606-030 root cause).
  "ALTER TABLE service_orders ADD COLUMN IF NOT EXISTS hubId TEXT",
  // The stage a cancel interrupted, so it can be undone exactly rather than
  // guessed (owner 2026-08-04: "i silap cancel").
  "ALTER TABLE service_orders ADD COLUMN IF NOT EXISTS pre_cancel_status TEXT",
  // What the line's production order was when the service order was cancelled:
  // the undo puts back only the ones that cancel took down.
  "ALTER TABLE service_order_lines ADD COLUMN IF NOT EXISTS po_status_at_cancel TEXT",
]);

app.post("/", async (c) => {
  const denied = await requirePermission(c, "service-orders", "create");
  if (denied) return denied;
  await ensureServiceOrderMigrations(c.var.DB);
  try {
    const body = (await c.req.json()) as Record<string, unknown>;

    const caseId = String(body.caseId ?? "").trim();
    if (!caseId) {
      return c.json({ success: false, error: "caseId is required" }, 400);
    }
    const notMine = await denyForeignRecord(c, "service_case", caseId);
    if (notMine) return notMine;

    // Load the parent case for source / customer info.
    type CaseRow = {
      id: string;
      sourceType: SourceType;
      sourceId: string | null;
      sourceNo: string | null;
      customerId: string | null;
      customerName: string;
      customerState: string | null;
      status: string;
    };
    const caseRow = await c.var.DB
      .prepare(
        "SELECT id, sourceType, sourceId, sourceNo, customerId, customerName, customerState, status FROM service_cases WHERE id = ?",
      )
      .bind(caseId)
      .first<CaseRow>();
    if (!caseRow) {
      return c.json({ success: false, error: `Service case ${caseId} not found` }, 404);
    }
    if (caseRow.status === "CANCELLED" || caseRow.status === "CLOSED") {
      return c.json(
        { success: false, error: `Cannot spawn an order on a ${caseRow.status} case. Reopen the case first.` },
        409,
      );
    }

    const mode = (body.mode as Mode | null | undefined) ?? null;
    if (mode !== null && !VALID_MODES.includes(mode)) {
      return c.json(
        { success: false, error: "mode must be REPRODUCE, STOCK_SWAP, REPAIR, or null" },
        400,
      );
    }

    // 1-to-1 exchange (STOCK_SWAP / REPRODUCE) needs an approved case first.
    const exchangeBlock = await gateExchange(c, caseId, mode);
    if (exchangeBlock) {
      return c.json({ success: false, error: exchangeBlock.error }, exchangeBlock.status);
    }

    // For SO/CO: re-validate the source order is still shipped (user could
    // have spawned an order weeks after opening the case; meanwhile the SO
    // could have been cancelled). EXTERNAL skips the check entirely.
    type Source = {
      id: string;
      customerId: string;
      customerName: string;
      customerState: string | null;
      companyOrderId: string | null;
      status: string;
      hubId: string | null;
      items: Array<{ id: string; productId: string | null; productCode: string | null; productName: string | null; quantity: number }>;
    };
    let source: Source;
    if (caseRow.sourceType === "EXTERNAL") {
      source = {
        id: "external",
        customerId: caseRow.customerId ?? "",
        customerName: caseRow.customerName,
        customerState: caseRow.customerState,
        companyOrderId: null,
        status: "EXTERNAL",
        // EXTERNAL cases have no source order to inherit a hub from — the DO
        // create path falls back to the customer's default hub and (since
        // 2026-06-11) flags a still-blank address in red instead of silently
        // printing "-".
        hubId: null,
        items: [],
      };
    } else {
      if (!caseRow.sourceId) {
        return c.json(
          { success: false, error: "Parent case has no sourceId — fix the case first" },
          400,
        );
      }
      const loaded = await loadSourceOrder(
        c.var.DB,
        caseRow.sourceType as "SO" | "CO",
        caseRow.sourceId,
      );
      if (!loaded) {
        return c.json(
          { success: false, error: `Source ${caseRow.sourceType} ${caseRow.sourceId} not found` },
          404,
        );
      }
      const shippedSet =
        caseRow.sourceType === "SO" ? SHIPPED_STATUSES_SO : SHIPPED_STATUSES_CO;
      // A part-delivered order is not SHIPPED yet, and its delivered piece can still be faulty.
      if (
        !shippedSet.includes(loaded.status) &&
        !(caseRow.sourceType === "SO" && (await orderHasPieceOut(c.var.DB, caseRow.sourceId)))
      ) {
        return c.json(
          {
            success: false,
            error: `Source order is in ${loaded.status} status. Only shipped orders can have a service order spawned.`,
          },
          409,
        );
      }
      source = loaded as Source;
    }

    const sourceType: SourceType = caseRow.sourceType;
    const sourceId = caseRow.sourceId;

    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    if (rawLines.length === 0) {
      return c.json(
        {
          success: false,
          error: "Add at least one affected item before spawning the order.",
        },
        400,
      );
    }

    // ---- resolve the affected items against the catalogue FIRST ----
    // Everything this refuses, it refuses with nothing written and nothing
    // even attempted. The old code discovered a bad product only when the
    // INSERT reached Postgres, so the operator's error was a FK constraint
    // name instead of "which line, and what to do".
    const catalogue = await loadCatalogue(c.var.DB);
    const validation = validateSpawnLines(
      mode,
      rawLines as SpawnLineInput[],
      catalogue,
    );
    if (validation.problems.length > 0) {
      return c.json(
        { success: false, error: spawnProblemsMessage(validation.problems) },
        400,
      );
    }
    const resolvedLines = validation.lines;

    // ---- compose ----
    const now = new Date();
    const nowIso = now.toISOString();
    const serviceOrderNo = await nextServiceOrderNo(c.var.DB, now);
    const id = genSvcId();

    // Start status — OPEN for all modes. Side-effects below may bump it.
    let initialStatus: Status = "OPEN";
    if (mode === "REPRODUCE") initialStatus = "IN_PRODUCTION";
    else if (mode === "STOCK_SWAP") initialStatus = "RESERVED";
    // REPAIR stays OPEN until the user logs a return.

    // Build line rows + side-effects per mode.
    const lineRows: ServiceOrderLineRow[] = [];
    const sideEffectStmts: D1PreparedStatement[] = [];

    for (let idx = 0; idx < resolvedLines.length; idx++) {
      const ln = resolvedLines[idx];
      const raw = rawLines[idx] as Record<string, unknown>;
      const lineId = genLineId();
      const qty = ln.qty;
      // NEVER `?? ""`. An empty string is not NULL, so Postgres runs the
      // production_orders.product_id FK check against it and rejects the whole
      // transaction. For the modes that write a product-bound row this is
      // already guaranteed non-null by validateSpawnLines above; for REPAIR it
      // stays null, which the column allows.
      const productId = ln.productId;
      const productCode = ln.productCode;
      const productName = ln.productName;

      let resolutionPoId: string | null = null;
      let resolutionFgBatchId: string | null = null;

      if (mode === "REPRODUCE") {
        if (!productId) {
          // Unreachable via validateSpawnLines — kept as a hard stop so no
          // future caller can walk a product-less line into the FK again.
          return c.json(
            {
              success: false,
              error: `Line ${ln.lineNo}: pick the item from the Product list — ${SERVICE_MODE_SPECS.REPRODUCE.productRule} Nothing was created.`,
            },
            400,
          );
        }
        // ---- spawn a production_orders row for this line ----
        const poId = `pord-svc-${crypto.randomUUID().slice(0, 8)}`;
        const poNo = `${serviceOrderNo}-${String(idx + 1).padStart(2, "0")}`;
        sideEffectStmts.push(
          c.var.DB
            .prepare(
              `INSERT INTO production_orders (id, poNo, salesOrderId, salesOrderNo,
                 consignmentOrderId, companyCOId, serviceOrderId, costCategory,
                 lineNo, customerName, customerState, productId, productCode,
                 productName, quantity, status, currentDepartment, progress,
                 startDate, stockedIn, created_at, updated_at)
               VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'REPAIR',
                 ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'FAB_CUT', 0, ?, 0, ?, ?)`,
            )
            .bind(
              poId,
              poNo,
              id,
              idx + 1,
              source.customerName,
              source.customerState ?? "",
              productId,
              productCode ?? "",
              productName ?? "",
              qty,
              todayYmdMY(),
              nowIso,
              nowIso,
            ),
        );
        resolutionPoId = poId;
      } else if (mode === "STOCK_SWAP") {
        if (!productId) {
          return c.json(
            {
              success: false,
              error: `Line ${ln.lineNo}: pick the item from the Product list — ${SERVICE_MODE_SPECS.STOCK_SWAP.productRule} Nothing was created.`,
            },
            400,
          );
        }
        // ---- pick the FG batch to draw from + decrement it ----
        // The batch is derived from the PRODUCT (FIFO) rather than demanded
        // from the client: every FG picker in the app is populated from
        // /api/inventory, which returns `products`, not `fg_batches`, so the
        // id the client sends has never been a batch id.
        const swap = await resolveSwapBatch(
          c.var.DB,
          productId,
          qty,
          ln.resolutionFgBatchId,
        );
        if (!swap.ok) {
          return c.json(
            { success: false, error: swapProblem(ln, qty, swap) },
            swap.reason === "wrong-product" ? 400 : 409,
          );
        }
        sideEffectStmts.push(
          c.var.DB
            .prepare(
              "UPDATE fg_batches SET remainingQty = remainingQty - ? WHERE id = ?",
            )
            .bind(qty, swap.batchId),
        );
        resolutionFgBatchId = swap.batchId;
      }
      // REPAIR has no per-line side effects — and no product requirement: the
      // unit may be something that was never in our catalogue.

      lineRows.push({
        id: lineId,
        serviceOrderId: id,
        sourceLineId: (raw.sourceLineId as string) ?? null,
        productId,
        productCode,
        productName,
        qty,
        issueSummary: (raw.issueSummary as string) ?? null,
        resolutionProductionOrderId: resolutionPoId,
        resolutionFgBatchId,
      });
    }

    // ---- assemble all writes ----
    const stmts: D1PreparedStatement[] = [];

    stmts.push(
      c.var.DB.prepare(
        `INSERT INTO service_orders (id, serviceOrderNo, caseId, sourceType, sourceId,
           sourceNo, customerId, customerName, hubId, mode, status,
           createdBy, createdByName, created_at, closedAt, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).bind(
        id,
        serviceOrderNo,
        caseId,
        sourceType,
        sourceId,
        source.companyOrderId,
        source.customerId,
        source.customerName,
        // Hub inherited from the source SO/CO — the missing link that made
        // service DOs print blank addresses (DO-2606-030). NULL for EXTERNAL.
        source.hubId,
        mode,
        initialStatus,
        (body.createdBy as string) ?? null,
        (body.createdByName as string) ?? null,
        nowIso,
        (body.notes as string) ?? null,
      ),
    );

    // The case status moves to IN_PROGRESS the moment a child order spawns
    // (only if it was OPEN — don't downgrade a CLOSED/CANCELLED case).
    stmts.push(
      c.var.DB
        .prepare(
          "UPDATE service_cases SET status = 'IN_PROGRESS' WHERE id = ? AND status = 'OPEN'",
        )
        .bind(caseId),
    );

    for (const l of lineRows) {
      stmts.push(
        c.var.DB.prepare(
          `INSERT INTO service_order_lines (id, serviceOrderId, sourceLineId,
             productId, productCode, productName, qty, issueSummary,
             resolutionProductionOrderId, resolutionFgBatchId)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          l.id,
          l.serviceOrderId,
          l.sourceLineId,
          l.productId,
          l.productCode,
          l.productName,
          l.qty,
          l.issueSummary,
          l.resolutionProductionOrderId,
          l.resolutionFgBatchId,
        ),
      );
    }

    // Side-effects (PO inserts / FG decrements) AFTER the SVC + lines so
    // any FK they need (service_orders.id) is already inserted in the same
    // batch.
    stmts.push(...sideEffectStmts);

    await c.var.DB.batch(stmts);

    const [created, lines, returns] = await Promise.all([
      c.var.DB.prepare("SELECT * FROM service_orders WHERE id = ?")
        .bind(id)
        .first<ServiceOrderRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_lines WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderLineRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_returns WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderReturnRow>(),
    ]);
    if (!created) {
      return c.json(
        { success: false, error: "Failed to reload after insert" },
        500,
      );
    }
    return c.json(
      {
        success: true,
        data: rowToApi(created, lines.results ?? [], returns.results ?? []),
      },
      201,
    );
  } catch (err) {
    console.error("[POST /api/service-orders] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't spawn the service order. Check the affected items and try again — nothing was created.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/service-orders/:id — edit order-level metadata (notes only now).
//
// Issue / photos / RCA / prevention all moved to the parent service_case in
// migration 0074 — edit those via PUT /api/service-cases/:caseId. The order
// is purely the resolution-action row; only `notes` is order-specific.
// Status changes go through PUT /:id/status; mode changes through /:id/mode.
// ---------------------------------------------------------------------------
app.put("/:id", async (c) => {
  const denied = await requirePermission(c, "service-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM service_orders WHERE id = ?",
    )
      .bind(id)
      .first<ServiceOrderRow>();
    if (!existing) {
      return c.json({ success: false, error: "Service order not found" }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;

    await c.var.DB
      .prepare("UPDATE service_orders SET notes = ? WHERE id = ?")
      .bind(
        body.notes !== undefined
          ? ((body.notes as string) ?? null)
          : existing.notes,
        id,
      )
      .run();

    const [updated, lines, returns] = await Promise.all([
      c.var.DB.prepare("SELECT * FROM service_orders WHERE id = ?")
        .bind(id)
        .first<ServiceOrderRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_lines WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderLineRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_returns WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderReturnRow>(),
    ]);
    if (!updated) {
      return c.json(
        { success: false, error: "Failed to reload after update" },
        500,
      );
    }
    return c.json({
      success: true,
      data: rowToApi(updated, lines.results ?? [], returns.results ?? []),
    });
  } catch (err) {
    console.error("[PUT /api/service-orders/:id] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't save the service order. Nothing was changed.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/service-orders/:id/status — advance status with adjacency check.
// Body: { status: Status, notes?: string }
//
// Cancel-side-effects (when next === 'CANCELLED'):
//   • Mode A (REPRODUCE) — every line.resolutionProductionOrderId gets its
//     production_orders row flipped to status='CANCELLED' so the factory
//     stops working on the abandoned replacement. Without this, cancelling
//     a Service Order leaves orphan POs that PIC1/PIC2 still see in their
//     queue.
//   • Mode B (STOCK_SWAP) — every line.resolutionFgBatchId gets its
//     fg_batches.remainingQty restored by line.qty. Without this, the
//     reserved unit stays "out of stock" forever even though we never
//     actually shipped it.
//   • Mode C (REPAIR) — no cascade; the defective unit either is or isn't
//     physically at the factory, and that's tracked via service_order_returns
//     independently. The user just decides what to do with each return.
// ---------------------------------------------------------------------------
app.put("/:id/status", async (c) => {
  const denied = await requirePermission(c, "service-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    // This path WRITES pre_cancel_status, and migrations are inert on deploy —
    // without this the first status change on a fresh isolate 500s on a
    // missing column.
    await ensureServiceOrderMigrations(c.var.DB);
    const body = (await c.req.json()) as { status?: string; notes?: string };
    const next = body.status as Status;
    if (!next || !VALID_STATUSES.includes(next)) {
      return c.json(
        { success: false, error: "status must be a valid SVC status" },
        400,
      );
    }
    const existing = await freshReads(c.var.DB).prepare(
      "SELECT * FROM service_orders WHERE id = ?",
    )
      .bind(id)
      .first<ServiceOrderRow>();
    if (!existing) {
      return c.json({ success: false, error: "Service order not found" }, 404);
    }
    const allowed = STATUS_TRANSITIONS[existing.status] ?? [];
    if (!allowed.includes(next)) {
      return c.json(
        {
          success: false,
          error: `Cannot transition from ${existing.status} to ${next}. Allowed next states: ${allowed.join(", ") || "(none)"}`,
        },
        409,
      );
    }

    const stmts: D1PreparedStatement[] = [];
    // Another tap may have moved the order since it was read. The CAST of text
    // fails the whole batch, so the stock below never moves twice.
    stmts.push(
      c.var.DB.prepare(
        `SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE CAST('${SVC_STATUS_MOVED} ' || COUNT(*) AS INTEGER) END AS ok
           FROM (SELECT id FROM service_orders WHERE id = ? AND status = ? FOR UPDATE) s`,
      ).bind(id, existing.status),
    );
    const closedAt = next === "CLOSED" ? new Date().toISOString() : null;
    stmts.push(
      c.var.DB.prepare(
        `UPDATE service_orders SET status = ?, closedAt = COALESCE(?, closedAt),
           notes = COALESCE(?, notes), pre_cancel_status = ? WHERE id = ?`,
      ).bind(
        next,
        closedAt,
        (body.notes as string) ?? null,
        // Remember the stage the cancel interrupted, so the undo is exact
        // rather than a guess; cleared on any transition out of CANCELLED.
        next === "CANCELLED" && existing.status !== "CANCELLED"
          ? existing.status
          : next === "CANCELLED"
            ? (existing as { preCancelStatus?: string | null }).preCancelStatus ?? null
            : null,
        id,
      ),
    );

    // What the order's production orders and reserved stock do with it. Only into
    // and out of CANCELLED; CLOSED is terminal already.
    const cascadeSummary = { posCancelled: 0, fgRestored: 0, posRestored: 0, fgReconsumed: 0 };
    const undo = existing.status === "CANCELLED";
    const cascades = undo || next === "CANCELLED";
    if (cascades && existing.mode === "REPRODUCE") {
      await ensurePendingMigrations(c.var.DB);
      const now = new Date().toISOString();
      if (undo) {
        // Put back what the cancel took down. A production order's own Cancel saves
        // a pre_cancel_status and the service order's never does, so one that has it
        // stays cancelled. A cancel from before the line kept the status: PENDING.
        stmts.push(
          c.var.DB.prepare(
            `UPDATE production_orders p
                SET status = COALESCE(l.po_status_at_cancel, 'PENDING'), updated_at = ?
               FROM service_order_lines l
              WHERE l.serviceOrderId = ? AND l.resolutionProductionOrderId = p.id
                AND p.status = 'CANCELLED' AND p.pre_cancel_status IS NULL
                AND COALESCE(l.po_status_at_cancel, '') NOT IN ('COMPLETED','CANCELLED')`,
          ).bind(now, id),
        );
      } else {
        stmts.push(
          // Held first, so the status saved is the one the cancel replaces.
          c.var.DB.prepare(
            `SELECT id FROM production_orders
              WHERE id IN (SELECT resolutionProductionOrderId FROM service_order_lines WHERE serviceOrderId = ?)
              ORDER BY id FOR UPDATE`,
          ).bind(id),
          c.var.DB.prepare(
            `UPDATE service_order_lines
                SET po_status_at_cancel = (SELECT p.status FROM production_orders p WHERE p.id = service_order_lines.resolutionProductionOrderId)
              WHERE serviceOrderId = ?`,
          ).bind(id),
          c.var.DB.prepare(
            `UPDATE production_orders
                SET status = 'CANCELLED', pre_cancel_status = NULL, updated_at = ?
              WHERE id IN (SELECT resolutionProductionOrderId FROM service_order_lines WHERE serviceOrderId = ?)
                AND status NOT IN ('COMPLETED','CANCELLED')`,
          ).bind(now, id),
        );
      }
    }
    // STOCK_SWAP: the cancel hands the reserved stock back, the undo takes it again.
    const swapped = new Map<string, { name: string; qty: number }>();
    if (cascades && existing.mode === "STOCK_SWAP") {
      const lines = await freshReads(c.var.DB)
        .prepare("SELECT * FROM service_order_lines WHERE serviceOrderId = ?")
        .bind(id)
        .all<ServiceOrderLineRow>();
      for (const ln of lines.results ?? []) {
        if (!ln.resolutionFgBatchId) continue;
        const batch = swapped.get(ln.resolutionFgBatchId);
        swapped.set(ln.resolutionFgBatchId, {
          name: ln.productCode ?? ln.productName ?? "Item",
          qty: (batch?.qty ?? 0) + Number(ln.qty),
        });
        cascadeSummary[undo ? "fgReconsumed" : "fgRestored"]++;
      }
      for (const [batchId, { qty }] of swapped) {
        if (undo) {
          stmts.push(
            c.var.DB.prepare(
              `SELECT CASE WHEN COUNT(*) = 1 THEN 1 ELSE CAST('${SVC_STOCK_GONE} ' || COUNT(*) AS INTEGER) END AS ok
                 FROM (SELECT id FROM fg_batches WHERE id = ? AND remainingQty >= ? FOR UPDATE) b`,
            ).bind(batchId, qty),
          );
        }
        stmts.push(
          c.var.DB
            .prepare("UPDATE fg_batches SET remainingQty = remainingQty + ? WHERE id = ?")
            .bind(undo ? -qty : qty, batchId),
        );
      }
    }

    try {
      const done = await c.var.DB.batch(stmts);
      if (cascades && existing.mode === "REPRODUCE") {
        // The production orders are the last thing written.
        cascadeSummary[undo ? "posRestored" : "posCancelled"] = done.at(-1)?.meta.changes ?? 0;
      }
    } catch (err) {
      const said = String(err instanceof Error ? err.message : err);
      if (said.includes(SVC_STATUS_MOVED)) {
        return c.json(
          { success: false, error: "Someone else just changed this service order. Refresh and try again." },
          409,
        );
      }
      if (!said.includes(SVC_STOCK_GONE)) throw err;
      const left = await freshReads(c.var.DB)
        .prepare(`SELECT id, remainingQty FROM fg_batches WHERE id IN (${marks([...swapped.keys()])})`)
        .bind(...swapped.keys())
        .all<{ id: string; remainingQty: number }>();
      const leftOf = new Map((left.results ?? []).map((b) => [b.id, Number(b.remainingQty)]));
      const short = [...swapped]
        .filter(([batchId, { qty }]) => (leftOf.get(batchId) ?? 0) < qty)
        .map(([batchId, { name, qty }]) => `${name} needs ${qty}, ${leftOf.get(batchId) ?? 0} left`);
      return c.json(
        {
          success: false,
          error: `Can't undo the cancel: the stock it gave back has been used since (${short.join("; ")}).`,
        },
        409,
      );
    }

    // The cascade above can flip resolution production_orders to CANCELLED —
    // the dept sheets must stop showing them as live work. See
    // tests/production-write-invalidation-class.test.mjs.
    try {
      await invalidateProductionListCaches(c, getOrgId(c));
    } catch (err) {
      console.warn(
        "[service-order-cascade] cache invalidation failed:",
        err instanceof Error ? err.message : String(err),
      );
    }

    const updated = await c.var.DB
      .prepare("SELECT * FROM service_orders WHERE id = ?")
      .bind(id)
      .first<ServiceOrderRow>();
    return c.json({
      success: true,
      data: { id, status: updated?.status },
      cascade:
        next === "CANCELLED" || existing.status === "CANCELLED"
          ? cascadeSummary
          : undefined,
    });
  } catch (err) {
    console.error("[PUT /api/service-orders/:id/status] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't move the service order to that status. Nothing was changed.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/service-orders/:id/mode — set the resolution mode AFTER creation.
//
// Why this endpoint exists: per design 2026-04-28 the user wants to OPEN a
// case immediately when the customer reports the defect, then DECIDE the
// resolution mode later (REPRODUCE / STOCK_SWAP / REPAIR). This endpoint
// is the deferred-decision entry point. It applies the same side-effects
// the POST handler used to do at create time:
//   • REPRODUCE  → spawns one production_orders row per existing line
//                  (cost_category='REPAIR', service_order_id=this), and
//                  flips status to 'IN_PRODUCTION'.
//   • STOCK_SWAP → decrements fg_batches.remainingQty per line by line.qty;
//                  REQUIRES the request body to supply lineFgBatches: a map
//                  of serviceOrderLineId → fgBatchId. Status flips to
//                  'RESERVED'.
//   • REPAIR     → no per-line side effects; status stays OPEN until a
//                  return is logged (then auto-flips to IN_REPAIR via
//                  POST /:id/returns).
//
// Mode is single-shot: only allowed when current mode IS NULL and status
// IS 'OPEN'. After it's set, use PUT /:id/status with CANCELLED to undo.
//
// Body: {
//   mode: 'REPRODUCE' | 'STOCK_SWAP' | 'REPAIR',
//   lineFgBatches?: { [serviceOrderLineId: string]: string }, // STOCK_SWAP only
// }
// ---------------------------------------------------------------------------
app.put("/:id/mode", async (c) => {
  const denied = await requirePermission(c, "service-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const next = body.mode as Mode;
    if (!VALID_MODES.includes(next)) {
      return c.json(
        { success: false, error: "mode must be REPRODUCE, STOCK_SWAP, or REPAIR" },
        400,
      );
    }

    const existing = await c.var.DB
      .prepare("SELECT * FROM service_orders WHERE id = ?")
      .bind(id)
      .first<ServiceOrderRow>();
    if (!existing) {
      return c.json({ success: false, error: "Service order not found" }, 404);
    }
    if (existing.mode != null) {
      return c.json(
        {
          success: false,
          error: `Mode is already set to ${existing.mode}. Cancel and re-open if you need to change it.`,
        },
        409,
      );
    }
    if (existing.status !== "OPEN") {
      return c.json(
        {
          success: false,
          error: `Can only set mode while status is OPEN (current: ${existing.status}).`,
        },
        409,
      );
    }

    // 1-to-1 exchange (STOCK_SWAP / REPRODUCE) needs an approved case first.
    const exchangeBlock = await gateExchange(c, existing.caseId, next);
    if (exchangeBlock) {
      return c.json({ success: false, error: exchangeBlock.error }, exchangeBlock.status);
    }

    // For SO/CO sources we reload the original order to get customer details
    // when spawning POs. EXTERNAL sources hold the customer name directly on
    // the service_orders row, so no source lookup is needed.
    const isExternal = existing.sourceType === "EXTERNAL";
    let sourceCustomerName = existing.customerName;
    let sourceCustomerState: string | null = null;
    if (!isExternal) {
      const source = await loadSourceOrder(
        c.var.DB,
        existing.sourceType as "SO" | "CO",
        existing.sourceId ?? "",
      );
      if (!source) {
        return c.json({ success: false, error: "Source order vanished" }, 404);
      }
      sourceCustomerName = source.customerName;
      sourceCustomerState = source.customerState ?? null;
    }

    const linesRes = await c.var.DB
      .prepare("SELECT * FROM service_order_lines WHERE serviceOrderId = ?")
      .bind(id)
      .all<ServiceOrderLineRow>();
    const existingLines = linesRes.results ?? [];

    // Same rule as POST — a mode picked LATER still has to be able to write
    // what that mode writes. Before 2026-08-10 this branch bound
    // `ln.productId ?? ""` into the same product_id FK as the spawn path, so
    // "decide later → Reproduce" failed identically. Fixing only the spawn
    // path would have left the second door open.
    const modeCatalogue =
      modeSpec(next)?.requiresCatalogueProduct === true
        ? await loadCatalogue(c.var.DB)
        : [];
    const modeValidation = validateSpawnLines(
      next,
      existingLines.map((ln) => ({
        productId: ln.productId,
        productCode: ln.productCode,
        productName: ln.productName,
        qty: ln.qty,
      })),
      modeCatalogue,
    );
    if (modeValidation.problems.length > 0) {
      return c.json(
        {
          success: false,
          error: `${modeValidation.problems.map((p) => p.message).join(" ")} The mode was not changed — fix the affected items on this order first.`,
        },
        400,
      );
    }

    const stmts: D1PreparedStatement[] = [];
    const nowIso = new Date().toISOString();
    let nextStatus: Status = "OPEN";

    if (next === "REPRODUCE") {
      nextStatus = "IN_PRODUCTION";
      for (let idx = 0; idx < existingLines.length; idx++) {
        const ln = existingLines[idx];
        const resolved = modeValidation.lines[idx];
        const poId = `pord-svc-${crypto.randomUUID().slice(0, 8)}`;
        const poNo = `${existing.serviceOrderNo}-${String(idx + 1).padStart(2, "0")}`;
        stmts.push(
          c.var.DB
            .prepare(
              `INSERT INTO production_orders (id, poNo, salesOrderId, salesOrderNo,
                 consignmentOrderId, companyCOId, serviceOrderId, costCategory,
                 lineNo, customerName, customerState, productId, productCode,
                 productName, quantity, status, currentDepartment, progress,
                 startDate, stockedIn, created_at, updated_at)
               VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'REPAIR',
                 ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'FAB_CUT', 0, ?, 0, ?, ?)`,
            )
            .bind(
              poId,
              poNo,
              id,
              idx + 1,
              sourceCustomerName,
              sourceCustomerState ?? "",
              resolved.productId,
              resolved.productCode ?? "",
              resolved.productName ?? "",
              ln.qty,
              todayYmdMY(),
              nowIso,
              nowIso,
            ),
        );
        stmts.push(
          c.var.DB
            .prepare(
              "UPDATE service_order_lines SET resolutionProductionOrderId = ?, productId = ?, productCode = ?, productName = ? WHERE id = ?",
            )
            .bind(
              poId,
              resolved.productId,
              resolved.productCode,
              resolved.productName,
              ln.id,
            ),
        );
      }
    } else if (next === "STOCK_SWAP") {
      nextStatus = "RESERVED";
      const lineFgBatches = (body.lineFgBatches as Record<string, string>) ?? {};
      for (let idx = 0; idx < existingLines.length; idx++) {
        const ln = existingLines[idx];
        const resolved = modeValidation.lines[idx];
        if (!resolved.productId) {
          return c.json(
            {
              success: false,
              error: `Line ${resolved.lineNo}: pick the item from the Product list — ${SERVICE_MODE_SPECS.STOCK_SWAP.productRule} The mode was not changed.`,
            },
            400,
          );
        }
        const swap = await resolveSwapBatch(
          c.var.DB,
          resolved.productId,
          ln.qty,
          lineFgBatches[ln.id] ?? null,
        );
        if (!swap.ok) {
          return c.json(
            { success: false, error: swapProblem(resolved, ln.qty, swap) },
            swap.reason === "wrong-product" ? 400 : 409,
          );
        }
        const fgBatchId = swap.batchId;
        stmts.push(
          c.var.DB
            .prepare(
              "UPDATE fg_batches SET remainingQty = remainingQty - ? WHERE id = ?",
            )
            .bind(ln.qty, fgBatchId),
        );
        stmts.push(
          c.var.DB
            .prepare(
              "UPDATE service_order_lines SET resolutionFgBatchId = ?, productId = ?, productCode = ?, productName = ? WHERE id = ?",
            )
            .bind(
              fgBatchId,
              resolved.productId,
              resolved.productCode,
              resolved.productName,
              ln.id,
            ),
        );
      }
    }
    // REPAIR: nextStatus stays OPEN; the next status hop happens on POST /:id/returns.

    stmts.push(
      c.var.DB
        .prepare("UPDATE service_orders SET mode = ?, status = ? WHERE id = ?")
        .bind(next, nextStatus, id),
    );

    await c.var.DB.batch(stmts);

    const [updated, lines, returns] = await Promise.all([
      c.var.DB.prepare("SELECT * FROM service_orders WHERE id = ?")
        .bind(id)
        .first<ServiceOrderRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_lines WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderLineRow>(),
      c.var.DB.prepare(
        "SELECT * FROM service_order_returns WHERE serviceOrderId = ?",
      )
        .bind(id)
        .all<ServiceOrderReturnRow>(),
    ]);
    if (!updated) {
      return c.json({ success: false, error: "Reload failed" }, 500);
    }
    return c.json({
      success: true,
      data: rowToApi(updated, lines.results ?? [], returns.results ?? []),
    });
  } catch (err) {
    console.error("[PUT /api/service-orders/:id/mode] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't set the resolution mode. Nothing was changed.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// POST /api/service-orders/:id/returns — record defective unit returned to
// factory. Defaults condition to PENDING_DECISION; the user updates it
// later via PUT /:id/returns/:rid as the unit is inspected.
//
// Body: {
//   serviceOrderLineId?: string,
//   productId?: string, productCode?: string,
//   receivedAt?: string (ISO; defaults to now),
//   receivedBy?: string, receivedByName?: string,
//   condition?: 'PENDING_DECISION'|'REPAIRABLE'|'SCRAPPED',
//   notes?: string,
// }
// ---------------------------------------------------------------------------
app.post("/:id/returns", async (c) => {
  const denied = await requirePermission(c, "service-orders", "create");
  if (denied) return denied;
  const id = c.req.param("id");
  try {
    const so = await c.var.DB.prepare(
      "SELECT id, mode, status FROM service_orders WHERE id = ?",
    )
      .bind(id)
      .first<{ id: string; mode: Mode; status: Status }>();
    if (!so) {
      return c.json({ success: false, error: "Service order not found" }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const condition =
      (body.condition as ServiceOrderReturnRow["condition"]) ?? "PENDING_DECISION";
    if (!["PENDING_DECISION", "REPAIRABLE", "SCRAPPED"].includes(condition)) {
      return c.json({ success: false, error: "Invalid condition" }, 400);
    }
    const returnId = genReturnId();
    const nowIso = new Date().toISOString();

    await c.var.DB
      .prepare(
        `INSERT INTO service_order_returns (id, serviceOrderId, serviceOrderLineId,
           productId, productCode, receivedAt, receivedBy, receivedByName,
           condition, repairNotes, repairedAt, repairedBy, repairedByName,
           scrappedViaAdjustmentId, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      )
      .bind(
        returnId,
        id,
        (body.serviceOrderLineId as string) ?? null,
        (body.productId as string) ?? null,
        (body.productCode as string) ?? null,
        (body.receivedAt as string) ?? nowIso,
        (body.receivedBy as string) ?? null,
        (body.receivedByName as string) ?? null,
        condition,
        (body.notes as string) ?? null,
        nowIso,
      )
      .run();

    // For REPAIR mode: first return moves the SVC out of OPEN into IN_REPAIR
    // automatically — the user shouldn't have to remember to flip the status.
    if (so.mode === "REPAIR" && so.status === "OPEN") {
      await c.var.DB
        .prepare("UPDATE service_orders SET status = 'IN_REPAIR' WHERE id = ?")
        .bind(id)
        .run();
    }

    const created = await c.var.DB
      .prepare("SELECT * FROM service_order_returns WHERE id = ?")
      .bind(returnId)
      .first<ServiceOrderReturnRow>();
    return c.json({ success: true, data: created }, 201);
  } catch (err) {
    console.error("[POST /api/service-orders/:id/returns] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't record the returned unit. Nothing was created.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/service-orders/:id/returns/:rid — update return status.
//
// Three valid transitions of `condition`:
//   PENDING_DECISION → REPAIRABLE  (queue for repair)
//   REPAIRABLE       → REPAIRABLE  (repaired_at + repaired_by set; the row
//                                   stays REPAIRABLE — the qty has been
//                                   restored to FG via the existing scan
//                                   flow at the user's discretion)
//   PENDING_DECISION → SCRAPPED    (must include scrappedViaAdjustmentId)
//
// Body: {
//   condition?: 'REPAIRABLE'|'SCRAPPED',
//   repairNotes?: string,
//   repairedAt?: string, repairedBy?: string, repairedByName?: string,
//   scrappedViaAdjustmentId?: string,
//   notes?: string,
// }
// ---------------------------------------------------------------------------
app.put("/:id/returns/:rid", async (c) => {
  const denied = await requirePermission(c, "service-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const rid = c.req.param("rid");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM service_order_returns WHERE id = ? AND serviceOrderId = ?",
    )
      .bind(rid, id)
      .first<ServiceOrderReturnRow>();
    if (!existing) {
      return c.json({ success: false, error: "Return not found" }, 404);
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const nextCondition =
      (body.condition as ServiceOrderReturnRow["condition"]) ?? existing.condition;
    if (!["PENDING_DECISION", "REPAIRABLE", "SCRAPPED"].includes(nextCondition)) {
      return c.json({ success: false, error: "Invalid condition" }, 400);
    }
    if (
      nextCondition === "SCRAPPED" &&
      !((body.scrappedViaAdjustmentId as string) ?? existing.scrappedViaAdjustmentId)
    ) {
      return c.json(
        {
          success: false,
          error: "SCRAPPED requires scrappedViaAdjustmentId (the linked stock_adjustments row)",
        },
        400,
      );
    }

    await c.var.DB
      .prepare(
        `UPDATE service_order_returns SET
           condition = ?,
           repairNotes = ?,
           repairedAt = ?,
           repairedBy = ?,
           repairedByName = ?,
           scrappedViaAdjustmentId = ?,
           notes = ?
         WHERE id = ?`,
      )
      .bind(
        nextCondition,
        body.repairNotes !== undefined
          ? ((body.repairNotes as string) ?? null)
          : existing.repairNotes,
        body.repairedAt !== undefined
          ? ((body.repairedAt as string) ?? null)
          : existing.repairedAt,
        body.repairedBy !== undefined
          ? ((body.repairedBy as string) ?? null)
          : existing.repairedBy,
        body.repairedByName !== undefined
          ? ((body.repairedByName as string) ?? null)
          : existing.repairedByName,
        body.scrappedViaAdjustmentId !== undefined
          ? ((body.scrappedViaAdjustmentId as string) ?? null)
          : existing.scrappedViaAdjustmentId,
        body.notes !== undefined
          ? ((body.notes as string) ?? null)
          : existing.notes,
        rid,
      )
      .run();

    const updated = await c.var.DB
      .prepare("SELECT * FROM service_order_returns WHERE id = ?")
      .bind(rid)
      .first<ServiceOrderReturnRow>();
    return c.json({ success: true, data: updated });
  } catch (err) {
    console.error("[PUT /api/service-orders/:id/returns/:rid] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't update the returned unit. Nothing was changed.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// POST /api/service-orders/:id/returns/:rid/scrap — one-click scrap.
//
// Replaces the previous two-step UX (open the Inventory Adjustments page,
// pick a write-off, copy adj-XXXX back here). One POST writes both the
// stock_adjustments row AND links it back onto the return.
//
// Body: {
//   fgBatchId: string,           // which FG batch the unit is written off against
//   unitCostSen?: number,        // optional override; defaults to fg_batches.unitCostSen
//   notes?: string,              // free text (appears on both adjustment + return)
//   adjustedBy?: string, adjustedByName?: string,
// }
//
// Atomic writes:
//   1. INSERT stock_adjustments    — type=FG, qty_delta=-1, reason='DAMAGED'
//   2. INSERT stock_movements      — STOCK_OUT audit ledger entry
//   3. INSERT cost_ledger          — financial impact
//   4. UPDATE fg_batches            — decrement remainingQty
//   5. UPDATE service_order_returns — condition='SCRAPPED', scrappedViaAdjustmentId=newAdjId
//
// Mirrors the existing /api/stock-adjustments POST 4-row pattern (see
// src/api/routes/stock-adjustments.ts) so the data ends up identical to
// what the operator would have produced manually — no special-case rows.
// ---------------------------------------------------------------------------
app.post("/:id/returns/:rid/scrap", async (c) => {
  const denied = await requirePermission(c, "service-orders", "create");
  if (denied) return denied;
  const id = c.req.param("id");
  const rid = c.req.param("rid");
  try {
    const body = (await c.req.json()) as Record<string, unknown>;
    const fgBatchId = (body.fgBatchId as string) ?? "";
    if (!fgBatchId) {
      return c.json({ success: false, error: "fgBatchId is required" }, 400);
    }

    const ret = await c.var.DB
      .prepare(
        "SELECT * FROM service_order_returns WHERE id = ? AND serviceOrderId = ?",
      )
      .bind(rid, id)
      .first<ServiceOrderReturnRow>();
    if (!ret) {
      return c.json({ success: false, error: "Return not found" }, 404);
    }
    if (ret.condition === "SCRAPPED") {
      return c.json(
        { success: false, error: "Return is already SCRAPPED" },
        409,
      );
    }

    const batch = await c.var.DB
      .prepare(
        "SELECT id, productId, remainingQty, unitCostSen FROM fg_batches WHERE id = ?",
      )
      .bind(fgBatchId)
      .first<{ id: string; productId: string; remainingQty: number; unitCostSen: number }>();
    if (!batch) {
      return c.json({ success: false, error: "FG batch not found" }, 404);
    }
    if (batch.remainingQty < 1) {
      return c.json(
        {
          success: false,
          error: `FG batch has 0 on hand — pick a different batch to write off against.`,
        },
        409,
      );
    }

    const prod = await c.var.DB
      .prepare("SELECT code, name FROM products WHERE id = ?")
      .bind(batch.productId)
      .first<{ code: string; name: string }>();
    const itemCode = prod?.code ?? batch.productId;
    const itemName = prod?.name ?? null;
    const unitCostSen = Number(body.unitCostSen) || batch.unitCostSen || 0;
    const notes = (body.notes as string) ?? `Scrapped via Service Order ${id}`;
    const adjustedBy = (body.adjustedBy as string) ?? null;
    const adjustedByName = (body.adjustedByName as string) ?? null;

    const adjId = `adj-${crypto.randomUUID().slice(0, 8)}`;
    const totalCostSen = Math.round(unitCostSen);
    const nowIso = new Date().toISOString();
    const today = todayYmdMY();

    const stmts: D1PreparedStatement[] = [
      // 1. stock_adjustments — the canonical record
      c.var.DB
        .prepare(
          `INSERT INTO stock_adjustments (id, type, itemId, itemCode, itemName,
             qtyDelta, unitCostSen, totalCostSen, direction, reason, notes,
             adjustedBy, adjustedByName, adjustedAt, created_at)
           VALUES (?, 'FG', ?, ?, ?, -1, ?, ?, 'OUT', 'DAMAGED', ?, ?, ?, ?, ?)`,
        )
        .bind(
          adjId,
          fgBatchId,
          itemCode,
          itemName,
          unitCostSen,
          totalCostSen,
          notes,
          adjustedBy,
          adjustedByName,
          nowIso,
          nowIso,
        ),
      // 2. stock_movements — audit
      c.var.DB
        .prepare(
          `INSERT INTO stock_movements (id, type, productCode, productName,
             quantity, reason, performedBy, created_at)
           VALUES (?, 'STOCK_OUT', ?, ?, 1, ?, ?, ?)`,
        )
        .bind(
          `mv-${adjId}`,
          itemCode,
          itemName,
          `Scrap from Service Order ${id} (return ${rid})${notes ? " — " + notes : ""}`,
          adjustedByName,
          nowIso,
        ),
      // 3. cost_ledger — financial impact
      c.var.DB
        .prepare(
          `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
             qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
           VALUES (?, ?, 'ADJUSTMENT', 'FG', ?, NULL, 1, 'OUT', ?, ?, 'STOCK_ADJUSTMENT', ?, ?)`,
        )
        .bind(
          `cl-${adjId}`,
          today,
          fgBatchId,
          unitCostSen,
          totalCostSen,
          adjId,
          `DAMAGED via Service Order ${id} return ${rid}`,
        ),
      // 4. UPDATE fg_batches
      c.var.DB
        .prepare("UPDATE fg_batches SET remainingQty = remainingQty - 1 WHERE id = ?")
        .bind(fgBatchId),
      // 5. UPDATE the return — SCRAPPED + link
      c.var.DB
        .prepare(
          `UPDATE service_order_returns
             SET condition = 'SCRAPPED',
                 scrappedViaAdjustmentId = ?,
                 notes = COALESCE(?, notes)
             WHERE id = ?`,
        )
        .bind(adjId, notes, rid),
    ];

    await c.var.DB.batch(stmts);

    const updated = await c.var.DB
      .prepare("SELECT * FROM service_order_returns WHERE id = ?")
      .bind(rid)
      .first<ServiceOrderReturnRow>();
    return c.json({
      success: true,
      data: updated,
      adjustmentId: adjId,
    });
  } catch (err) {
    console.error("[POST /api/service-orders/:id/returns/:rid/scrap] failed:", err);
    // Never echo a driver/Postgres string to the operator — that is how a
    // shop-floor user was shown a raw FK constraint name (2026-08-10).
    const message = operatorSafeError(
      err,
      "Couldn't scrap the returned unit. Nothing was changed.",
    );
    return c.json({ success: false, error: message }, 400);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/service-orders/:id — cancel the order. Allowed only if it's
// still in OPEN. Once a PO has been spawned (REPRODUCE) or an FG batch
// reserved (STOCK_SWAP), the side-effects need their own undo path which
// is out of scope for v1 — the user goes through PUT /:id/status with
// CANCELLED for those, which now cascades cleanly (cancels child POs +
// restores reserved FG qty). See PUT /:id/status above.
// ---------------------------------------------------------------------------
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "service-orders", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const existing = await c.var.DB.prepare(
    "SELECT status FROM service_orders WHERE id = ?",
  )
    .bind(id)
    .first<{ status: string }>();
  if (!existing) {
    return c.json({ success: false, error: "Service order not found" }, 404);
  }
  if (existing.status !== "OPEN") {
    return c.json(
      {
        success: false,
        error: `Only OPEN service orders can be deleted. Current status: ${existing.status}. Use PUT /:id/status with CANCELLED to cancel a started order.`,
      },
      400,
    );
  }
  await c.var.DB.prepare("DELETE FROM service_orders WHERE id = ?")
    .bind(id)
    .run();
  return c.json({ success: true });
});

export default app;
