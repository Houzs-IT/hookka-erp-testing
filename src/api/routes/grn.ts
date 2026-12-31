// ---------------------------------------------------------------------------
// D1-backed GRN (Goods Received Note) route.
//
// Mirrors src/api/routes/grn.ts shape. Keeps the same PUT-driven state
// transitions and side-effect behaviour: when a GRN moves DRAFT →
// CONFIRMED/POSTED we write:
//   • one rm_batches row per accepted line (source='GRN', sourceRefId=grn.id)
//   • one cost_ledger RM_RECEIPT entry per batch
//   • bump raw_materials.balanceQty for the resolved RM
//
// Idempotency: re-triggering the same transition is a no-op because we
// short-circuit when rm_batches already has rows for this GRN.
//
// Schema-note: grns has no created_at/updated_at columns; posted_at is when
// the goods were received (null on receipts posted before it existed). Items are stored
// in grn_items with a synthetic INTEGER id; the API returns items as a
// nested array without that id (to match the in-memory GRNItem shape).
//
// Arrival pipeline (separate from status): arrival_state tracks
// NOT_ARRIVED → IN_TRANSIT → AT_CUSTOMS → ARRIVED independently of the
// DRAFT/CONFIRMED/POSTED commitment lifecycle. Post-to-stock requires
// arrival_state = 'ARRIVED'.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import { runSelfApply, memoizeSelfApply } from "../lib/self-apply";
import { ensureUnitPricePrecision } from "../lib/unit-price-precision";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { idempotent } from "../lib/idempotency";
import { makeLedgerEntry } from "../../lib/costing";
import { emitAudit } from "../lib/audit";
import { editSides } from "../lib/audit-lines";
import { inOneTransaction, lockReceiptLines } from "../lib/purchase-return-claim";
import { ensurePurchaseReturnTables } from "../lib/purchase-return-create";
import { draftHold } from "../lib/pi-draft-holds";
import { learnSupplierBindings } from "../lib/supplier-binding-learn";
import { getOrgId } from "../lib/tenant";
import { availableQty as computeAvailableQty, clampDecrement } from "../../lib/convert-chain";
import {
  checkGrnLineQtyEdit,
  isGrnFullyLockedByDownstreamPi,
  grnLockedByDownstreamPiError,
  grnLineInvoicedQty,
} from "../../lib/purchase-edit-rules";
import { PO_ITEMS_ORDER, ensurePoItemLineNo } from "./purchase-orders";
import { formatDate, todayYmdMY } from "../../lib/utils";
import { supplierDoKey } from "../../lib/supplier-doc-no";
import { mytYymm } from "../../lib/doc-number";
import { nextMonthlyNumber, saveWithNumber } from "../lib/monthly-number";
import { fewTrips, freshReads, joinedBatch } from "../lib/db-reads";
import { tuples } from "../lib/sql-values";

const app = new Hono<Env>();

// ---------------------------------------------------------------------------
// The same supplier delivery order number on a second receipt (owner
// 2026-12-27): WARN, never lock — one supplier DO can truly belong to two
// receipts (two purchase orders on one delivery, the rest received later). The
// first try answers 409 and saves nothing; `receiveAnyway: true` saves it.
// ---------------------------------------------------------------------------

/** The screens send supplier_do_no, the AI connector supplierDoNo. undefined = neither was sent. */
function sentSupplierDoNo(snake: unknown, camel: unknown): string | null | undefined {
  const v = snake !== undefined ? snake : camel;
  return v === undefined ? undefined : String(v ?? "").trim() || null;
}

type SupplierDoReceipt = { grnNumber: string; receiveDate: string | null; status: string };

/** This supplier's receipts, cancelled ones aside, that already carry the number. */
async function receiptsOfSupplierDo(
  db: D1Database,
  supplierId: string | null,
  doNo: string | null,
  excludeId: string | null = null,
): Promise<SupplierDoReceipt[]> {
  const wanted = supplierDoKey(doNo);
  if (!supplierId || !wanted) return [];
  // Compared here, not in SQL: trimming marks has no spelling both engines share.
  const res = await db
    .prepare(
      `SELECT grnNumber, receiveDate, status, supplier_do_no FROM grns
        WHERE supplierId = ? AND supplier_do_no IS NOT NULL AND COALESCE(status, '') <> 'CANCELLED'
          ${excludeId ? "AND id <> ?" : ""}
        ORDER BY grnNumber`,
    )
    .bind(supplierId, ...(excludeId ? [excludeId] : []))
    .all<{ grnNumber: string; receiveDate?: string | null; receive_date?: string | null; status: string | null; supplierDoNo?: string | null; supplier_do_no?: string | null }>();
  return (res.results ?? [])
    .filter((r) => supplierDoKey(r.supplierDoNo ?? r.supplier_do_no) === wanted)
    .map((r) => ({ grnNumber: r.grnNumber, receiveDate: r.receiveDate ?? r.receive_date ?? null, status: r.status ?? "DRAFT" }));
}

const SUPPLIER_DO_STATUS_WORDS: Record<string, string> = { DRAFT: "draft", CONFIRMED: "confirmed", POSTED: "posted" };

function supplierDoSentence(doNo: string, receipts: SupplierDoReceipt[]): string {
  const named = receipts
    .slice(0, 5)
    .map((r) => `${r.grnNumber} (${r.receiveDate ? `${formatDate(r.receiveDate)}, ` : ""}${SUPPLIER_DO_STATUS_WORDS[r.status] ?? "saved"})`)
    .join(", ");
  const more = receipts.length > 5 ? ` and ${receipts.length - 5} more` : "";
  return `Supplier DO "${doNo}" is already on ${named}${more} for this supplier`;
}

/** The 409: `warning` is what the pages ask with; `error` is read by tabs opened before this and by the AI connector. */
function supplierDoReply(doNo: string, receipts: SupplierDoReceipt[], edit: boolean) {
  const said = supplierDoSentence(doNo, receipts);
  const button = edit ? "Save anyway" : "Receive anyway";
  return {
    success: false,
    error: `${said}, so nothing was saved. If this is correct, refresh the page, try again and choose ${button}.`,
    warning: `${said}. Nothing is saved yet. Continue only if this is another delivery or order under the same supplier DO.`,
    duplicateSupplierDo: true,
    duplicateOf: receipts[0].grnNumber,
    duplicates: receipts,
  };
}

// ---------------------------------------------------------------------------
// Runtime schema self-apply — runs once per isolate boot.
// All columns are snake_case so no column-rename-map.json entry is needed.
// ---------------------------------------------------------------------------
let grnMigrationPromise: Promise<void> | null = null;

export function ensureGrnMigrations(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => grnMigrationPromise, (p) => { grnMigrationPromise = p; }, async () => {
    // A unit price is a RATE with four decimals of sen. Shared with the PO and
    // PI routes so the three cannot drift apart again.
    await ensureUnitPricePrecision(db);
    const stmts = [
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS arrival_state TEXT",
      // Sub-cent unit prices moved to api/lib/unit-price-precision.ts — one
      // definition for all three procurement tables, applied from the read
      // paths as well as the write ones. See the call above.
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS shipping_method TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS carrier_name TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS tracking_number TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS container_number TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS expected_arrival TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS shipped_date TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS actual_arrival TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS customs_status TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS customs_clearance_date TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS shipping_cost_sen INTEGER DEFAULT 0",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS customs_duty_sen INTEGER DEFAULT 0",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS exchange_rate REAL",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS currency TEXT",
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS landed_cost_sen INTEGER DEFAULT 0",
      // Supplier reference number (owner 2026-06-21): the supplier's own
      // delivery-order number on this receipt. snake_case → no
      // column-rename-map.json entry needed.
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS supplier_do_no TEXT",
      // Convert-chain (PO→GRN→PI): per-line consumed-by-PI tracking. A GRN
      // line's available-to-invoice = accepted_qty − invoiced_qty. snake_case
      // so no column-rename-map.json entry is needed; self-applied here AND in
      // purchase-invoices.ts (whichever route boots first wins, idempotent).
      "ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS invoiced_qty NUMERIC DEFAULT 0",
      // purchase_invoices.grn_id — the GRN this PI was raised from. Owned by
      // purchase-invoices.ts but also self-applied here so the GRN DELETE
      // guard ("already invoiced?") never 500s on a missing column when the
      // GRN route boots first.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS grn_id TEXT",
      // 0200 — per-document purchase company override. Inherits from source PO
      // → supplier → HOOKKA on create; never null.
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS purchase_org_code TEXT",
      "UPDATE grns SET purchase_org_code = 'HOOKKA' WHERE purchase_org_code IS NULL",
      // When the receipt was posted. Without it goods that make no stock lot (not a raw material) had no time of
      // arrival, so a replacement could not be told from the goods sent back. Old rows stay empty.
      "ALTER TABLE grns ADD COLUMN IF NOT EXISTS posted_at TEXT",
      // Arrival-vs-status integrity fix (owner 2026-06-29): the legacy cascade
      // import (one-shot endpoints) created `GRN-IMPORT-PI-*` rows that landed
      // POSTED with QC PASSED but never had arrival_state set — leaving the UI
      // showing "Planning" arrival on already-posted, already-consumed stock.
      // Since POSTED requires arrived goods (cost already in ledger, stock
      // already incremented), backfill those rows to ARRIVED. Idempotent.
      "UPDATE grns SET arrival_state = 'ARRIVED' " +
        "WHERE status = 'POSTED' AND (arrival_state IS NULL OR arrival_state <> 'ARRIVED')",
    ];
    await runSelfApply(db, "grn", stmts);
  });
}

// ---------------------------------------------------------------------------
// Cancel-a-receipt schema (owner: a conversion must never lock permanently).
//
// A POSTED GRN used to be immortal — un-post 409s, delete 409s, and the UI
// exposed no way out at all. A receipt keyed against the WRONG purchase order
// therefore consumed that PO line's receivedQty forever. CANCELLED is the way
// out: it reverses what posting did and hands the PO line back.
//
// Kept OUT of ensureGrnMigrations deliberately. That block runs through
// runSelfApply, which THROWS on an unexpected failure so the caller's memo can
// be cleared — right for ADD COLUMN, wrong for a CHECK constraint swap, where
// one legacy row holding an unlisted status would make ADD CONSTRAINT throw and
// take every GRN write down with it (exactly the PI-status incident recorded in
// ensure-partial-payment.ts). Each statement is therefore individually
// try/caught: worst case the constraint is simply absent, which still ACCEPTS
// 'CANCELLED'. Same drop-then-re-add shape as PI_STATUS_CHECK_SQL, including
// both constraint names Postgres may have generated.
// ---------------------------------------------------------------------------
let grnCancelSchemaEnsured = false;
async function ensureGrnCancelSchema(db: D1Database): Promise<void> {
  if (grnCancelSchemaEnsured) return;
  const statements: string[] = [
    "ALTER TABLE grns ADD COLUMN IF NOT EXISTS cancelled_at TEXT",
    "ALTER TABLE grns ADD COLUMN IF NOT EXISTS cancelled_reason TEXT",
  ];

  // Drop whatever CHECK is actually on `grns.status`, by asking the catalogue
  // rather than guessing its name.
  //
  // The first version listed three candidates (grns_status_check / _chk /
  // _chk_v2) and hoped one matched. If prod carries a fourth name — and the
  // name depends on how the constraint was originally created — every DROP is
  // a no-op, the ADD is caught by the try/catch, the old CHECK survives, and
  // the first cancel a user attempts 500s on a constraint violation. A guessed
  // identifier is not a migration.
  let checkStands = false;
  try {
    const found = await db
      .prepare(
        `SELECT conname AS "conname", pg_get_constraintdef(oid) AS "def"
           FROM pg_constraint
          WHERE conrelid = 'grns'::regclass
            AND contype = 'c'
            AND pg_get_constraintdef(oid) ILIKE '%status%'`,
      )
      .all<{ conname: string; def: string }>();
    const checks = found.results ?? [];
    // Every status CHECK takes CANCELLED already: making it again would only lock the table.
    checkStands = checks.length > 0 && checks.every((r) => String(r.def ?? "").includes("'CANCELLED'"));
    for (const r of checkStands ? [] : checks) {
      if (r.conname) {
        statements.push(`ALTER TABLE grns DROP CONSTRAINT IF EXISTS "${r.conname}"`);
      }
    }
  } catch (err) {
    // Not Postgres, or no permission on the catalogue. Fall back to the known
    // names — worse than looking it up, better than not trying.
    console.warn("[grn] could not read pg_constraint, using known names:", err);
    statements.push(
      "ALTER TABLE grns DROP CONSTRAINT IF EXISTS grns_status_check",
      "ALTER TABLE grns DROP CONSTRAINT IF EXISTS grns_status_chk",
      "ALTER TABLE grns DROP CONSTRAINT IF EXISTS grns_status_chk_v2",
    );
  }
  if (!checkStands) {
    statements.push(
      "ALTER TABLE grns ADD CONSTRAINT grns_status_chk_v2 " +
        "CHECK (status IN ('DRAFT','CONFIRMED','POSTED','CANCELLED'))",
    );
  }

  // Each statement is caught on its own: an ADD CONSTRAINT that trips over a
  // legacy row must not take every other GRN write down with it.
  for (const sql of statements) {
    try {
      await db.prepare(sql).run();
    } catch (err) {
      console.warn("[grn] cancel self-apply:", sql, err);
    }
  }
  grnCancelSchemaEnsured = true;
}

// ---------------------------------------------------------------------------
// Arrival state machine
// ---------------------------------------------------------------------------
export const VALID_ARRIVAL_TRANSITIONS: Record<string, string[]> = {
  // Any forward jump is allowed: local goods go straight to ARRIVED,
  // imports may skip AT_CUSTOMS if cleared informally.
  NOT_ARRIVED: ["IN_TRANSIT", "AT_CUSTOMS", "ARRIVED"],
  IN_TRANSIT: ["AT_CUSTOMS", "ARRIVED"],
  AT_CUSTOMS: ["ARRIVED"],
  ARRIVED: [],
};

type ArrivalState = "NOT_ARRIVED" | "IN_TRANSIT" | "AT_CUSTOMS" | "ARRIVED";

type GRNRow = {
  id: string;
  grnNumber: string;
  poId: string | null;
  poNumber: string | null;
  supplierId: string | null;
  supplierName: string | null;
  receiveDate: string | null;
  receivedBy: string | null;
  totalAmount: number;
  qcStatus: string | null;
  status: string | null;
  notes: string | null;
  // Arrival pipeline columns (nullable — may not exist on old rows)
  arrival_state: string | null;
  shipping_method: string | null;
  carrier_name: string | null;
  tracking_number: string | null;
  container_number: string | null;
  expected_arrival: string | null;
  shipped_date: string | null;
  actual_arrival: string | null;
  customs_status: string | null;
  customs_clearance_date: string | null;
  shipping_cost_sen: number | null;
  customs_duty_sen: number | null;
  exchange_rate: number | null;
  currency: string | null;
  landed_cost_sen: number | null;
  supplier_do_no: string | null;
  // Per-document purchase company override; nullable until ensureGrnMigrations
  // backfills legacy rows to HOOKKA.
  purchase_org_code: string | null;
  // Cancellation audit (ensureGrnCancelSchema); dual-keyed on read.
  cancelled_at?: string | null;
  cancelled_reason?: string | null;
  cancelledAt?: string | null;
  cancelledReason?: string | null;
  supplierDoNo?: string | null;
  // toCamel folds the snake_case DB columns to camelCase on read — dual-key
  // the reads below so the stored arrival/shipment/cost values are recovered.
  arrivalState?: string | null;
  shippingMethod?: string | null;
  carrierName?: string | null;
  trackingNumber?: string | null;
  containerNumber?: string | null;
  expectedArrival?: string | null;
  shippedDate?: string | null;
  actualArrival?: string | null;
  customsStatus?: string | null;
  customsClearanceDate?: string | null;
  shippingCostSen?: number | null;
  customsDutySen?: number | null;
  exchangeRate?: number | null;
  landedCostSen?: number | null;
  // toCamel may fold purchase_org_code → purchaseOrgCode; dual-key on read.
  purchaseOrgCode?: string | null;
};

type GRNItemRow = {
  id: number;
  grnId: string;
  poItemIndex: number | null;
  materialCode: string | null;
  materialName: string | null;
  orderedQty: number;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty: number;
  rejectionReason: string | null;
  unitPrice: number;
  // Convert-chain: qty already pulled into a PI off this GRN line. Postgres
  // folds invoiced_qty → invoicedQty on read; dual-key for raw/mock rows.
  invoicedQty?: number | null;
  invoiced_qty?: number | null;
  // The PO this line receives (multi-PO receipts own the PO per line).
  // toCamel folds po_id → poId; dual-key.
  poId?: string | null;
  po_id?: string | null;
};

type PurchaseOrderRow = {
  id: string;
  poNo: string;
  supplierId: string;
  supplierName: string | null;
};

type PurchaseOrderItemRow = {
  id: string;
  purchaseOrderId: string;
  materialCategory: string | null;
  material_code: string | null;
  materialName: string | null;
  supplierSKU: string | null;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
  receivedQty: number;
  unit: string | null;
};

type RawMaterialRow = {
  id: string;
  itemCode: string;
  description: string;
  balanceQty: number;
};

type SupplierBindingRow = {
  materialCode: string;
  supplierSku: string;
};

const COMMITTED_STATUSES = new Set(["CONFIRMED", "POSTED"]);

// Derive default arrival_state from the GRN row.
// - If the column is already set, use it.
// - Manual receipt (no poId) → ARRIVED (goods already in hand).
// - PO-linked receipt → NOT_ARRIVED (assume imported / en-route by default).
function deriveArrivalState(row: GRNRow): ArrivalState {
  const stored = row.arrivalState ?? row.arrival_state;
  if (stored) return stored as ArrivalState;
  return row.poId ? "NOT_ARRIVED" : "ARRIVED";
}

function rowToItem(r: GRNItemRow) {
  // Convert-chain: invoiced_qty may be absent on rows predating the column
  // (defaults to 0). available = accepted − invoiced, floored at 0. Exposed
  // so the PI picker can show remaining-to-invoice per GRN line.
  const invoicedQty = Number(r.invoicedQty ?? r.invoiced_qty ?? 0) || 0;
  return {
    id: r.id,
    poItemIndex: r.poItemIndex ?? 0,
    materialCode: r.materialCode ?? "",
    materialName: r.materialName ?? "",
    // Supplier SKU is filled by fillGrnSupplierSku after the GRN is built (it
    // needs the parent GRN's supplierId). grn_items doesn't store it — recovered
    // from supplier_material_bindings by supplier + code + price (BUG-2026-07-02-002).
    supplierSKU: "",
    orderedQty: r.orderedQty,
    receivedQty: r.receivedQty,
    acceptedQty: r.acceptedQty,
    rejectedQty: r.rejectedQty,
    rejectionReason: r.rejectionReason,
    unitPrice: r.unitPrice,
    invoicedQty,
    availableQty: computeAvailableQty(Number(r.acceptedQty) || 0, invoicedQty),
    // Review H1-5: the PO this line came from. Blank on legacy single-PO lines
    // (the header PO owns them); poNumber is filled by fillGrnLinePoNumbers.
    poId: String(r.poId ?? r.po_id ?? "").trim(),
    poNumber: "",
  };
}

type GrnPoLike = { poId: string; poNumber: string; items: Array<{ poId: string; poNumber: string }> };

/**
 * Review H1-5 — name the PO on every GRN line. A line with its own `po_id`
 * gets that PO's number; a line without one belongs to the header PO.
 * Read-only: one SELECT over the distinct line PO ids. Mutates the built GRNs.
 */
export async function fillGrnLinePoNumbers(db: D1Database, grns: GrnPoLike[]): Promise<void> {
  const ids = new Set<string>();
  for (const g of grns) {
    for (const it of g.items) {
      if (it.poId && it.poId !== g.poId) ids.add(it.poId);
    }
  }
  const numbers = new Map<string, string>();
  if (ids.size > 0) {
    const list = [...ids];
    try {
      const res = await db
        .prepare(`SELECT id, poNo FROM purchase_orders WHERE id IN (${list.map(() => "?").join(", ")})`)
        .bind(...list)
        .all<{ id: string; poNo?: string | null; po_no?: string | null }>();
      for (const r of res.results ?? []) numbers.set(r.id, String(r.poNo ?? r.po_no ?? ""));
    } catch (err) {
      console.warn("[grn] line PO numbers:", err);
    }
  }
  for (const g of grns) {
    for (const it of g.items) {
      if (!it.poId) {
        it.poId = g.poId;
        it.poNumber = g.poNumber;
      } else if (it.poId === g.poId) {
        it.poNumber = g.poNumber;
      } else {
        it.poNumber = numbers.get(it.poId) || it.poId;
      }
    }
  }
}

type GrnLike = { supplierId: string; items: Array<{ supplierSKU: string; materialCode: string; unitPrice: number }> };

// Recover blank Supplier SKUs on GRN lines from supplier_material_bindings —
// same rule as purchase-orders.ts: unambiguous only (one binding for the code,
// or one whose price matches the line). Mutates the built GRN objects.
async function fillGrnSupplierSku(db: D1Database, grns: GrnLike[]): Promise<void> {
  const ids = Array.from(new Set(grns.map((g) => g.supplierId).filter(Boolean)));
  if (ids.length === 0) return;
  const ph = ids.map(() => "?").join(", ");
  const res = await db
    .prepare(`SELECT * FROM supplier_material_bindings WHERE supplierId IN (${ph})`)
    .bind(...ids)
    .all<Record<string, unknown>>();
  const map = new Map<string, Array<{ sku: string; priceSen: number }>>();
  for (const r of res.results ?? []) {
    const sid = String(r.supplierId ?? r.supplier_id ?? "");
    const code = String(r.materialCode ?? r.material_code ?? "").trim().toUpperCase();
    const sku = String(r.supplierSku ?? r.supplierSKU ?? r.supplier_sku ?? "").trim();
    const priceSen = Number(r.unitPrice ?? r.unit_price ?? 0) || 0;
    if (!sid || !code || !sku) continue;
    const key = `${sid}::${code}`;
    (map.get(key) ?? map.set(key, []).get(key)!).push({ sku, priceSen });
  }
  for (const g of grns) {
    if (!g.supplierId) continue;
    for (const it of g.items) {
      if (it.supplierSKU) continue;
      const code = String(it.materialCode ?? "").trim().toUpperCase();
      const cands = map.get(`${g.supplierId}::${code}`);
      if (!cands || cands.length === 0) continue;
      let pick = "";
      if (cands.length === 1) pick = cands[0].sku;
      else {
        const pm = cands.filter((c) => c.priceSen === it.unitPrice);
        if (pm.length === 1) pick = pm[0].sku;
      }
      if (pick) it.supplierSKU = pick;
    }
  }
}

function rowToGRN(row: GRNRow, items: GRNItemRow[] = []) {
  const lines = items
    .filter((i) => i.grnId === row.id)
    .sort((a, b) => (a.poItemIndex ?? 0) - (b.poItemIndex ?? 0))
    .map(rowToItem);
  return {
    id: row.id,
    grnNumber: row.grnNumber,
    poId: row.poId ?? "",
    poNumber: row.poNumber ?? "",
    supplierId: row.supplierId ?? "",
    supplierName: row.supplierName ?? "",
    receiveDate: row.receiveDate ?? "",
    receivedBy: row.receivedBy ?? "",
    items: lines,
    totalAmount: row.totalAmount,
    qcStatus: (row.qcStatus ?? "PENDING") as
      | "PENDING"
      | "PASSED"
      | "PARTIAL"
      | "FAILED",
    status: (row.status ?? "DRAFT") as "DRAFT" | "CONFIRMED" | "POSTED" | "CANCELLED",
    cancelled_at: row.cancelledAt ?? row.cancelled_at ?? null,
    cancelled_reason: row.cancelledReason ?? row.cancelled_reason ?? null,
    // Arrival pipeline
    arrival_state: deriveArrivalState(row),
    shipping_method: row.shippingMethod ?? row.shipping_method ?? null,
    carrier_name: row.carrierName ?? row.carrier_name ?? null,
    tracking_number: row.trackingNumber ?? row.tracking_number ?? null,
    container_number: row.containerNumber ?? row.container_number ?? null,
    expected_arrival: row.expectedArrival ?? row.expected_arrival ?? null,
    shipped_date: row.shippedDate ?? row.shipped_date ?? null,
    actual_arrival: row.actualArrival ?? row.actual_arrival ?? null,
    customs_status: row.customsStatus ?? row.customs_status ?? null,
    customs_clearance_date: row.customsClearanceDate ?? row.customs_clearance_date ?? null,
    shipping_cost_sen: row.shippingCostSen ?? row.shipping_cost_sen ?? 0,
    customs_duty_sen: row.customsDutySen ?? row.customs_duty_sen ?? 0,
    exchange_rate: row.exchangeRate ?? row.exchange_rate ?? null,
    currency: row.currency ?? null,
    landed_cost_sen: row.landedCostSen ?? row.landed_cost_sen ?? 0,
    supplier_do_no: row.supplierDoNo ?? row.supplier_do_no ?? null,
    // Per-document purchase company override (HOOKKA default).
    purchaseOrgCode: row.purchaseOrgCode ?? row.purchase_org_code ?? "HOOKKA",
    notes: row.notes ?? "",
  };
}

function genGrnId(): string {
  return `grn-${crypto.randomUUID().slice(0, 8)}`;
}

function genBatchId(grnId: string, lineIdx: number): string {
  return `rmb-grn-${grnId}-${lineIdx + 1}`;
}

// Generate next GRN number — scans existing numbers for the current YYMM
// prefix and increments. Falls back to 001. Matches the in-memory
// "GRN-YYMM-NNN" format.
export async function generateGrnNumber(db: D1Database): Promise<string> {
  const yymm = mytYymm();
  return nextMonthlyNumber(db, { table: "grns", column: "grnNumber" }, `GRN-${yymm}-`);
}

async function fetchGRN(db: D1Database, id: string) {
  const [grn, itemsRes] = await Promise.all([
    db.prepare("SELECT * FROM grns WHERE id = ?").bind(id).first<GRNRow>(),
    db
      .prepare("SELECT * FROM grn_items WHERE grnId = ?")
      .bind(id)
      .all<GRNItemRow>(),
  ]);
  if (!grn) return null;
  return rowToGRN(grn, itemsRes.results ?? []);
}

// ---------------------------------------------------------------------------
// Resolve a GRN line to the underlying RawMaterial row. Tries, in order:
//   1. Split materialName on " - " — newer POs encode "itemCode - desc".
//   2. materialCode is our own item code (a line received against an order).
//   3. Map materialCode (= supplierSku) via supplier_material_bindings.
//   4. Fall back to description match.
// ---------------------------------------------------------------------------
export async function resolveRmForGRNItem(
  db: D1Database,
  materialCode: string,
  materialName: string,
): Promise<RawMaterialRow | null> {
  const dashIdx = materialName.indexOf(" - ");
  if (dashIdx > 0) {
    const codeFragment = materialName.slice(0, dashIdx).trim();
    if (codeFragment) {
      const hit = await db
        .prepare(
          "SELECT id, itemCode, description, balanceQty FROM raw_materials WHERE itemCode = ? LIMIT 1",
        )
        .bind(codeFragment)
        .first<RawMaterialRow>();
      if (hit) return hit;
    }
  }

  if (materialCode) {
    // A line received against an order carries our own item code.
    const own = await db
      .prepare("SELECT id, itemCode, description, balanceQty FROM raw_materials WHERE itemCode = ? LIMIT 1")
      .bind(materialCode)
      .first<RawMaterialRow>();
    if (own) return own;
    const binding = await db
      .prepare(
        "SELECT materialCode, supplierSku FROM supplier_material_bindings WHERE supplierSku = ? LIMIT 1",
      )
      .bind(materialCode)
      .first<SupplierBindingRow>();
    if (binding) {
      const hit = await db
        .prepare(
          "SELECT id, itemCode, description, balanceQty FROM raw_materials WHERE itemCode = ? LIMIT 1",
        )
        .bind(binding.materialCode)
        .first<RawMaterialRow>();
      if (hit) return hit;
    }
  }

  const byDesc = await db
    .prepare(
      "SELECT id, itemCode, description, balanceQty FROM raw_materials WHERE description = ? LIMIT 1",
    )
    .bind(materialName)
    .first<RawMaterialRow>();
  return byDesc ?? null;
}

// Build the statements that post committed GRN lines to stock — rm_batches,
// cost_ledger, raw_materials.balanceQty. `items` must be in grn_items id order
// (the batch id is the line's position in that order). Returned for the
// caller's own batch, so the receipt and its stock land in one transaction
// (T-006 R3). Idempotent on grn.id: nothing is built once a batch exists.
export async function buildGRNStockStatements(
  db: D1Database,
  grn: { id: string; grnNumber: string; receiveDate?: string | null },
  items: Array<{
    acceptedQty: number | null;
    materialCode: string | null;
    materialName: string | null;
    unitPrice: number | null;
  }>,
): Promise<{
  statements: D1PreparedStatement[];
  batchesCreated: number;
  ledgerEntries: number;
  unresolvedLines: { materialCode: string; materialName: string }[];
}> {
  const grnId = grn.id;
  const already = await db
    .prepare(
      "SELECT id FROM rm_batches WHERE source = 'GRN' AND sourceRefId = ? LIMIT 1",
    )
    .bind(grnId)
    .first<{ id: string }>();
  if (already) {
    return { statements: [], batchesCreated: 0, ledgerEntries: 0, unresolvedLines: [] };
  }

  const nowIso = new Date().toISOString();
  const receivedIso = grn.receiveDate
    ? new Date(grn.receiveDate).toISOString()
    : nowIso;

  const few = fewTrips(db);
  const accepted = items
    .map((item, lineIdx) => ({ item, lineIdx, qty: Number(item.acceptedQty) || 0 }))
    .filter(({ qty }) => qty > 0);
  const materials = await Promise.all(
    accepted.map(({ item }) => resolveRmForGRNItem(few, item.materialCode ?? "", item.materialName ?? "")),
  );

  const unresolved: { materialCode: string; materialName: string }[] = [];
  const batchRows: unknown[][] = [];
  const ledgerRows: unknown[][] = [];
  const addedToStock = new Map<string, number>();
  for (const [i, { item, lineIdx, qty }] of accepted.entries()) {
    const rm = materials[i];
    if (!rm) {
      unresolved.push({
        materialCode: item.materialCode ?? "",
        materialName: item.materialName ?? "",
      });
      continue;
    }

    const batchId = genBatchId(grnId, lineIdx);
    const unitCostSen = Number(item.unitPrice) || 0;
    const ledgerEntry = makeLedgerEntry({
      date: receivedIso,
      type: "RM_RECEIPT",
      itemType: "RM",
      itemId: rm.id,
      batchId,
      qty,
      direction: "IN",
      unitCostSen,
      refType: "GRN",
      refId: grnId,
      notes: `Received via ${grn.grnNumber}`,
    });
    batchRows.push([
      batchId,
      rm.id,
      "GRN",
      grnId,
      receivedIso,
      qty,
      qty,
      unitCostSen,
      nowIso,
      `GRN ${grn.grnNumber} line ${lineIdx + 1}`,
    ]);
    ledgerRows.push([
      ledgerEntry.id,
      ledgerEntry.date,
      ledgerEntry.type,
      ledgerEntry.itemType,
      ledgerEntry.itemId,
      ledgerEntry.batchId ?? null,
      ledgerEntry.qty,
      ledgerEntry.direction,
      ledgerEntry.unitCostSen,
      ledgerEntry.totalCostSen,
      ledgerEntry.refType ?? null,
      ledgerEntry.refId ?? null,
      ledgerEntry.notes ?? null,
    ]);
    addedToStock.set(rm.id, (addedToStock.get(rm.id) ?? 0) + qty);
  }

  const stockRows = [...addedToStock];
  const statements =
    batchRows.length === 0
      ? []
      : [
          db
            .prepare(
              `INSERT INTO rm_batches (id, rmId, source, sourceRefId, receivedDate,
                 originalQty, remainingQty, unitCostSen, created_at, notes)
               VALUES ${tuples(batchRows)}`,
            )
            .bind(...batchRows.flat()),
          db
            .prepare(
              `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
                 qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
               VALUES ${tuples(ledgerRows)}`,
            )
            .bind(...ledgerRows.flat()),
          db
            .prepare(
              `UPDATE raw_materials SET balanceQty = balanceQty + CAST(v.column2 AS DOUBLE PRECISION)
                 FROM (VALUES ${tuples(stockRows)}) AS v
                WHERE id = v.column1`,
            )
            .bind(...stockRows.flat()),
        ];

  return {
    statements,
    batchesCreated: batchRows.length,
    ledgerEntries: ledgerRows.length,
    unresolvedLines: unresolved,
  };
}

// ---------------------------------------------------------------------------
// Compensating stock movement for editing a POSTED GRN line's accepted qty.
//
// A POSTED GRN already wrote one rm_batches row + one cost_ledger RM_RECEIPT +
// a raw_materials.balanceQty bump per line (postGRNToStock). When the operator
// corrects an accepted qty (e.g. 5 → 3), we post the DELTA the SAME way — using
// the SAME helpers (resolveRmForGRNItem, makeLedgerEntry, genBatchId) so the
// inventory + cost stay exactly in sync and editing-then-reverting is a true
// no-op:
//   • raw_materials.balanceQty += delta            (down on a reduction)
//   • the original batch's originalQty/remainingQty += delta (clamped ≥ 0)
//   • one cost_ledger entry for the delta: RM_RECEIPT IN for +delta, a signed
//     ADJUSTMENT OUT for −delta (negative qty reduces inventory value).
//
// Returns the prepared statements to run in the caller's batch (atomic with the
// grn_items rewrite). `lineDeltas` maps the ORIGINAL line index (0-based, the
// post-time batch key) to its qty delta and the line's unit cost / material.
// ---------------------------------------------------------------------------
async function buildPostedGRNStockAdjustment(
  db: D1Database,
  grnId: string,
  grnNumber: string,
  lineDeltas: Array<{
    lineIdx: number;
    delta: number;
    unitCostSen: number;
    materialCode: string;
    materialName: string;
  }>,
): Promise<{ statements: D1PreparedStatement[]; unresolved: { materialCode: string; materialName: string }[] }> {
  const statements: D1PreparedStatement[] = [];
  const unresolved: { materialCode: string; materialName: string }[] = [];
  const nowIso = new Date().toISOString();

  for (const ld of lineDeltas) {
    const delta = Number(ld.delta) || 0;
    if (delta === 0) continue;

    const rm = await resolveRmForGRNItem(db, ld.materialCode, ld.materialName);
    if (!rm) {
      unresolved.push({ materialCode: ld.materialCode, materialName: ld.materialName });
      continue;
    }

    const batchId = genBatchId(grnId, ld.lineIdx);
    const unitCostSen = Number(ld.unitCostSen) || 0;

    // Compensating cost_ledger entry. makeLedgerEntry stores qty as ABS and a
    // signed totalCostSen = qty × unitCost; we set direction by the delta sign
    // (IN = received more, OUT = received less / reversal). Same builder the
    // post path uses, so aggregation stays consistent.
    const ledgerEntry = makeLedgerEntry({
      date: nowIso,
      type: delta > 0 ? "RM_RECEIPT" : "ADJUSTMENT",
      itemType: "RM",
      itemId: rm.id,
      batchId,
      qty: Math.abs(delta),
      direction: delta > 0 ? "IN" : "OUT",
      unitCostSen,
      refType: "GRN",
      refId: grnId,
      notes: `Edit ${grnNumber}: accepted qty adjusted by ${delta > 0 ? "+" : ""}${delta}`,
    });

    statements.push(
      // 1) cost_ledger compensating entry
      db
        .prepare(
          `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
             qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ledgerEntry.id,
          ledgerEntry.date,
          ledgerEntry.type,
          ledgerEntry.itemType,
          ledgerEntry.itemId,
          ledgerEntry.batchId ?? null,
          ledgerEntry.qty,
          ledgerEntry.direction,
          ledgerEntry.unitCostSen,
          ledgerEntry.totalCostSen,
          ledgerEntry.refType ?? null,
          ledgerEntry.refId ?? null,
          ledgerEntry.notes ?? null,
        ),
      // 2) bump the on-hand balance by the signed delta
      db
        .prepare("UPDATE raw_materials SET balanceQty = balanceQty + ? WHERE id = ?")
        .bind(delta, rm.id),
    );

    // 3) keep the GRN's own batch row in step. The batch may not exist (line
    // was unresolved at post time, or a metre line skipped). For a positive
    // delta with no batch, create one so the added stock is FIFO-consumable;
    // for a negative delta with no batch, the balance/ledger entries above are
    // enough (nothing to shrink). Clamp remaining/original at ≥ 0 so a reversal
    // can't drive the batch negative.
    const batch = await db
      .prepare("SELECT id, originalQty, remainingQty FROM rm_batches WHERE id = ?")
      .bind(batchId)
      .first<{ id: string; originalQty?: number | null; remainingQty?: number | null }>();
    if (batch) {
      // Add the delta in SQL against the row as it stands at commit time, so a
      // consumption or edit committed after the SELECT above is not overwritten.
      // Clamp with CASE, NOT a 2-arg MAX: Postgres has no scalar MAX (that is
      // GREATEST) and translateSql does not convert it — a negative delta hit
      // "function max(integer, double precision) does not exist" on prod.
      statements.push(
        db
          .prepare(
            `UPDATE rm_batches
                SET originalQty = CASE WHEN originalQty + ? > 0 THEN originalQty + ? ELSE 0 END,
                    remainingQty = CASE WHEN remainingQty + ? > 0 THEN remainingQty + ? ELSE 0 END
              WHERE id = ?`,
          )
          .bind(delta, delta, delta, delta, batchId),
      );
    } else if (delta > 0) {
      statements.push(
        db
          .prepare(
            `INSERT INTO rm_batches (id, rmId, source, sourceRefId, receivedDate,
               originalQty, remainingQty, unitCostSen, created_at, notes)
             VALUES (?, ?, 'GRN', ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            batchId,
            rm.id,
            grnId,
            nowIso,
            delta,
            delta,
            unitCostSen,
            nowIso,
            `GRN ${grnNumber} line ${ld.lineIdx + 1} (added on edit)`,
          ),
      );
    }
  }

  return { statements, unresolved };
}

// ---------------------------------------------------------------------------
// T-006 R2 — the over-receipt ceiling lives INSIDE the counter UPDATE.
//
// findOverReceipt is a read-then-write pre-check: two receipts saved at the
// same moment both read the old receivedQty and both pass. This statement
// re-tests the ceiling against the row it is about to write (Postgres re-reads
// a row another transaction just updated), and when it would cross 110% it
// casts a marker string to a number. That raises, so the caller's whole batch
// — receipt, stock, counter — rolls back, and isPoOverReceiptRace() maps the
// error to a 409. A plain `WHERE ... <= quantity * 1.1` would match 0 rows
// silently and commit the receipt anyway.
// ---------------------------------------------------------------------------
const PO_OVER_RECEIPT_MARKER = "po_line_over_receipt";
const PO_OVER_RECEIPT_RACE_ERROR =
  "This purchase order line was just received by another GRN, and this receipt would take it past 110% of the ordered quantity. Nothing was saved — reload and check the quantities.";

function poCounterIncrements(
  db: D1Database,
  targets: Array<{ poItemId: string; qty: number }>,
): D1PreparedStatement[] {
  if (targets.length === 0) return [];
  // One row per PO line: UPDATE ... FROM changes a row once, whatever the list repeats.
  const added = new Map<string, number>();
  for (const t of targets) added.set(t.poItemId, (added.get(t.poItemId) ?? 0) + t.qty);
  const rows = [...added];
  const qty = "CAST(v.column2 AS DOUBLE PRECISION)";
  return [
    db
      .prepare(
        `UPDATE purchase_order_items
            SET receivedQty = CASE
                  WHEN receivedQty + ${qty} <= quantity * 1.1 + 0.000001 THEN ROUND(CAST(receivedQty + ${qty} AS NUMERIC), 6)
                  ELSE CAST('${PO_OVER_RECEIPT_MARKER}:' || id AS DOUBLE PRECISION)
                END
           FROM (VALUES ${tuples(rows)}) AS v
          WHERE id = v.column1`,
      )
      .bind(...rows.flat()),
  ];
}

// A reduction never needs the ceiling; clamp at 0 in SQL so it stays right
// against whatever the row holds at commit time.
function poCounterDecrement(
  db: D1Database,
  poItemId: string,
  qty: number,
): D1PreparedStatement {
  return db
    .prepare(
      "UPDATE purchase_order_items SET receivedQty = CASE WHEN receivedQty > ? THEN ROUND(CAST(receivedQty - ? AS NUMERIC), 6) ELSE 0 END WHERE id = ?",
    )
    .bind(qty, qty, poItemId);
}

export function isPoOverReceiptRace(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(PO_OVER_RECEIPT_MARKER);
}

// Compare-and-set for a status flip, by the same marker trick: first in the
// batch, it locks the GRN row and raises if another save changed the status
// since this request read it. Without it two DRAFT → POSTED flips at once
// both commit, and when no line resolves to a raw material (so no rm_batches
// key clash) the PO counter is bumped twice.
const GRN_STATUS_RACE_MARKER = "grn_status_race";
const GRN_STATUS_RACE_ERROR =
  "This GRN's status was just changed by another save. Nothing was saved — reload and check it.";

const GRN_BILLED_RACE_MARKER = "grn_billed_race";
const GRN_BILLED_RACE_ERROR =
  "A purchase invoice billed these goods a moment ago, so nothing was changed. Void that invoice first, then cancel this receipt.";

/** The invoices that still bill a receipt: made from it, or linked to one of its lines. */
async function invoicesOnGrn(db: D1Database, grnId: string): Promise<Array<{ no: string; status: string }>> {
  const res = await db
    .prepare(
      `SELECT piNo AS "no", status AS "status" FROM purchase_invoices
        WHERE status != 'CANCELLED' AND (grn_id = ? OR id IN
          (SELECT pii.pi_id FROM purchase_invoice_items pii JOIN grn_items gi ON CAST(gi.id AS TEXT) = pii.grn_item_id WHERE gi.grnId = ?))
        ORDER BY piNo`,
    )
    .bind(grnId, grnId)
    .all<{ no: string; status: string }>();
  return res.results ?? [];
}

/** What to do with them: a draft can't be voided, only deleted. */
function clearInvoices(invoices: Array<{ no: string; status: string }>): string {
  const drafts = invoices.filter((i) => i.status === "DRAFT").map((i) => i.no);
  if (drafts.length === 0) return `Void ${invoices.length > 1 ? "those invoices" : "that invoice"} first, on the invoice's page`;
  const posted = invoices.filter((i) => i.status !== "DRAFT").map((i) => i.no);
  return `Delete draft invoice ${drafts.join(", ")}${posted.length ? ` and void ${posted.join(", ")}` : ""} first, on the invoice's page`;
}

function grnStatusGuard(db: D1Database, grnId: string, expected: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE grns
          SET status = CASE
                WHEN status = ? THEN status
                ELSE CAST(CAST('${GRN_STATUS_RACE_MARKER}:' || id AS DOUBLE PRECISION) AS TEXT)
              END
        WHERE id = ?`,
    )
    .bind(expected, grnId);
}

// Same marker trick for a received GRN's qty correction: the stock / cost / PO
// delta is computed from the acceptedQty this request read, so the line write
// raises if another save changed it since. Without it two edits at once (10 →
// 12 and 10 → 15) both commit, the line ends 15 but stock moves +7.
const GRN_LINE_RACE_MARKER = "grn_line_race";
const GRN_LINE_RACE_ERROR =
  "This GRN line was just changed by another save. Nothing was saved — reload and try again.";
const GRN_LINES_MISMATCH_ERROR =
  "The lines sent don't match this GRN's lines. Reload the receipt and try again.";

function grnLineQtyGuardedUpdate(
  db: D1Database,
  lineId: unknown,
  expectedAccepted: number,
  newAccepted: number,
  newReceived: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE grn_items
          SET acceptedQty = CASE
                WHEN ABS(COALESCE(acceptedQty, 0) - ?) < 0.000001 THEN ?
                ELSE CAST('${GRN_LINE_RACE_MARKER}:' || id AS DOUBLE PRECISION)
              END,
              receivedQty = ?
        WHERE id = ?`,
    )
    .bind(expectedAccepted, newAccepted, newReceived, lineId);
}

// PO status from the counters as they stand when these statements run — so,
// placed after the counter updates in the same batch, they see this receipt
// and any receipt that committed before they started. Two receipts filling
// DIFFERENT lines of one PO at the same moment can each miss the other's
// line and leave it PARTIAL_RECEIVED (the old JS recompute had the same hole;
// a per-PO lock would close it). `qtyMayHaveDropped` mirrors what a POSTED-line
// edit always did: only move a PO already in a receiving status, and allow
// stepping back to CONFIRMED when nothing is received any more; purchase
// returns use it too (recomputePoStatusFromReceipts). The post path
// (qtyMayHaveDropped false): RECEIVED (and clear
// goods-in-transit) when every line is full, else PARTIAL_RECEIVED when any is.
const PO_HAS_LINES = "EXISTS (SELECT 1 FROM purchase_order_items WHERE purchaseOrderId = ?)";
const PO_HAS_SHORT_LINE =
  "EXISTS (SELECT 1 FROM purchase_order_items WHERE purchaseOrderId = ? AND COALESCE(receivedQty, 0) < COALESCE(quantity, 0))";
const PO_HAS_RECEIPT =
  "EXISTS (SELECT 1 FROM purchase_order_items WHERE purchaseOrderId = ? AND receivedQty > 0)";

/** PO states a receipt may still post against. */
export const RECEIVING_PO_STATUSES = ["CONFIRMED", "PARTIAL_RECEIVED", "RECEIVED"] as const;

export function poStatusStatements(
  db: D1Database,
  poId: string,
  qtyMayHaveDropped = false,
): D1PreparedStatement[] {
  const nowIso = new Date().toISOString();
  const today = todayYmdMY();
  if (!qtyMayHaveDropped) {
    // A cancelled / closed PO is never reopened by a receipt (a draft GRN posted after the cancel).
    const notShut = "status NOT IN ('CANCELLED','CLOSED')";
    return [
      db
        .prepare(
          `UPDATE purchase_orders SET status = 'RECEIVED', receivedDate = ?, updated_at = ?
            WHERE id = ? AND ${notShut} AND ${PO_HAS_LINES} AND NOT ${PO_HAS_SHORT_LINE}`,
        )
        .bind(today, nowIso, poId, poId, poId),
      db
        .prepare(
          `UPDATE purchase_orders SET status = 'PARTIAL_RECEIVED', updated_at = ?
            WHERE id = ? AND ${notShut} AND ${PO_HAS_SHORT_LINE} AND ${PO_HAS_RECEIPT}`,
        )
        .bind(nowIso, poId, poId, poId),
      db
        .prepare(
          `DELETE FROM goods_in_transit WHERE poId = ? AND ${PO_HAS_LINES} AND NOT ${PO_HAS_SHORT_LINE}`,
        )
        .bind(poId, poId, poId),
    ];
  }
  const receiving = `status IN (${RECEIVING_PO_STATUSES.map((s) => `'${s}'`).join(",")})`;
  return [
    db
      .prepare(
        `UPDATE purchase_orders SET status = 'RECEIVED', receivedDate = ?, updated_at = ?
          WHERE id = ? AND ${receiving} AND ${PO_HAS_LINES} AND NOT ${PO_HAS_SHORT_LINE}`,
      )
      .bind(today, nowIso, poId, poId, poId),
    db
      .prepare(
        `UPDATE purchase_orders SET status = 'PARTIAL_RECEIVED', receivedDate = NULL, updated_at = ?
          WHERE id = ? AND ${receiving} AND ${PO_HAS_SHORT_LINE} AND ${PO_HAS_RECEIPT}`,
      )
      .bind(nowIso, poId, poId, poId),
    db
      .prepare(
        `UPDATE purchase_orders SET status = 'CONFIRMED', receivedDate = NULL, updated_at = ?
          WHERE id = ? AND status IN ('RECEIVED','PARTIAL_RECEIVED') AND ${PO_HAS_SHORT_LINE} AND NOT ${PO_HAS_RECEIPT}`,
      )
      .bind(nowIso, poId, poId, poId),
  ];
}

// ---------------------------------------------------------------------------
// GRN-POSTED side effects on the parent PO(s), as statements for the caller's
// batch (T-006 R3): bump each target PO line's receivedQty through the guarded
// increment, then recompute the status of EVERY purchase order touched — a
// receipt may span several, and refreshing only the header PO would leave the
// second at CONFIRMED with its goods in the building.
// ---------------------------------------------------------------------------
export function buildPoReceiptStatements(
  db: D1Database,
  targets: Array<{ poId: string; poItemId: string; qty: number }>,
): D1PreparedStatement[] {
  const statements = poCounterIncrements(db, targets);
  for (const poId of [...new Set(targets.map((t) => t.poId))]) {
    statements.push(...poStatusStatements(db, poId));
  }
  return statements;
}
// A GRN belongs to a PO when its header names the PO OR any of its lines
// receives a line of that PO. A receipt spanning several POs carries no header
// poId (owner 2026-08-04: one GR is often made from several POs), so a lookup
// on the header alone never saw it: the PO showed no receipt, its supplier and
// lines stayed editable over posted stock, and "mark received" was refused.
// Binds the PO id twice. Run ensureGrnItemPoRef first.
export const GRN_OF_PO_SQL = "(poId = ? OR id IN (SELECT grnId FROM grn_items WHERE po_id = ?))";

// ---------------------------------------------------------------------------
// Per-line PO ownership (owner 2026-08-04: "正常都是 GR 会 generate from 好几张
// PO 的").
//
// A GRN historically belonged to ONE purchase order: `grns.poId`, with each
// line carrying `po_item_index` — a POSITION into that single PO's item list.
// Two consequences:
//
//   1. a receipt spanning several POs could not be represented at all; and
//   2. the position is only meaningful while the PO's line order is stable.
//      The existing comment already warned that a changed order routes
//      acceptedQty to the WRONG PO line.
//
// Each GRN line now records the PO line it actually receives (`po_id` +
// `po_item_id`). Both the post cascade and its reversal already ACTED on a PO
// line id — only the lookup was positional — so this replaces the lookup and
// leaves the arithmetic untouched.
//
// Legacy rows have no `po_item_id`, so the positional path stays as a fallback
// rather than requiring a backfill to be correct.
let grnItemPoRefEnsured = false;
export async function ensureGrnItemPoRef(db: D1Database): Promise<void> {
  if (grnItemPoRefEnsured) return;
  try {
    await db
      .prepare("ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS po_id TEXT")
      .run();
    await db
      .prepare("ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS po_item_id TEXT")
      .run();
    await db
      .prepare(
        "CREATE INDEX IF NOT EXISTS idx_grn_items_po_item ON grn_items(po_item_id)",
      )
      .run();
    // A PO finds a multi-PO receipt through its lines (GRN_OF_PO_SQL).
    await db
      .prepare("CREATE INDEX IF NOT EXISTS idx_grn_items_po_id ON grn_items(po_id)")
      .run();
    grnItemPoRefEnsured = true;
  } catch (err) {
    // Never block a receipt — the positional fallback still resolves.
    console.warn("[grn] po-ref self-apply:", err);
  }
}

interface GrnLinePoRef {
  poItemIndex: number | null;
  acceptedQty: number;
  poId?: string | null;
  poItemId?: string | null;
  po_id?: string | null;
  po_item_id?: string | null;
}

/**
 * Resolve every GRN line to the PO line it draws down, as (poItemId, qty).
 *
 * Explicit `po_item_id` wins. Only lines still lacking it fall back to the
 * positional lookup against the GRN's header PO — so a legacy receipt behaves
 * exactly as before, and a multi-PO receipt is expressible.
 */
async function resolveGrnLineTargets(
  db: D1Database,
  grnId: string,
  headerPoId: string | null,
  // Lines not yet in the DB (a pre-post ceiling check, HK-0096). Omitted →
  // read this GRN's stored lines, exactly as before.
  preloaded?: GrnLinePoRef[],
): Promise<Array<{ poId: string; poItemId: string; qty: number }>> {
  await ensureGrnItemPoRef(db);
  const lines =
    preloaded ??
    (
      await db
        .prepare(
          "SELECT poItemIndex, acceptedQty, po_id, po_item_id FROM grn_items WHERE grnId = ? ORDER BY id ASC",
        )
        .bind(grnId)
        .all<GrnLinePoRef>()
    ).results ??
    [];

  const out: Array<{ poId: string; poItemId: string; qty: number }> = [];
  const needPositional = lines.some(
    (l) => !((l.poItemId ?? l.po_item_id) ?? "").trim(),
  );

  let poItemsOrdered: Array<{ id: string }> = [];
  if (needPositional && headerPoId) {
    await ensurePoItemLineNo(db);
    // Same SELECT shape the rest of this file uses for PO lines — one query
    // shape in the money path is worth more than the two unused columns.
    const poRes = await db
      .prepare(
        `SELECT id, quantity, receivedQty FROM purchase_order_items WHERE purchaseOrderId = ? ${PO_ITEMS_ORDER}`,
      )
      .bind(headerPoId)
      .all<{ id: string }>();
    poItemsOrdered = poRes.results ?? [];
  }

  for (const l of lines) {
    const qty = Number(l.acceptedQty) || 0;
    if (qty <= 0) continue;
    const explicitItem = ((l.poItemId ?? l.po_item_id) ?? "").trim();
    if (explicitItem) {
      const explicitPo = ((l.poId ?? l.po_id) ?? headerPoId ?? "").trim();
      if (explicitPo) out.push({ poId: explicitPo, poItemId: explicitItem, qty });
      continue;
    }
    const idx = l.poItemIndex ?? -1;
    if (idx < 0 || idx >= poItemsOrdered.length || !headerPoId) continue;
    out.push({ poId: headerPoId, poItemId: poItemsOrdered[idx].id, qty });
  }
  return out;
}

/**
 * HK-0096 — the over-receipt ceiling, measured CUMULATIVELY.
 *
 * `purchase_order_items.receivedQty` already holds what every POSTED receipt
 * drew down, so the ceiling is (already received + this receipt) <= 110% of
 * ordered. Checking only this document let two 100-unit receipts each pass
 * "100 <= 110" against one 100-unit line. Targets are summed per PO line
 * first, so two lines of one receipt against the same PO line count together.
 * Returns the error text, or null when every line fits.
 */
export async function findOverReceipt(
  db: D1Database,
  targets: Array<{ poItemId: string; qty: number }>,
): Promise<string | null> {
  const want = new Map<string, number>();
  for (const t of targets) {
    want.set(t.poItemId, (want.get(t.poItemId) ?? 0) + (Number(t.qty) || 0));
  }
  if (want.size === 0) return null;
  const ids = [...want.keys()];
  const res = await db
    .prepare(
      `SELECT id, materialName, quantity, receivedQty FROM purchase_order_items WHERE id IN (${ids.map(() => "?").join(",")})`,
    )
    .bind(...ids)
    .all<{ id: string; materialName: string | null; quantity: number; receivedQty: number | null }>();
  for (const r of res.results ?? []) {
    const ordered = Number(r.quantity) || 0;
    const already = Number(r.receivedQty) || 0;
    const incoming = want.get(String(r.id)) ?? 0;
    if (already + incoming > ordered * 1.1 + 0.000001) {
      return `Over-receipt for ${r.materialName ?? "line"}: already received ${already} + this receipt ${incoming} exceeds 110% of ordered ${ordered}. Requires ADMIN approval.`;
    }
  }
  return null;
}

/**
 * Recompute ONE purchase order's status from its current receivedQty totals.
 * Purchase returns (T-006 R6) call it after lowering received qty, the same
 * case as a POSTED-GRN edit that lowers qty, so it uses that rule: only a PO
 * in a receiving status moves, and it steps back to CONFIRMED when nothing is
 * received any more. A CLOSED, CANCELLED or DRAFT PO is never touched.
 */
export async function recomputePoStatusFromReceipts(db: D1Database, poId: string): Promise<void> {
  await db.batch(poStatusStatements(db, poId, true));
}

/**
 * T-006 R6 — a purchase return gives its quantity back to the PO line, so a
 * GRN with a live return on its lines must not be cancelled, deleted or
 * un-posted: restorePOReceivedQtyForGRN would take the GRN's FULL accepted
 * qty off again, on top of what the return already took (PO 100, receive
 * 100, return 20, cancel → 0 instead of 20, silently). Returns the blocking
 * return's number, or null. grn_item_id is TEXT, grn_items.id BIGINT.
 */
export async function findLivePurchaseReturnOnGrn(db: D1Database, grnId: string): Promise<string | null> {
  await ensurePurchaseReturnTables(db);
  const row = await db
    .prepare(
      `SELECT pr.return_no AS "returnNo"
         FROM purchase_return_items pri
         JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
         JOIN grn_items gi ON gi.id::text = pri.grn_item_id
        WHERE gi.grnId = ? AND COALESCE(pr.status, '') <> 'CANCELLED'
        LIMIT 1`,
    )
    .bind(grnId)
    .first<{ returnNo: string }>();
  return row ? row.returnNo || "a purchase return" : null;
}

function purchaseReturnBlocks(returnNo: string) {
  return {
    success: false,
    error: `Cancel the purchase returns on this GRN first (${returnNo}).`,
  };
}

/**
 * Takes stock off the lots a receipt created: the on-hand balance falls by each
 * lot's original qty and the lot row goes. Each balance step is guarded on the
 * lot still existing, so a second batch built from the same snapshot does nothing.
 */
export function buildGrnLotReversal(
  db: D1Database,
  lots: ReadonlyArray<{ id: string; rmId: string | null; originalQty: number | null }>,
): { statements: D1PreparedStatement[]; reversedStock: { rmId: string; qty: number }[] } {
  const statements: D1PreparedStatement[] = [];
  const reversedStock: { rmId: string; qty: number }[] = [];
  for (const b of lots) {
    const qty = Number(b.originalQty) || 0;
    if (qty > 0 && b.rmId) {
      // Signed bump, the same statement shape postGRNToStock writes.
      statements.push(
        db
          .prepare("UPDATE raw_materials SET balanceQty = balanceQty + ? WHERE id = ? AND EXISTS (SELECT 1 FROM rm_batches WHERE id = ?)")
          .bind(-qty, b.rmId, b.id),
      );
      reversedStock.push({ rmId: b.rmId, qty });
    }
    statements.push(db.prepare("DELETE FROM rm_batches WHERE id = ?").bind(b.id));
  }
  return { statements, reversedStock };
}

/**
 * PO receivedQty goes back down by each target, clamped at what the PO line
 * holds. `guardGrnId` gates each step on that receipt still existing, for a
 * caller whose batch may run after a twin has already taken the receipt back.
 */
export async function buildPoReceivedDecrements(
  db: D1Database,
  targets: ReadonlyArray<{ poItemId: string; qty: number }>,
  guardGrnId?: string,
): Promise<{ statements: D1PreparedStatement[]; restored: { poItemId: string; qty: number }[] }> {
  const statements: D1PreparedStatement[] = [];
  const restored: { poItemId: string; qty: number }[] = [];
  if (targets.length === 0) return { statements, restored };

  // Current receivedQty per target line, so a re-delete / double-restore can
  // never drive a line negative.
  const ids = [...new Set(targets.map((t) => t.poItemId))];
  const ph = ids.map(() => "?").join(",");
  const curRes = await db
    .prepare(`SELECT id, receivedQty FROM purchase_order_items WHERE id IN (${ph})`)
    .bind(...ids)
    .all<{ id: string; receivedQty: number }>();
  const currentById = new Map((curRes.results ?? []).map((r) => [r.id, Number(r.receivedQty) || 0]));

  for (const t of targets) {
    const dec = clampDecrement(currentById.get(t.poItemId) ?? 0, t.qty);
    if (dec <= 0) continue;
    // The running figure, so two lines against the SAME PO line cannot each
    // clamp against the original value and over-restore between them.
    currentById.set(t.poItemId, (currentById.get(t.poItemId) ?? 0) - dec);
    statements.push(
      guardGrnId
        ? db
            .prepare("UPDATE purchase_order_items SET receivedQty = ROUND(CAST(receivedQty - ? AS NUMERIC), 6) WHERE id = ? AND EXISTS (SELECT 1 FROM grns WHERE id = ?)")
            .bind(dec, t.poItemId, guardGrnId)
        : db.prepare("UPDATE purchase_order_items SET receivedQty = ROUND(CAST(receivedQty - ? AS NUMERIC), 6) WHERE id = ?").bind(dec, t.poItemId),
    );
    restored.push({ poItemId: t.poItemId, qty: dec });
  }
  return { statements, restored };
}

async function restorePOReceivedQtyForGRN(
  db: D1Database,
  grnId: string,
): Promise<{ poId: string | null; restored: { poItemId: string; qty: number }[] }> {
  const grn = await db
    .prepare("SELECT poId FROM grns WHERE id = ?")
    .bind(grnId)
    .first<{ poId: string | null }>();

  const targets = await resolveGrnLineTargets(db, grnId, grn?.poId ?? null);
  if (targets.length === 0) return { poId: grn?.poId ?? null, restored: [] };

  const { statements, restored } = await buildPoReceivedDecrements(db, targets);
  if (statements.length > 0) {
    await db.batch(statements);
  }

  // Recompute EVERY purchase order this receipt had touched.
  const nowIso = new Date().toISOString();
  for (const poId of [...new Set(targets.map((t) => t.poId))]) {
    const afterRes = await db
      .prepare(
        "SELECT quantity, receivedQty FROM purchase_order_items WHERE purchaseOrderId = ?",
      )
      .bind(poId)
      .all<{ quantity: number; receivedQty: number }>();
    const after = afterRes.results ?? [];
    if (after.length === 0) continue;
    const allFull = after.every(
      (r) => (Number(r.receivedQty) || 0) >= (Number(r.quantity) || 0),
    );
    // Still fully received (another GRN covers it) — leave status RECEIVED.
    if (allFull) continue;
    const anyReceived = after.some((r) => (Number(r.receivedQty) || 0) > 0);
    if (anyReceived) {
      await db
        .prepare(
          "UPDATE purchase_orders SET status = 'PARTIAL_RECEIVED', receivedDate = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(nowIso, poId)
        .run();
    } else {
      // Nothing received anymore — back to CONFIRMED (the committed,
      // pre-receipt state). Only move a PO that was sitting in a received
      // status; never resurrect a CANCELLED/CLOSED/DRAFT PO.
      await db
        .prepare(
          `UPDATE purchase_orders SET status = 'CONFIRMED', receivedDate = NULL, updated_at = ?
             WHERE id = ? AND status IN ('RECEIVED','PARTIAL_RECEIVED')`,
        )
        .bind(nowIso, poId)
        .run();
    }
  }
  return { poId: grn?.poId ?? null, restored };
}

// GET /api/grn — list all GRNs (optional ?poId=&supplierId= filters)
app.get("/", async (c) => {
  // RBAC gate (P3.3-followup) — grn:read.
  const denied = await requirePermission(c, "grn", "read");
  if (denied) return denied;
  // Opening the list is enough to widen the unit-price column — the schema fix
  // must not wait for somebody to save a document. Cheap after the first time.
  await ensureUnitPricePrecision(c.var.DB);
  const poId = c.req.query("poId");
  const supplierId = c.req.query("supplierId");
  const clauses: string[] = [];
  const binds: unknown[] = [];
  if (poId) {
    clauses.push("poId = ?");
    binds.push(poId);
  }
  if (supplierId) {
    clauses.push("supplierId = ?");
    binds.push(supplierId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

  // Opt-in pagination (mirrors purchase-orders / sales-orders). ?page&limit
  // applies SQL LIMIT/OFFSET over the SAME where-clause + returns { total,
  // page, limit }. Omitting both keeps the full-list behavior the list page
  // falls back to whenever a filter/search is active — so a search always sees
  // EVERY GRN, never just the current page. 2026-08-01.
  const pageParam = c.req.query("page");
  const limitParam = c.req.query("limit");
  const paginate = pageParam !== undefined || limitParam !== undefined;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(limitParam ?? "50", 10) || 50));

  let total: number | undefined;
  if (paginate) {
    const cnt = await c.var.DB
      .prepare(`SELECT COUNT(*) AS n FROM grns ${where}`)
      .bind(...binds)
      .first<{ n: number }>();
    total = Number(cnt?.n ?? 0);
  }

  const grnsSql = paginate
    ? `SELECT * FROM grns ${where} ORDER BY grnNumber DESC, id DESC LIMIT ? OFFSET ?`
    : `SELECT * FROM grns ${where} ORDER BY grnNumber DESC, id DESC`;
  const grnsRes = await c.var.DB
    .prepare(grnsSql)
    .bind(...(paginate ? [...binds, limit, (page - 1) * limit] : binds))
    .all<GRNRow>();
  const grnRows = grnsRes.results ?? [];
  // Scope grn_items to just the GRNs we return — the old `SELECT * FROM
  // grn_items` loaded the ENTIRE (forever-growing) items table on every list
  // render. Postgres rejects "IN ()", so guard the empty case.
  const grnIds = grnRows.map((g) => g.id);
  const itemsRes = grnIds.length
    ? await c.var.DB
        .prepare(
          `SELECT * FROM grn_items WHERE grnId IN (${grnIds.map(() => "?").join(", ")})`,
        )
        .bind(...grnIds)
        .all<GRNItemRow>()
    : { results: [] as GRNItemRow[] };
  // Bucket the items by grnId ONCE (was O(GRNs×items): rowToGRN re-filtered
  // the whole items array for every GRN). Byte-identical — rowToGRN still
  // filters and sorts by poItemIndex, now over the pre-scoped bucket;
  // `.filter()` copies before `.sort()`, so the bucket is never reordered.
  //
  // Measured on prod 2026-08-13: 37 GRNs × 45 items = 1,665 comparisons,
  // 0.1 ms. Cheap today; fixed because this list has no LIMIT unless the caller
  // opts into ?page, so the cost is ~1.2·N² in GRN count and grows with
  // receiving forever — the same reason the items fetch above was narrowed.
  const itemsByGrnId = new Map<string, GRNItemRow[]>();
  for (const it of itemsRes.results ?? []) {
    const arr = itemsByGrnId.get(it.grnId);
    if (arr) arr.push(it);
    else itemsByGrnId.set(it.grnId, [it]);
  }
  const data = grnRows.map((g) => rowToGRN(g, itemsByGrnId.get(g.id) ?? []));
  await fillGrnSupplierSku(c.var.DB, data);
  await fillGrnLinePoNumbers(c.var.DB, data);
  return c.json(
    paginate
      ? { success: true, data, total, page, limit }
      : { success: true, data },
  );
});

// GET /api/grn/stats — whole-dataset GRN header rows (NO line items) so the
// list page's summary widgets (Total / Draft / Confirmed counts + arrival-state
// tallies) stay whole-dataset even when the grid shows one paginated page.
// rowToGRN reads status/arrival off the row, so an items-less map is correct +
// cheap. Registered before /:id. 2026-08-01.
app.get("/stats", async (c) => {
  const denied = await requirePermission(c, "grn", "read");
  if (denied) return denied;
  const grnsRes = await c.var.DB
    .prepare("SELECT * FROM grns ORDER BY grnNumber DESC")
    .all<GRNRow>();
  const rows = (grnsRes.results ?? []).map((g) => rowToGRN(g, []));
  return c.json({ success: true, data: rows, total: rows.length });
});

// POST /api/grn — create a GRN.
//
// Two modes:
//   PO mode   — body.poId present; derives line fields from the PO.
//   Manual    — body.supplierId present (no poId); client supplies all line
//               fields. poId / poNumber / po_item_index stored as null.
//
// Guard: items must be non-empty AND (poId OR supplierId) must be present.
//
// arrival_state defaults:
//   Manual (no poId) → ARRIVED  (goods already physically in hand)
//   PO-linked        → NOT_ARRIVED (shipment yet to depart / arrive)
//   Caller can override by passing arrival_state in the body.
//
// No-Draft create status (owner ruling 2026-06-21): a manual GRN is a REAL
// document, not a throwaway draft. The create status is derived from how the
// goods arrived — NOT defaulted to DRAFT:
//   • OCR / scan (body.ocrUsed === true, or body.status === 'DRAFT') → DRAFT.
//     The scanned receipt is parked for operator review, like a scanned SO.
//   • Goods already ARRIVED (local / walk-in: arrival_state === 'ARRIVED') →
//     POSTED. Stock goes in immediately via postGRNToStock + the receivedQty
//     cascade, exactly as the PUT DRAFT→POSTED path does. The arrival gate is
//     satisfied (ARRIVED), so this is the same committed boundary, run at
//     create time.
//   • Import still in transit (arrival_state !== 'ARRIVED') → DRAFT at the
//     document level, BUT the meaningful pre-arrival state is the arrival
//     pipeline (Planning → In Transit → At Customs → Arrived). It is NOT
//     posted to stock now; it posts later when the operator advances arrival to
//     ARRIVED and posts (the existing arrival-gated flow). We never create a
//     committed (CONFIRMED/POSTED) status before goods have ARRIVED — that
//     would bypass the arrival gate the PUT enforces.
app.post("/", idempotent(), async (c) => {
  // RBAC gate (P3.3-followup) — grn:create.
  const denied = await requirePermission(c, "grn", "create");
  if (denied) return denied;

  // Ensure arrival-pipeline columns exist before any INSERT
  await ensureGrnMigrations(c.var.DB);

  try {
    const body = await c.req.json();
    const few = fewTrips(c.var.DB);
    const {
      poId,
      supplierId: bodySupplierId,
      supplierName: bodySupplierName,
      items,
      receivedBy,
      notes,
      qcStatus,
    } = body;

    if (!Array.isArray(items) || items.length === 0) {
      return c.json({ success: false, error: "items are required" }, 400);
    }
    if (!poId && !bodySupplierId) {
      return c.json(
        {
          success: false,
          error: "Provide either a purchase order (poId) or a supplier (supplierId)",
        },
        400,
      );
    }

    const grnId = genGrnId();
    const receiveDate =
      body.receiveDate || todayYmdMY();
    const finalQcStatus = (qcStatus as string) || "PENDING";

    // Arrival state: caller may override; otherwise apply the default rule.
    // Manual receipt (no poId) → goods in hand → ARRIVED.
    // PO-linked (imported/shipped) → NOT_ARRIVED.
    const defaultArrivalState: ArrivalState = poId ? "NOT_ARRIVED" : "ARRIVED";
    const initialArrivalState: ArrivalState =
      (body.arrival_state as ArrivalState) ?? defaultArrivalState;

    // Validate caller-supplied arrival_state is a known value
    if (!Object.prototype.hasOwnProperty.call(VALID_ARRIVAL_TRANSITIONS, initialArrivalState)) {
      return c.json(
        { success: false, error: `Invalid arrival_state: ${initialArrivalState}` },
        400,
      );
    }

    // ── No-Draft create status (owner 2026-06-21) ────────────────────────────
    // Derive the create status from how the goods arrived (see handler header):
    //   OCR/scan         → DRAFT (parked for review)
    //   arrived in hand  → POSTED (stock in now; arrival gate already passes)
    //   import in transit→ DRAFT (document slot; tracked by the arrival pipeline,
    //                      posts to stock only once arrival reaches ARRIVED)
    // A caller may force DRAFT explicitly (body.status === 'DRAFT'); any other
    // body.status is ignored here — committing is the PUT's arrival-gated job,
    // never something the create endpoint does ahead of ARRIVED.
    const ocrUsed =
      body.ocrUsed === true || (body.status as string) === "DRAFT";
    const initialStatus: "DRAFT" | "POSTED" =
      !ocrUsed && initialArrivalState === "ARRIVED" ? "POSTED" : "DRAFT";

    let grnPoId: string | null = null;
    let grnPoNumber: string | null = null;
    /** Our code on the order line of each receipt line, for the supplier list. */
    let orderedCodes: string[] = [];
    let grnSupplierId: string | null = null;
    let grnSupplierName: string | null = null;
    let grnItems: Array<{
      poItemIndex: number | null;
      // The PO LINE this receipt line draws down. A receipt may span several
      // purchase orders, so ownership lives on the line, not on grns.poId.
      poId: string | null;
      poItemId: string | null;
      materialCode: string;
      materialName: string;
      orderedQty: number;
      receivedQty: number;
      acceptedQty: number;
      rejectedQty: number;
      rejectionReason: string | null;
      unitPrice: number;
    }>;

    // Per-document purchase company — resolved later in this handler. We need
    // it before the INSERT runs; defaults to HOOKKA if everything in the chain
    // (body → PO → supplier) comes back empty.
    let purchaseOrgCode: string =
      typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
        ? body.purchaseOrgCode.trim()
        : "";

    if (poId) {
      // ── PO mode ─────────────────────────────────────────────────────────
      // poItemIndex is a position: read it against the same PO_ITEMS_ORDER the
      // PO GET uses (BUG-2026-11-30-681). line_no is self-applied.
      await ensurePoItemLineNo(c.var.DB);
      // A receipt may span SEVERAL purchase orders, so a line's own `poId` —
      // not the header — decides which order it draws down. Load the lines for
      // every PO named, and resolve each line by its `poItemId` where it has
      // one. Reading `poItems[poItemIndex]` off the HEADER PO (as this did)
      // gives a second-PO line whatever happens to sit at that index on the
      // first order: wrong material, wrong ordered qty, wrong price, and an
      // over-receipt guard checking a quantity from a different PO entirely.
      const extraPoIds = [
        ...new Set(
          (items as Array<{ poId?: string | null }>)
            .map((i) => (i.poId ?? "").trim())
            .filter((v) => v && v !== poId),
        ),
      ];
      const allPoIds = [poId, ...extraPoIds];
      const [po, poItemsRes, shut] = await Promise.all([
        few.prepare(
          "SELECT id, poNo, supplierId, supplierName, purchase_org_code FROM purchase_orders WHERE id = ?",
        )
          .bind(poId)
          .first<PurchaseOrderRow & { purchase_org_code?: string | null; purchaseOrgCode?: string | null }>(),
        few.prepare(
          `SELECT * FROM purchase_order_items WHERE purchaseOrderId = ? ${PO_ITEMS_ORDER}`,
        )
          .bind(poId)
          .all<PurchaseOrderItemRow>(),
        few.prepare(
          `SELECT poNo, status FROM purchase_orders WHERE id IN (${allPoIds.map(() => "?").join(",")}) AND status IN ('DRAFT','CANCELLED','CLOSED')`,
        )
          .bind(...allPoIds)
          .all<{ poNo: string; status: string }>(),
      ]);
      if (!po) {
        return c.json({ success: false, error: "Purchase order not found" }, 404);
      }

      const poItems = poItemsRes.results ?? [];

      // A receipt must not reopen a PO that was never sent or has been ended:
      // posting it would flip a CANCELLED / CLOSED PO back to RECEIVED.
      // RECEIVED stays allowed (the 110% over-receipt tolerance).
      if ((shut.results ?? []).length > 0) {
        const list = (shut.results ?? []).map((r) => `${r.poNo} (${r.status})`).join(", ");
        return c.json(
          { success: false, error: `Goods cannot be received against ${list}. Only a submitted, confirmed or part-received PO can be received.` },
          409,
        );
      }
      const itemsByPo = new Map<string, PurchaseOrderItemRow[]>([[poId, poItems]]);
      const poItemById = new Map<string, PurchaseOrderItemRow>();
      for (const r of poItems) poItemById.set(String(r.id), r);
      if (extraPoIds.length > 0) {
        // One GRN has one supplier — a line pointing at another supplier's
        // order is a mis-link, and receiving it would credit the wrong party.
        const others = await few.prepare(
          `SELECT id, supplierId FROM purchase_orders WHERE id IN (${extraPoIds.map(() => "?").join(",")})`,
        )
          .bind(...extraPoIds)
          .all<{ id: string; supplierId: string }>();
        const foundIds = new Set((others.results ?? []).map((r) => String(r.id)));
        const missing = extraPoIds.filter((id) => !foundIds.has(id));
        if (missing.length > 0) {
          return c.json(
            { success: false, error: `Purchase order not found: ${missing.join(", ")}` },
            404,
          );
        }
        const wrongSupplier = (others.results ?? []).filter(
          (r) => String(r.supplierId) !== String(po.supplierId),
        );
        if (wrongSupplier.length > 0) {
          return c.json(
            {
              success: false,
              error: "All purchase orders on one GRN must belong to the same supplier",
            },
            400,
          );
        }
        const extraItems = await few.prepare(
          `SELECT * FROM purchase_order_items WHERE purchaseOrderId IN (${extraPoIds.map(() => "?").join(",")}) ${PO_ITEMS_ORDER}`,
        )
          .bind(...extraPoIds)
          .all<PurchaseOrderItemRow>();
        for (const r of extraItems.results ?? []) {
          const owner = String(
            (r as { purchaseOrderId?: string }).purchaseOrderId ?? "",
          );
          const arr = itemsByPo.get(owner) ?? [];
          arr.push(r);
          itemsByPo.set(owner, arr);
          poItemById.set(String(r.id), r);
        }
      }

      /** The PO line a receipt line draws down — by id, else by index on ITS own PO. */
      const resolvePoItem = (item: {
        poItemIndex?: number | null;
        poId?: string | null;
        poItemId?: string | null;
      }): PurchaseOrderItemRow | undefined => {
        const byId = (item.poItemId ?? "").trim();
        if (byId) {
          const hit = poItemById.get(byId);
          if (hit) return hit;
        }
        const owner = (item.poId ?? "").trim() || poId;
        const list = itemsByPo.get(owner) ?? [];
        const idx = item.poItemIndex;
        return typeof idx === "number" && idx >= 0 ? list[idx] : undefined;
      };

      // Over-receipt validation (110% tolerance), cumulative (HK-0096)
      const receiptTargets: Array<{ poItemId: string; qty: number }> = [];
      for (const item of items as Array<{
        poItemIndex: number;
        poId?: string | null;
        poItemId?: string | null;
        receivedQty: number;
      }>) {
        const poItem = resolvePoItem(item);
        if (poItem) receiptTargets.push({ poItemId: String(poItem.id), qty: item.receivedQty });
      }
      const overReceipt = await findOverReceipt(few, receiptTargets);
      if (overReceipt) {
        return c.json({ success: false, error: overReceipt }, 400);
      }

      // Rows come back from Postgres as `materialCode`, whatever their type says.
      orderedCodes = (items as Parameters<typeof resolvePoItem>[0][]).map((item) => {
        const hit = resolvePoItem(item) as (PurchaseOrderItemRow & { materialCode?: string | null }) | undefined;
        return hit?.materialCode ?? hit?.material_code ?? "";
      });
      grnPoId = po.id;
      grnPoNumber = po.poNo;
      grnSupplierId = po.supplierId;
      grnSupplierName = po.supplierName ?? "";

      // Inherit purchase company from the source PO when body didn't set it.
      if (!purchaseOrgCode) {
        const poOrg =
          (po as { purchaseOrgCode?: string | null }).purchaseOrgCode ??
          (po as { purchase_org_code?: string | null }).purchase_org_code ??
          null;
        if (poOrg && String(poOrg).trim()) purchaseOrgCode = String(poOrg).trim();
      }

      grnItems = (
        items as Array<{
          poItemIndex: number;
          poId?: string | null;
          poItemId?: string | null;
          receivedQty: number;
          acceptedQty: number;
          rejectedQty: number;
          rejectionReason: string | null;
        }>
      ).map((item) => {
        const poItem = resolvePoItem(item);
        return {
          poItemIndex: item.poItemIndex,
          // Prefer what the caller named; fall back to the header PO line at
          // this index so an older client still writes a resolvable row.
          poId: (item.poId ?? "").trim() || grnPoId,
          // The line actually resolved wins: a stale client id that fell back to
          // the index must not be saved beside another line's material.
          poItemId: poItem?.id ?? ((item.poItemId ?? "").trim() || null),
          materialCode: (poItem as { materialCode?: string | null } | undefined)?.materialCode || poItem?.supplierSKU || "",
          materialName: poItem?.materialName ?? "",
          orderedQty: poItem?.quantity ?? 0,
          receivedQty: item.receivedQty,
          acceptedQty: item.acceptedQty,
          rejectedQty: item.rejectedQty ?? 0, // the AI connector sends none
          rejectionReason: item.rejectionReason || null,
          unitPrice: poItem?.unitPriceSen ?? 0,
        };
      });
    } else {
      // ── Manual mode — no PO ──────────────────────────────────────────────
      grnPoId = null;
      grnPoNumber = null;
      grnSupplierId = String(bodySupplierId);
      grnSupplierName = String(bodySupplierName ?? "");

      grnItems = (
        items as Array<{
          materialName: string;
          materialCode?: string | null;
          receivedQty: number;
          acceptedQty: number;
          rejectedQty: number;
          rejectionReason?: string | null;
          unitPriceSen?: number | null;
        }>
      ).map((item) => ({
        // Manual receipt — no purchase order behind it, so nothing to draw down.
        poItemIndex: null,
        poId: null,
        poItemId: null,
        materialCode: item.materialCode ?? "",
        materialName: item.materialName ?? "",
        // orderedQty has no PO reference — mirror receivedQty so it reads sensibly
        orderedQty: item.receivedQty,
        receivedQty: item.receivedQty,
        acceptedQty: item.acceptedQty,
        rejectedQty: item.rejectedQty ?? 0, // the AI connector sends none
        rejectionReason: item.rejectionReason || null,
        unitPrice: item.unitPriceSen ?? 0,
      }));
    }

    // Rounded to whole sen: unit prices may now carry sub-sen precision (a
    // rate), but this is the GRN's own money total (an amount), and an amount
    // lands on whole sen. Summing first and rounding once keeps it equal to
    // the supplier's arithmetic rather than to the sum of rounded lines.
    const totalAmount = Math.round(
      grnItems.reduce((sum, i) => sum + i.acceptedQty * i.unitPrice, 0),
    );

    // Final fall-through for purchase company: if body and source PO didn't
    // resolve it, try the supplier; finally default to HOOKKA. Never null.
    if (!purchaseOrgCode && grnSupplierId) {
      const sup = await few.prepare(
        "SELECT purchaseOrgCode FROM suppliers WHERE id = ?",
      )
        .bind(grnSupplierId)
        .first<{ purchaseOrgCode?: string | null; purchase_org_code?: string | null }>();
      const supOrg = sup?.purchaseOrgCode ?? sup?.purchase_org_code ?? null;
      if (supOrg && String(supOrg).trim()) purchaseOrgCode = String(supOrg).trim();
    }
    if (!purchaseOrgCode) purchaseOrgCode = "HOOKKA";

    // Judged on the resolved supplier: a PO-linked body names none, the PO does.
    const supplierDoNo = sentSupplierDoNo(body.supplier_do_no, body.supplierDoNo) ?? null;
    const receiveAnyway = body.receiveAnyway === true;
    const sameDo = () => receiptsOfSupplierDo(freshReads(c.var.DB), grnSupplierId, supplierDoNo);
    if (supplierDoNo && !receiveAnyway) {
      const dups = await sameDo();
      if (dups.length) return c.json(supplierDoReply(supplierDoNo, dups, false), 409);
    }
    const readNextGrnNumber = () => generateGrnNumber(c.var.DB);
    let grnNumber = await readNextGrnNumber();

    const insertGrn = (no: string) =>
      few.prepare(
        `INSERT INTO grns (id, grnNumber, poId, poNumber, supplierId,
           supplierName, receiveDate, receivedBy, totalAmount, qcStatus,
           status, notes,
           arrival_state, shipping_method, carrier_name, tracking_number,
           container_number, expected_arrival, shipped_date, actual_arrival,
           customs_status, customs_clearance_date,
           shipping_cost_sen, customs_duty_sen, exchange_rate, currency,
           landed_cost_sen, supplier_do_no, purchase_org_code, posted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        grnId,
        no,
        grnPoId,
        grnPoNumber,
        grnSupplierId,
        grnSupplierName,
        receiveDate,
        receivedBy || "",
        totalAmount,
        finalQcStatus,
        initialStatus,
        notes || "",
        // arrival pipeline
        initialArrivalState,
        body.shipping_method ?? null,
        body.carrier_name ?? null,
        body.tracking_number ?? null,
        body.container_number ?? null,
        body.expected_arrival ?? null,
        body.shipped_date ?? null,
        body.actual_arrival ?? null,
        body.customs_status ?? null,
        body.customs_clearance_date ?? null,
        body.shipping_cost_sen ?? 0,
        body.customs_duty_sen ?? 0,
        body.exchange_rate ?? null,
        body.currency ?? null,
        body.landed_cost_sen ?? 0,
        supplierDoNo,
        purchaseOrgCode,
        COMMITTED_STATUSES.has(initialStatus) ? new Date().toISOString() : null,
      );
    // One statement for all lines: grn_items ids follow the order of the rows.
    const itemRows = grnItems.map((item) => [
      grnId,
      item.poItemIndex,
      item.poId ?? null,
      item.poItemId ?? null,
      item.materialCode,
      item.materialName,
      item.orderedQty,
      item.receivedQty,
      item.acceptedQty,
      item.rejectedQty,
      item.rejectionReason,
      item.unitPrice,
    ]);
    const insertItems = () =>
      few
        .prepare(
          `INSERT INTO grn_items (grnId, poItemIndex, po_id, po_item_id, materialCode, materialName,
             orderedQty, receivedQty, acceptedQty, rejectedQty,
             rejectionReason, unitPrice)
           VALUES ${tuples(itemRows)}`,
        )
        .bind(...itemRows.flat());

    // ── Post to stock on a born-POSTED (arrived) GRN ─────────────────────────
    // Local / arrived goods are committed in the SAME batch as the receipt
    // itself (T-006 R3): rm_batches/cost_ledger/balanceQty, the guarded PO
    // counter bump and the PO status. Run as three batches, a failure after the
    // first left a POSTED receipt with no stock and an untouched PO, and the
    // client's retry made a second GRN. Import-in-transit / OCR GRNs land as
    // DRAFT and post later via the arrival-gated PUT. grnItems is in insertion
    // = grn_items id order, which is the order the batch ids are keyed on.
    let postSummary:
      | { batchesCreated: number; ledgerEntries: number; unresolvedLines: unknown[] }
      | undefined;
    // The stock rows quote the GRN number, so the whole batch is built per number.
    const saveReceipt = async (no: string) => {
      const statements: D1PreparedStatement[] = [insertGrn(no), insertItems()];
      if (initialStatus === "POSTED") {
        const stock = await buildGRNStockStatements(
          few,
          { id: grnId, grnNumber: no, receiveDate },
          grnItems,
        );
        statements.push(...stock.statements);
        postSummary = {
          batchesCreated: stock.batchesCreated,
          ledgerEntries: stock.ledgerEntries,
          unresolvedLines: stock.unresolvedLines,
        };
        const targets = await resolveGrnLineTargets(few, grnId, grnPoId, grnItems);
        statements.push(...buildPoReceiptStatements(few, targets));
      }
      return joinedBatch(few, statements);
    };

    // Set when two saves of the same supplier DO met on one GRN number: the
    // other one won, so this one is answered with the warning, not renumbered.
    let metTwin: SupplierDoReceipt[] = [];
    try {
      ({ no: grnNumber } = await saveWithNumber(grnNumber, readNextGrnNumber, saveReceipt, async () => {
        if (!receiveAnyway) metTwin = await sameDo();
        return metTwin.length > 0;
      }));
    } catch (e) {
      if (supplierDoNo && metTwin.length) return c.json(supplierDoReply(supplierDoNo, metTwin, false), 409);
      if (isPoOverReceiptRace(e)) {
        return c.json({ success: false, error: PO_OVER_RECEIPT_RACE_ERROR }, 409);
      }
      throw e;
    }

    // Remember what this receipt just proved: supplier wording ↔ internal code.
    // Until now that pairing was discarded, so the same supplier document was
    // re-picked by hand every time it arrived (owner 2026-08-04).
    //
    // Read off the REQUEST rather than the mapped rows: the scanner marks a
    // line whose code came from its weakest tier — text matched against the
    // whole catalogue, with no PO line and no history behind it. Those may fill
    // the field but must not teach a binding, because a binding resolves
    // silently forever and would turn a visible guess into an invisible one.
    const unverifiedCodes = new Set(
      (Array.isArray(items) ? items : [])
        .filter((i) => (i as { unverifiedMatch?: boolean })?.unverifiedMatch === true)
        .map((i) => String((i as { materialCode?: string }).materialCode ?? "").trim().toUpperCase())
        .filter(Boolean),
    );
    // No price: a receipt says what came, not what it costs.
    const sent = items as Array<{ materialCode?: string | null; supplierSku?: string | null; supplierDescription?: string | null }>;
    const { learned } = await learnSupplierBindings(
      c.var.DB,
      grnSupplierId,
      grnItems.map((line, i) => {
        const itemCode = orderedCodes[i] || line.materialCode || "";
        const code = itemCode.trim().toUpperCase();
        const sentCode = String(sent[i]?.materialCode ?? "").trim().toUpperCase();
        return {
          materialCode: itemCode,
          supplierSku: sent[i]?.supplierSku ?? null,
          supplierDescription: sent[i]?.supplierDescription || line.materialName,
          // The order line decides the item received; a wording read for another item says nothing about it.
          learnable: !unverifiedCodes.has(code) && (!sentCode || sentCode === code),
        };
      }),
      { orgId: getOrgId(c), document: grnNumber },
    );

    // The receipt is committed from here on. A failed read-back must not turn
    // into a 500, because a 500 invites a retry and a retry is a second GRN.
    const created = await fetchGRN(c.var.DB, grnId).catch(() => null);
    if (!created) {
      return c.json({ success: true, data: { id: grnId, grnNumber }, costing: postSummary }, 201);
    }
    // Audit emit (P3.4) — GRN create. Snapshot the after-state for the journal.
    await emitAudit(c, {
      resource: "grn",
      resourceId: grnId,
      action: "create",
      after: learned.length ? { ...created, supplierCodesLearned: learned } : created,
    });
    return c.json({ success: true, data: created, costing: postSummary }, 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/grn] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error creating GRN" }, 500);
  }
});

// GET /api/grn/supplier-do-check?supplierId&no — the receipts already carrying a
// supplier's DO number, so the AI connector can say so before its draft is
// confirmed. Registered before /:id.
app.get("/supplier-do-check", async (c) => {
  const denied = await requirePermission(c, "grn", "read");
  if (denied) return denied;
  await ensureGrnMigrations(c.var.DB);
  const no = (c.req.query("no") ?? "").trim();
  const duplicates = await receiptsOfSupplierDo(c.var.DB, c.req.query("supplierId") ?? null, no);
  return c.json({ success: true, data: { duplicates, warning: duplicates.length ? supplierDoSentence(no, duplicates) : null } });
});

// GET /api/grn/:id — single GRN + items
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "grn", "read");
  if (denied) return denied;
  const grn = await fetchGRN(c.var.DB, c.req.param("id"));
  if (!grn) {
    return c.json({ success: false, error: "GRN not found" }, 404);
  }
  await fillGrnSupplierSku(c.var.DB, [grn]);
  await fillGrnLinePoNumbers(c.var.DB, [grn]);
  return c.json({ success: true, data: grn });
});

// PUT /api/grn/:id — update status/qc/items; post to stock on DRAFT → committed
//
// Arrival gate: if body.status is moving into CONFIRMED or POSTED, and
// arrival_state is NOT 'ARRIVED', the request is rejected 409 with a clear
// message. The arrival_state must be advanced first via PUT /api/grn/:id/arrival.
app.put("/:id", async (c) => {
  // RBAC gate (P3.3-followup) — grn:update covers status / item edits.
  // The 0045 seed only has read/create/update/delete for grn (no separate
  // post/commit action), so reuse update for the DRAFT → POSTED flip.
  const denied = await requirePermission(c, "grn", "update");
  if (denied) return denied;

  // Ensure arrival-pipeline columns exist before any UPDATE
  await ensureGrnMigrations(c.var.DB);

  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM grns WHERE id = ?",
    )
      .bind(id)
      .first<GRNRow>();
    if (!existing) {
      return c.json({ success: false, error: "GRN not found" }, 404);
    }
    const body = await c.req.json();
    const prevStatus = existing.status ?? "DRAFT";
    // Read only for the history, so a failure here never stops the save: null = lines left out.
    const linesBefore = body.items === undefined ? null
      : await c.var.DB.prepare("SELECT * FROM grn_items WHERE grnId = ?")
          .bind(id).all<GRNItemRow>().then((r) => r.results ?? [], () => null);

    const newQcStatus = (body.qcStatus as string) ?? existing.qcStatus ?? "PENDING";
    const newStatus = (body.status as string) ?? existing.status ?? "DRAFT";
    const newNotes =
      body.notes !== undefined ? String(body.notes) : (existing.notes ?? "");
    const newReceivedBy =
      body.receivedBy !== undefined
        ? String(body.receivedBy)
        : (existing.receivedBy ?? "");
    // Supplier DO No. — only overwrite when present in the body; trimmed, empty
    // → null. Read existing dual-keyed (toCamel folds the snake_case column).
    const existingSupplierDoNo =
      (existing as GRNRow).supplierDoNo ?? existing.supplier_do_no ?? null;
    const sentDoNo = sentSupplierDoNo(body.supplier_do_no, body.supplierDoNo);
    const newSupplierDoNo = sentDoNo !== undefined ? sentDoNo : existingSupplierDoNo;
    // Purchase company override — keep existing value unless body provides a
    // non-empty string; never null (HOOKKA fallback applied below).
    const existingOrgCode =
      (existing as GRNRow).purchaseOrgCode ?? existing.purchase_org_code ?? "HOOKKA";
    const newPurchaseOrgCode =
      typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
        ? body.purchaseOrgCode.trim()
        : existingOrgCode || "HOOKKA";

    // ── A CANCELLED receipt is a historical record ───────────────────────
    // Cancelling already reversed the stock and handed the PO line back, so
    // nothing may be edited or resurrected through this PUT — an un-cancel
    // would re-consume the PO line without re-posting the stock. Checked
    // BEFORE the items branch, whose pre-commit path would otherwise happily
    // rewrite the lines of a cancelled document.
    if (prevStatus === "CANCELLED") {
      return c.json(
        {
          success: false,
          error: `This goods receipt is CANCELLED — its stock has been reversed and the PO quantity released. Create a new receipt instead of editing this one.`,
        },
        409,
      );
    }

    // A changed number is warned like a new receipt's; an untouched one is not re-judged.
    if (sentDoNo && body.receiveAnyway !== true && supplierDoKey(sentDoNo) !== supplierDoKey(existingSupplierDoNo)) {
      const dups = await receiptsOfSupplierDo(freshReads(c.var.DB), existing.supplierId, sentDoNo, id);
      if (dups.length) return c.json(supplierDoReply(sentDoNo, dups, true), 409);
    }

    // ── Un-posting is not a status flip; it is Cancel Receipt ────────────
    // Owner ruling 2026-06-21 (option A): a bare status change must not take a
    // GRN out of POSTED — that would free the PO line while the stock stays,
    // a double-count hole. The escape hatch is the dedicated
    // POST /:id/cancel below, which reverses stock and restores the PO in one
    // guarded transaction. This 409 now points at it instead of at a manual
    // stock adjustment.
    if (prevStatus === "POSTED" && newStatus !== "POSTED") {
      return c.json(
        {
          success: false,
          error: "This GRN is already received into stock — its status can't be changed here. Use Cancel Receipt, which reverses the posted stock and releases the PO quantity.",
        },
        409,
      );
    }
    // CONFIRMED is committed too: leaving it restores the PO's receivedQty.
    if (COMMITTED_STATUSES.has(prevStatus) && !COMMITTED_STATUSES.has(newStatus)) {
      const ret = await findLivePurchaseReturnOnGrn(c.var.DB, id);
      if (ret) return c.json(purchaseReturnBlocks(ret), 409);
    }

    // ── Arrival gate on post-to-stock ────────────────────────────────────
    // Crossing into a committed status requires goods to have physically
    // arrived. This is checked against the effective arrival_state (column
    // value or the legacy-default fallback).
    const effectiveArrivalState = deriveArrivalState(existing);
    if (
      COMMITTED_STATUSES.has(newStatus) &&
      !COMMITTED_STATUSES.has(prevStatus) &&
      effectiveArrivalState !== "ARRIVED"
    ) {
      return c.json(
        {
          success: false,
          error: `Goods not yet marked arrived (current arrival state: ${effectiveArrivalState}). Advance arrival_state to ARRIVED before posting to stock.`,
        },
        409,
      );
    }

    const statements: D1PreparedStatement[] = [];
    let totalAmount = existing.totalAmount;
    // Compensating-stock summary for a POSTED-GRN qty edit (set below).
    let editAdjustSummary:
      | { lineDeltas: { lineIdx: number; delta: number }[]; unresolved: { materialCode: string; materialName: string }[] }
      | undefined;
    // The DRAFT lines this PUT rewrites, in insertion (= new id) order — what
    // a DRAFT → POSTED flip in the same request posts to stock.
    let replacedLines: Array<GrnLinePoRef & {
      materialCode: string;
      materialName: string;
      unitPrice: number;
    }> | undefined;

    // Replace items if provided; recompute totalAmount
    if (body.items) {
      if (COMMITTED_STATUSES.has(prevStatus)) {
        // ── POSTED / CONFIRMED line edit (owner ruling 2026-06-22) ──────────
        // A committed GRN already wrote rm_batches + cost_ledger +
        // raw_materials.balanceQty. The owner wants accepted-qty corrections
        // with stock + cost FOLLOWING the change, not a hard lock. We match the
        // incoming lines to the existing grn_items by line id (see HK-0108
        // below; lineIdx stays the ORDER BY id index postGRNToStock uses for
        // its batch ids), compute each
        // line's accepted-qty delta, BLOCK any line whose new qty drops below
        // what a PI already invoiced, then post the compensating movement for
        // the delta via the SAME helpers the post path uses. We do NOT touch
        // invoiced_qty (PI-owned) and we keep status POSTED (no un-post).
        //
        // Only accepted qty (and the harmless display fields) move; we ignore
        // any attempt to change grn↔PO line keying on a committed GRN.
        const existingItemsRes = await c.var.DB
          .prepare("SELECT * FROM grn_items WHERE grnId = ? ORDER BY id ASC")
          .bind(id)
          .all<GRNItemRow & GrnLinePoRef>();
        const existingItems = existingItemsRes.results ?? [];
        // The downstream-PI lock is PER LINE (owner: "这种转换不是整张单锁死的").
        // Billing one line of a ten-line receipt used to freeze the whole
        // document; now only the invoiced lines are frozen — enforced inside
        // the per-line loop by checkGrnLineQtyEdit. The only document-level
        // refusal left is the degenerate case where EVERY line is invoiced,
        // where there is nothing correctable at all and a single clear message
        // beats N per-line ones.
        if (isGrnFullyLockedByDownstreamPi(existingItems)) {
          return c.json(
            { success: false, error: grnLockedByDownstreamPiError() + (await draftHold(c.var.DB, { grnItemIds: existingItems.map((i) => String(i.id)) }, null)) },
            409,
          );
        }
        const rawItems: Array<Record<string, unknown>> = body.items;
        if (rawItems.length !== existingItems.length) {
          return c.json(
            {
              success: false,
              error:
                "A received GRN's lines can't be added or removed — only the accepted quantity on an existing line can be corrected. Reverse the receipt to restructure it.",
            },
            409,
          );
        }

        // HK-0108: pair each incoming line with its stored row by the line `id`
        // the screen sends — never by position. The screen lists lines in GET
        // order (poItemIndex), this loop walks id order, and on a multi-PO
        // receipt the two differ: screen line 1 was saved onto stored line 2,
        // moving stock, cost and the PO counter on the wrong line. A client
        // that sends no ids is paired in GET order, as the DRAFT path does.
        const getOrder = [...existingItems].sort(
          (a, b) => (a.poItemIndex ?? 0) - (b.poItemIndex ?? 0),
        );
        const incomingByRow = new Map<GRNItemRow, Record<string, unknown>>();
        for (let j = 0; j < rawItems.length; j++) {
          const r = rawItems[j];
          const row =
            r.id != null && String(r.id).trim() !== ""
              ? existingItems.find((ex) => String(ex.id) === String(r.id))
              : getOrder[j];
          if (!row || incomingByRow.has(row)) {
            return c.json({ success: false, error: GRN_LINES_MISMATCH_ERROR }, 409);
          }
          incomingByRow.set(row, r);
        }

        const lineDeltas: Array<{
          lineIdx: number;
          delta: number;
          unitCostSen: number;
          materialCode: string;
          materialName: string;
        }> = [];
        // The PO line each changed row draws down — its OWN po_item_id, so a
        // multi-PO receipt moves the right order's counter (header PO +
        // poItemIndex is only the legacy fallback, via resolveGrnLineTargets).
        const poRaise: GrnLinePoRef[] = [];
        const poLower: GrnLinePoRef[] = [];
        // `i` is the row's position in id order — the batch key postGRNToStock
        // used, so the compensating movement lands on this line's own batch.
        for (let i = 0; i < existingItems.length; i++) {
          const ex = existingItems[i];
          const incoming = incomingByRow.get(ex)!;
          const oldAccepted = Number(ex.acceptedQty) || 0;
          const newAccepted = Number(incoming.acceptedQty);
          // One formula for "how much of this line is already billed" — the
          // same helper the FE and the cancel guard use, so the per-line lock
          // can't drift between them.
          const invoiced = grnLineInvoicedQty(ex);
          const guard = checkGrnLineQtyEdit({
            ref: ex.materialName ?? ex.materialCode ?? `Line ${i + 1}`,
            oldAcceptedQty: oldAccepted,
            newAcceptedQty: newAccepted,
            invoicedQty: invoiced,
          });
          if (!guard.ok) {
            const hold = invoiced > 0 ? await draftHold(c.var.DB, { grnItemIds: [String(ex.id)] }, null) : "";
            return c.json({ success: false, error: guard.error + hold }, 409);
          }
          const delta = guard.delta;
          // Rewrite the line's accepted qty (+ received, to keep them coherent)
          // and recompute totalAmount from the new accepted qtys. Material /
          // index / unit price stay as the committed values.
          const unitCostSen = Number(ex.unitPrice) || 0;
          // Keep received coherent with the corrected accepted qty:
          // received = accepted + rejected (the rejected count is preserved).
          const newReceived = newAccepted + (Number(ex.rejectedQty) || 0);
          statements.push(grnLineQtyGuardedUpdate(c.var.DB, ex.id, oldAccepted, newAccepted, newReceived));
          if (delta !== 0) {
            lineDeltas.push({
              lineIdx: i,
              delta,
              unitCostSen,
              materialCode: ex.materialCode ?? "",
              materialName: ex.materialName ?? "",
            });
            (delta > 0 ? poRaise : poLower).push({
              poItemIndex: ex.poItemIndex,
              poId: ex.poId ?? ex.po_id ?? null,
              poItemId: ex.poItemId ?? ex.po_item_id ?? null,
              acceptedQty: Math.abs(delta),
            });
          }
        }

        // Recompute total from the new accepted qtys.
        totalAmount = existingItems.reduce((sum, ex) => {
          const newAccepted = Number(incomingByRow.get(ex)!.acceptedQty) || 0;
          return sum + newAccepted * (Number(ex.unitPrice) || 0);
        }, 0);

        // Build the compensating stock movement for every changed line.
        const adj = await buildPostedGRNStockAdjustment(
          c.var.DB,
          id,
          existing.grnNumber,
          lineDeltas,
        );
        statements.push(...adj.statements);
        editAdjustSummary = {
          lineDeltas: lineDeltas.map((l) => ({ lineIdx: l.lineIdx, delta: l.delta })),
          unresolved: adj.unresolved,
        };

        // HK-0096 — a qty increase draws the PO line down further, so it
        // must fit the same cumulative ceiling a new receipt does. Every
        // raised line is checked, each against its own PO line.
        const raiseTargets = await resolveGrnLineTargets(
          c.var.DB,
          id,
          existing.poId ?? null,
          poRaise,
        );
        const lowerTargets = await resolveGrnLineTargets(
          c.var.DB,
          id,
          existing.poId ?? null,
          poLower,
        );
        const overOnEdit = await findOverReceipt(c.var.DB, raiseTargets);
        if (overOnEdit) {
          return c.json({ success: false, error: overOnEdit }, 400);
        }
        // The PO counter follows the correction in the SAME batch as the
        // grn_items rewrite and the stock movement; a raise goes through the
        // guarded increment (T-006 R2), then every touched PO's status.
        statements.push(
          ...poCounterIncrements(c.var.DB, raiseTargets),
          ...lowerTargets.map((t) => poCounterDecrement(c.var.DB, t.poItemId, t.qty)),
        );
        for (const poId of new Set([...raiseTargets, ...lowerTargets].map((t) => t.poId))) {
          statements.push(...poStatusStatements(c.var.DB, poId, true));
        }
      } else {
        // ── Pre-commit (DRAFT) replace-items — unchanged behaviour ──────────
        const rawItems: Array<Record<string, unknown>> = body.items;
        // HK-0107: each line's own PO link must survive the DELETE+INSERT
        // below. Body poId/poItemId win; else carry the old line's link,
        // matched by line id, then by position (GET order: poItemIndex, id).
        await ensureGrnItemPoRef(c.var.DB);
        const oldLines = ((
          await c.var.DB
            .prepare("SELECT * FROM grn_items WHERE grnId = ? ORDER BY id ASC")
            .bind(id)
            .all<GRNItemRow & GrnLinePoRef>()
        ).results ?? []).sort((a, b) => (a.poItemIndex ?? 0) - (b.poItemIndex ?? 0));
        const hasId = (item: Record<string, unknown>) =>
          item.id != null && String(item.id).trim() !== "";
        // A sent id that is no longer stored means another save replaced the
        // lines (DELETE+INSERT gives new ids) — the line's PO link is unknown,
        // and posting would charge it to the header PO. Same 409 as the
        // received path.
        if (rawItems.some((item) => hasId(item) && !oldLines.some((l) => String(l.id) === String(item.id)))) {
          return c.json({ success: false, error: GRN_LINES_MISMATCH_ERROR }, 409);
        }
        const newItems = rawItems.map((item, i) => {
          // Position match only while the line count is unchanged — after an
          // add/remove, line i is not the old line i.
          const old = hasId(item)
            ? oldLines.find((l) => String(l.id) === String(item.id))
            : rawItems.length === oldLines.length
              ? oldLines[i]
              : undefined;
          const bodyItem = item.poItemId != null && String(item.poItemId).trim() !== "";
          return {
            poId: bodyItem
              ? ((item.poId as string | null) ?? null)
              : (old?.poId ?? old?.po_id ?? null),
            poItemId: bodyItem
              ? String(item.poItemId)
              : (old?.poItemId ?? old?.po_item_id ?? null),
            poItemIndex: Number(item.poItemIndex) || 0,
            materialCode: (item.materialCode as string) ?? "",
            materialName: (item.materialName as string) ?? "",
            orderedQty: Number(item.orderedQty) || 0,
            receivedQty: Number(item.receivedQty) || 0,
            acceptedQty: Number(item.acceptedQty) || 0,
            rejectedQty: Number(item.rejectedQty) || 0,
            rejectionReason: (item.rejectionReason as string | null) ?? null,
            unitPrice: Number(item.unitPrice) || 0,
          };
        });
        replacedLines = newItems;
        totalAmount = newItems.reduce(
          (sum, i) => sum + i.acceptedQty * i.unitPrice,
          0,
        );
        statements.push(
          c.var.DB.prepare("DELETE FROM grn_items WHERE grnId = ?").bind(id),
        );
        for (const item of newItems) {
          statements.push(
            c.var.DB.prepare(
              `INSERT INTO grn_items (grnId, poItemIndex, po_id, po_item_id, materialCode, materialName,
                 orderedQty, receivedQty, acceptedQty, rejectedQty,
                 rejectionReason, unitPrice)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).bind(
              id,
              item.poItemIndex,
              item.poId,
              item.poItemId,
              item.materialCode,
              item.materialName,
              item.orderedQty,
              item.receivedQty,
              item.acceptedQty,
              item.rejectedQty,
              item.rejectionReason,
              item.unitPrice,
            ),
          );
        }
      }
    }

    statements.push(
      c.var.DB.prepare(
        `UPDATE grns SET qcStatus = ?, status = ?, notes = ?,
           receivedBy = ?, totalAmount = ?, supplier_do_no = ?,
           purchase_org_code = ? WHERE id = ?`,
      ).bind(
        newQcStatus,
        newStatus,
        newNotes,
        newReceivedBy,
        totalAmount,
        newSupplierDoNo,
        newPurchaseOrgCode,
        id,
      ),
    );

    // ── Crossing into a committed status ─────────────────────────────────
    // Stock (and, for POSTED, the PO counter + status) go into the SAME batch
    // as the status flip (T-006 R3). Run afterwards, a failure left a POSTED
    // receipt with no stock, and the PO counter was bumped outside any
    // transaction. Posted from the lines this PUT is about to write.
    let postSummary:
      | { batchesCreated: number; ledgerEntries: number; unresolvedLines: unknown[] }
      | undefined;
    if (
      newStatus !== prevStatus &&
      COMMITTED_STATUSES.has(newStatus) &&
      !COMMITTED_STATUSES.has(prevStatus)
    ) {
      const lines =
        replacedLines ??
        ((
          await c.var.DB
            .prepare("SELECT * FROM grn_items WHERE grnId = ? ORDER BY id ASC")
            .bind(id)
            .all<GRNItemRow & GrnLinePoRef>()
        ).results ?? []);
      statements.unshift(grnStatusGuard(c.var.DB, id, prevStatus));
      statements.push(c.var.DB.prepare("UPDATE grns SET posted_at = ? WHERE id = ?").bind(new Date().toISOString(), id));
      const stock = await buildGRNStockStatements(c.var.DB, existing, lines);
      statements.push(...stock.statements);
      postSummary = {
        batchesCreated: stock.batchesCreated,
        ledgerEntries: stock.ledgerEntries,
        unresolvedLines: stock.unresolvedLines,
      };
      if (newStatus === "POSTED") {
        // HK-0096 — two DRAFT receipts can each hold the full PO qty; only
        // the first to post may take it. findOverReceipt gives the friendly
        // 400; the guarded increment inside the batch closes the race.
        const targets = await resolveGrnLineTargets(
          c.var.DB,
          id,
          existing.poId ?? null,
          lines,
        );
        const overOnPost = await findOverReceipt(c.var.DB, targets);
        if (overOnPost) {
          return c.json({ success: false, error: overOnPost }, 400);
        }
        statements.push(...buildPoReceiptStatements(c.var.DB, targets));
      }
    }

    try {
      await c.var.DB.batch(statements);
    } catch (e) {
      if (isPoOverReceiptRace(e)) {
        return c.json({ success: false, error: PO_OVER_RECEIPT_RACE_ERROR }, 409);
      }
      if (String(e instanceof Error ? e.message : e).includes(GRN_STATUS_RACE_MARKER)) {
        return c.json({ success: false, error: GRN_STATUS_RACE_ERROR }, 409);
      }
      if (String(e instanceof Error ? e.message : e).includes(GRN_LINE_RACE_MARKER)) {
        return c.json({ success: false, error: GRN_LINE_RACE_ERROR }, 409);
      }
      throw e;
    }

    // Un-post / cancel: leaving a committed status (POSTED/CONFIRMED) back to
    // DRAFT/CANCELLED RESTORES the parent PO's per-line availability — the
    // receivedQty bumped at post time is decremented and the PO status is
    // recomputed (RECEIVED → PARTIAL_RECEIVED / CONFIRMED). The posted stock
    // (rm_batches/cost_ledger) is intentionally NOT reversed here.
    let restoreSummary: { poId: string | null; restored: unknown[] } | undefined;
    if (
      newStatus !== prevStatus &&
      COMMITTED_STATUSES.has(prevStatus) &&
      !COMMITTED_STATUSES.has(newStatus)
    ) {
      restoreSummary = await restorePOReceivedQtyForGRN(c.var.DB, id);
    }

    // The batch has committed: a failed re-read must not answer 500 and
    // invite a retry of a save that already happened.
    const updated = await fetchGRN(c.var.DB, id).catch(() => null);
    // GRN create and delete were audited; the edit path — which owns the
    // DRAFT → POSTED flip that writes rm_batches and cost_ledger, the un-post
    // that restores the PO's receivedQty, and the compensating stock movements
    // for a qty edit on an already-POSTED GRN — was not. This is where received
    // stock actually changes, so snapshot both sides.
    await emitAudit(c, {
      resource: "grn",
      resourceId: id,
      action: "update",
      ...editSides(rowToGRN(existing, linesBefore ?? []), updated, !!linesBefore, (l) => `Line ${Number(l.poItemIndex) + 1} ${l.materialCode || l.materialName}`, ["receivedQty", "acceptedQty", "rejectedQty", "rejectionReason", "unitPrice"]),
    });
    return c.json({
      success: true,
      data: updated ?? { id },
      costing: postSummary,
      restore: restoreSummary,
      // Compensating-stock summary for a POSTED-GRN qty edit. unresolved lists
      // any changed line whose material couldn't be resolved — that delta did
      // NOT move stock (the FE surfaces it like the post path's warning).
      editAdjust: editAdjustSummary,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[PUT /api/grn/:id] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error updating GRN" }, 500);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/grn/:id/arrival — advance the arrival_state of a GRN.
//
// Body:
//   arrival_state  (required) — target state; must be a valid next state
//   shipping_method, carrier_name, tracking_number, container_number,
//   expected_arrival, shipped_date, actual_arrival, customs_status,
//   customs_clearance_date, shipping_cost_sen, customs_duty_sen,
//   exchange_rate, currency, landed_cost_sen  (all optional, updated in place)
//
// Invalid transitions → 409.
// ---------------------------------------------------------------------------
app.put("/:id/arrival", async (c) => {
  const denied = await requirePermission(c, "grn", "update");
  if (denied) return denied;

  // Ensure columns exist before any UPDATE
  await ensureGrnMigrations(c.var.DB);

  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM grns WHERE id = ?",
    )
      .bind(id)
      .first<GRNRow>();
    if (!existing) {
      return c.json({ success: false, error: "GRN not found" }, 404);
    }

    const body = await c.req.json();
    const targetState = body.arrival_state as string | undefined;

    if (!targetState) {
      return c.json(
        { success: false, error: "arrival_state is required" },
        400,
      );
    }

    const currentState = deriveArrivalState(existing);
    const allowedNext = VALID_ARRIVAL_TRANSITIONS[currentState] ?? [];

    // Allow same-state call for fields-only updates (no state transition).
    // Only reject when targeting a truly invalid next state.
    if (targetState !== currentState && !allowedNext.includes(targetState)) {
      return c.json(
        {
          success: false,
          error: `Invalid arrival transition: ${currentState} → ${targetState}. Allowed: [${allowedNext.join(", ") || "none"}]`,
        },
        409,
      );
    }

    // Only what was sent is written. A detail sent empty is emptied: COALESCE kept the old
    // carrier or date for ever while the page said "saved". Costs are never emptied here.
    const detail = (v: unknown): [number, unknown] => (v === undefined ? [0, null] : [1, v || null]);
    await c.var.DB.prepare(
      `UPDATE grns SET
         arrival_state             = ?,
         shipping_method           = CASE WHEN ? = 1 THEN ? ELSE shipping_method END,
         carrier_name              = CASE WHEN ? = 1 THEN ? ELSE carrier_name END,
         tracking_number           = CASE WHEN ? = 1 THEN ? ELSE tracking_number END,
         container_number          = CASE WHEN ? = 1 THEN ? ELSE container_number END,
         expected_arrival          = CASE WHEN ? = 1 THEN ? ELSE expected_arrival END,
         shipped_date              = CASE WHEN ? = 1 THEN ? ELSE shipped_date END,
         actual_arrival            = CASE WHEN ? = 1 THEN ? ELSE actual_arrival END,
         customs_status            = CASE WHEN ? = 1 THEN ? ELSE customs_status END,
         customs_clearance_date    = CASE WHEN ? = 1 THEN ? ELSE customs_clearance_date END,
         shipping_cost_sen         = COALESCE(?, shipping_cost_sen),
         customs_duty_sen          = COALESCE(?, customs_duty_sen),
         exchange_rate             = COALESCE(?, exchange_rate),
         currency                  = COALESCE(?, currency),
         landed_cost_sen           = COALESCE(?, landed_cost_sen)
       WHERE id = ?`,
    )
      .bind(
        targetState,
        ...detail(body.shipping_method),
        ...detail(body.carrier_name),
        ...detail(body.tracking_number),
        ...detail(body.container_number),
        ...detail(body.expected_arrival),
        ...detail(body.shipped_date),
        ...detail(body.actual_arrival),
        ...detail(body.customs_status),
        ...detail(body.customs_clearance_date),
        body.shipping_cost_sen ?? null,
        body.customs_duty_sen ?? null,
        body.exchange_rate ?? null,
        body.currency ?? null,
        body.landed_cost_sen ?? null,
        id,
      )
      .run();

    const updated = await fetchGRN(c.var.DB, id);
    // The arrival pipeline carries the landed-cost inputs — shipping cost,
    // customs duty, exchange rate, landed_cost_sen — which feed the costing of
    // received stock. Editing them was unaudited, so a changed FX rate or duty
    // figure left no trace of who moved it.
    await emitAudit(c, {
      resource: "grn",
      resourceId: id,
      action: "arrival-update",
      ...editSides(rowToGRN(existing), updated, false, () => "", []),
    });
    return c.json({ success: true, data: updated });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[PUT /api/grn/:id/arrival] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error updating arrival state" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /api/grn/:id/cancel — kill a receipt and give back everything it took.
//
// The gap this closes: a POSTED GRN was immortal. Un-post 409'd, delete 409'd,
// and no UI exposed either — so a receipt keyed against the WRONG purchase
// order consumed that PO line's receivedQty permanently, and local goods-in-
// hand are BORN posted, which made that the common case. Editing every line
// down to 0 was the only escape.
//
// What it reverses, and why exactly this much:
//
//   • purchase_order_items.receivedQty — via restorePOReceivedQtyForGRN, the
//     SAME helper delete/un-post already use (it clamps, tracks the running
//     figure so two lines against one PO line can't over-restore, and
//     recomputes status for EVERY purchase order the receipt touched). No
//     third restore path.
//
//   • the perpetual stock postGRNToStock wrote — one rm_batches lot and a
//     raw_materials.balanceQty bump per line. The lot rows are the record of
//     what actually landed (a line whose material didn't resolve never got
//     one, and a later qty edit moved originalQty in step with balanceQty), so
//     the reversal is driven off the LOTS, not off the lines: whatever posting
//     put in is what comes out. Each lot's qty is subtracted from balanceQty
//     with the same signed `balanceQty + ?` statement the post and edit paths
//     use, and the lot row is removed.
//
//   • the COST side needs no ledger entry, and writing one would be a bug.
//     The FIFO/P&L engine sources GRN receipts from
//     `grn_items JOIN grns … WHERE g.status IN ('CONFIRMED','POSTED')`
//     (accounting.ts loadMaterialCostData) and reads cost_ledger only for
//     RM_ISSUE / ADJUSTMENT. Flipping the status to CANCELLED therefore
//     removes the receipt from the replay by itself; appending an ADJUSTMENT
//     OUT on top would reduce material cost TWICE. The original RM_RECEIPT
//     leg stays untouched — the ledger is append-only.
//
// Two refusals, because a partial reversal is worse than none:
//
//   • a live purchase invoice still drawing on these lines (invoiced_qty > 0
//     on a non-CANCELLED PI). Void the PI first — that path already restores
//     invoiced_qty correctly — then cancel.
//   • any of this receipt's lots has been CONSUMED (remainingQty <
//     originalQty): the goods are already issued into production or returned.
//     There is nothing safe to hand back, so we refuse and name the material
//     rather than guessing and corrupting inventory.
// ---------------------------------------------------------------------------
app.post("/:id/cancel", async (c) => {
  // Cancelling destroys a receipt — gate it with delete, not update.
  const denied = await requirePermission(c, "grn", "delete");
  if (denied) return denied;

  await ensureGrnMigrations(c.var.DB);
  // MUST be awaited before the status write — 'CANCELLED' has to be accepted
  // by the status CHECK, and cancelled_at/cancelled_reason have to exist.
  await ensureGrnCancelSchema(c.var.DB);

  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare("SELECT * FROM grns WHERE id = ?")
      .bind(id)
      .first<GRNRow>();
    if (!existing) {
      return c.json({ success: false, error: "GRN not found" }, 404);
    }
    const prevStatus = (existing.status ?? "DRAFT").toUpperCase();
    if (prevStatus === "CANCELLED") {
      return c.json(
        { success: false, error: "This goods receipt is already cancelled." },
        409,
      );
    }
    const liveReturn = await findLivePurchaseReturnOnGrn(c.var.DB, id);
    if (liveReturn) return c.json(purchaseReturnBlocks(liveReturn), 409);

    const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
    const reason =
      typeof body?.reason === "string" && body.reason.trim()
        ? body.reason.trim()
        : null;

    // ── Refusal 1: a live purchase invoice is still drawing on these lines ──
    const itemsRes = await c.var.DB
      .prepare("SELECT * FROM grn_items WHERE grnId = ? ORDER BY id ASC")
      .bind(id)
      .all<GRNItemRow>();
    const items = itemsRes.results ?? [];
    const invoicedLines = items.filter((it) => grnLineInvoicedQty(it) > 0);
    const billedOn = await invoicesOnGrn(c.var.DB, id);
    if (invoicedLines.length > 0 || billedOn.length > 0) {
      const named = billedOn.length > 0 ? ` (${billedOn.map((i) => i.no).join(", ")})` : "";
      const qtys = invoicedLines
        .map((it) => `${it.materialName || it.materialCode || "line"} × ${grnLineInvoicedQty(it)}`)
        .join(", ");
      return c.json(
        {
          success: false,
          error:
            `This goods receipt is still billed on ${billedOn.length > 1 ? "purchase invoices" : "a purchase invoice"}${named}` +
            (qtys ? ` — ${qtys} invoiced` : "") +
            `. ${clearInvoices(billedOn)}, and then this receipt can be cancelled.`,
        },
        409,
      );
    }

    // ── Refusal 2: the posted stock has already moved on ────────────────────
    // Every lot this receipt created, exactly as postGRNToStock wrote them.
    const batchesRes = await c.var.DB
      .prepare(
        "SELECT id, rmId, originalQty, remainingQty, unitCostSen FROM rm_batches WHERE source = 'GRN' AND sourceRefId = ?",
      )
      .bind(id)
      .all<{
        id: string;
        rmId: string;
        originalQty: number | null;
        remainingQty: number | null;
        unitCostSen: number | null;
      }>();
    const batches = batchesRes.results ?? [];
    const consumed = batches.filter(
      (b) => (Number(b.remainingQty) || 0) < (Number(b.originalQty) || 0),
    );
    if (consumed.length > 0) {
      // Name the materials so the operator can see WHAT was used. A partial
      // un-receive would leave balanceQty and the FIFO lots disagreeing.
      const rmIds = [...new Set(consumed.map((b) => b.rmId).filter(Boolean))];
      const nameById = new Map<string, string>();
      if (rmIds.length > 0) {
        const ph = rmIds.map(() => "?").join(",");
        const rmRes = await c.var.DB
          .prepare(`SELECT id, itemCode, description FROM raw_materials WHERE id IN (${ph})`)
          .bind(...rmIds)
          .all<{ id: string; itemCode: string | null; description: string | null }>();
        for (const r of rmRes.results ?? []) {
          nameById.set(r.id, r.itemCode || r.description || r.id);
        }
      }
      const detail = consumed
        .map((b) => {
          const used = (Number(b.originalQty) || 0) - (Number(b.remainingQty) || 0);
          return `${nameById.get(b.rmId) ?? b.rmId} (${used} already used)`;
        })
        .join(", ");
      return c.json(
        {
          success: false,
          error:
            `Stock received on this GRN has already been issued or returned — ${detail}. ` +
            "It can't be cancelled without leaving inventory wrong. Correct it with a purchase return or a stock adjustment instead.",
        },
        409,
      );
    }

    // ── Reverse the perpetual stock ─────────────────────────────────────────
    // The lots are provably untouched (guarded above), so each row goes.
    const { statements, reversedStock } = buildGrnLotReversal(c.var.DB, batches);
    // One transaction with the status: an invoice restored at the same moment waits for these lines and then finds the
    // receipt cancelled, or was first and is found here.
    const restoreSummary = await inOneTransaction(c.var.DB, async (tx) => {
      await tx.batch([
        grnStatusGuard(tx, id, existing.status ?? "DRAFT"),
        lockReceiptLines(tx, items.map((it) => String(it.id))),
        tx.prepare(`SELECT CAST('${GRN_BILLED_RACE_MARKER} ' || id AS INTEGER) AS "n" FROM grn_items WHERE grnId = ? AND COALESCE(invoiced_qty, 0) > 0.000001`).bind(id),
        ...statements,
      ]);
      // ── Give the PO its quantity back (shared helper, not a third path) ─────
      // Runs while grn_items is still intact — resolveGrnLineTargets reads it.
      const restore = COMMITTED_STATUSES.has(prevStatus) ? await restorePOReceivedQtyForGRN(tx, id) : undefined;
      await tx
        .prepare("UPDATE grns SET status = 'CANCELLED', cancelled_at = ?, cancelled_reason = ? WHERE id = ?")
        .bind(new Date().toISOString(), reason, id)
        .run();
      return restore;
    });

    const updated = await fetchGRN(c.var.DB, id);
    await emitAudit(c, {
      resource: "grn",
      resourceId: id,
      action: "cancel",
      before: rowToGRN(existing, items),
      after: updated,
    });

    return c.json({
      success: true,
      data: updated,
      restore: restoreSummary,
      stockReversal: {
        batchesRemoved: batches.length,
        lines: reversedStock,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes(GRN_STATUS_RACE_MARKER)) return c.json({ success: false, error: GRN_STATUS_RACE_ERROR }, 409);
    if (msg.includes(GRN_BILLED_RACE_MARKER)) return c.json({ success: false, error: GRN_BILLED_RACE_ERROR }, 409);
    console.error("[POST /api/grn/:id/cancel] failed:", msg, err);
    return c.json({ success: false, error: msg || "Internal error cancelling GRN" }, 500);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/grn/:id — delete a GRN and RESTORE the parent PO's per-line
// availability.
//
// Guards:
//   • A GRN already consumed by a purchase invoice (purchase_invoices.grn_id
//     points here, status != CANCELLED) cannot be deleted — cancel/delete the
//     PI first so the PI side's restore runs and the books stay consistent.
//
// Restore: if the GRN was POSTED/CONFIRMED, its acceptedQty had bumped
// purchase_order_items.receivedQty — that is decremented back and the PO
// status recomputed (RECEIVED → PARTIAL_RECEIVED / CONFIRMED). The grn_items
// rows go via the ON DELETE CASCADE FK. Posted stock (rm_batches/cost_ledger)
// is intentionally NOT reversed — out of scope for this phase.
// ---------------------------------------------------------------------------
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "grn", "delete");
  if (denied) return denied;

  await ensureGrnMigrations(c.var.DB);

  const id = c.req.param("id");
  try {
    const existing = await c.var.DB.prepare("SELECT * FROM grns WHERE id = ?")
      .bind(id)
      .first<GRNRow>();
    if (!existing) {
      return c.json({ success: false, error: "GRN not found" }, 404);
    }

    // Owner ruling 2026-06-21 (option A): a POSTED (received) GRN is not
    // deletable — a plain delete would free the PO line while the posted stock
    // stays, a double-count hole. Cancel Receipt (POST /:id/cancel) is the
    // supported way out: it reverses the stock AND restores the PO, and leaves
    // a CANCELLED row, which IS deletable afterwards (it no longer holds any
    // stock or PO quantity, so the restore below correctly skips it).
    if ((existing.status ?? "DRAFT") === "POSTED") {
      return c.json(
        {
          success: false,
          error: "This GRN is already received into stock — it can't be deleted directly. Cancel Receipt first: that reverses the posted stock and releases the PO quantity.",
        },
        409,
      );
    }

    // Block delete when a live PI was raised from this GRN — the PI must be
    // cancelled/deleted first so its own restore (grn_items.invoiced_qty)
    // runs. Dual-key the column read for raw/mock rows.
    const billedOn = await invoicesOnGrn(c.var.DB, id);
    if (billedOn.length > 0) {
      return c.json(
        {
          success: false,
          error: `This goods receipt has been invoiced (${billedOn.map((i) => i.no).join(", ")}). Void that invoice, or delete it if it is a draft, before deleting the GRN.`,
        },
        409,
      );
    }

    const liveReturn = await findLivePurchaseReturnOnGrn(c.var.DB, id);
    if (liveReturn) return c.json(purchaseReturnBlocks(liveReturn), 409);

    const prevStatus = existing.status ?? "DRAFT";
    // Restore PO availability BEFORE the row is gone (the helper reads
    // grn_items, which the cascade is about to remove).
    let restoreSummary: { poId: string | null; restored: unknown[] } | undefined;
    if (COMMITTED_STATUSES.has(prevStatus)) {
      restoreSummary = await restorePOReceivedQtyForGRN(c.var.DB, id);
    }

    await c.var.DB.prepare("DELETE FROM grns WHERE id = ?").bind(id).run();

    await emitAudit(c, {
      resource: "grn",
      resourceId: id,
      action: "delete",
      before: rowToGRN(existing),
    });

    return c.json({ success: true, restore: restoreSummary });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[DELETE /api/grn/:id] failed:", msg, err);
    return c.json({ success: false, error: msg || "Internal error deleting GRN" }, 500);
  }
});

export default app;
