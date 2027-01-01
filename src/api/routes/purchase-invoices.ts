// ---------------------------------------------------------------------------
// D1-backed purchase_invoices route.
//
// Wired 2026-04-26 to replace the previous client-side mock in
// src/pages/procurement/pi.tsx (audit #2). Shape matches the old in-memory
// PurchaseInvoice type so the SPA upgrade is a swap-out, not a rewrite.
//
// Lifecycle (owner ruling 2026-06-29): DRAFT → CONFIRMED → PAID. PAID is
// terminal. PENDING_APPROVAL / APPROVED were dropped — CONFIRMED replaces both
// and is treated as locked-for-editing (same as PAID). Legacy rows in those
// statuses are backfilled to CONFIRMED by ensurePiMigrations() below.
// DELETE is gated to DRAFT only — once confirmed we keep the row for audit.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import { runSelfApply, memoizeSelfApply } from "../lib/self-apply";
import { ensureUnitPricePrecision } from "../lib/unit-price-precision";
import type { Env } from "../worker";
import { requirePermission, requireFinance, requireAnyRead } from "../lib/rbac";
import { PURCHASE_INVOICES_READ } from "../lib/read-gates";
import { textCapError, PI_HEADER_CAPS, PI_ITEM_CAPS } from "../lib/text-caps";
import { idempotent } from "../lib/idempotency";
import { emitAudit } from "../lib/audit";
import { ensurePiReceivedDate, normReceivedDate } from "../lib/pi-received-date";
import { learnSupplierBindings, type Learned } from "../lib/supplier-binding-learn";
import { pricesForLog, takePricesFromInvoice } from "../lib/supplier-invoice-price";
import { getOrgId } from "../lib/tenant";
import {
  buildJournalEntryStatements,
  ledgerHasSource,
} from "../lib/journal-hash";
import { ClosedYearError } from "../lib/fiscal";
import { nextMonthDueDate } from "../../lib/terms";
import { roundUnitPriceSen, discountedLineSen } from "../../lib/unit-price";
import { issueDocNumber, nextSelfNumber } from "../lib/doc-number-service";
import {
  checkConvertAvailability,
  clampDecrement,
  GRN_INVOICED_QTY_CHECK,
  GRN_INVOICED_QTY_CONFLICT,
  isGrnInvoicedQtyViolation,
  poCeilingError,
  poInvoiceCeiling,
  type ConvertLineRequest,
} from "../../lib/convert-chain";
import { PI_STATUS_CHECK_SQL } from "../lib/ensure-partial-payment";
import { buildPiApprovalLegs } from "../../lib/pi-posting";
import { isPiEditable, piEditBlockedError } from "../../lib/purchase-edit-rules";
import { ensurePurchaseReturnTables, loadGrnReturnedBeforeBilling } from "../lib/purchase-return-create";
import { billReceiptLine, chargedGoods, claimAgainst, DEBIT_NOTES_CHANGED, debitNoteGuardStatements, isDebitNotesChanged, inOneTransaction, isReceiptReturned, loadReturnedGoods, lockReceiptLines, RECEIPT_RETURNED_ERROR, receiptRoomStatements, returnsOffReceipt, returnsWithDebitNote, roundReturnQty } from "../lib/purchase-return-claim";
import { draftHold } from "../lib/pi-draft-holds";
import { INVOICE_CHANGED, invoiceHasChanged, InvoiceRefused, invoiceUnchangedStatements, isInvoiceChanged } from "../lib/pi-save-guard";
import { addedWithoutReceipt, linkAddedLines, linkInvoiceToReceipts, loadReceiptLines, planReceiptLinks, shareMoney } from "../lib/pi-receipt-link";
import { docNoGuardStatements, holdDocNoLock, isDocNoTaken } from "../lib/doc-no-guard";
import { isUniqueViolation } from "../lib/supplier-binding-unique";
import { autoGrnIdForPi, autoReceivePiStock, backfillAutoGrnLinks, loadReopened, previewPiAutoGrn } from "../lib/pi-auto-grn";
import { ensureGrnMigrations } from "./grn";
import { resolvePiLineUoms } from "../lib/pi-line-uom";
import { autoReceiptItemIds, resolveUomsWithAutoReceipt } from "../lib/pi-auto-grn-redo";
import { rmUnitMap } from "../../lib/material-variants";
import { todayYmdMY } from "../../lib/utils";
import { buildSupplierPaymentCreate } from "./supplier-payments";
import { normSupplierDocNo } from "../../lib/supplier-doc-no";

// ---------------------------------------------------------------------------
// Runtime schema self-apply — convert-chain columns (PO→GRN→PI). All
// snake_case so no column-rename-map.json entry is needed. Awaited at the top
// of POST / PUT / DELETE before any write that touches them. Idempotent; a
// sibling self-apply in grn.ts may have already added these (whichever route
// boots first wins).
//   • purchase_invoices.grn_id        — the GRN this PI was raised from
//   • purchase_invoice_items.grn_item_id — the grn_items row a line consumed
//   • grn_items.invoiced_qty          — qty pulled into a PI off that GRN line
// ---------------------------------------------------------------------------
let piMigrationPromise: Promise<void> | null = null;
function ensurePiMigrations(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => piMigrationPromise, (p) => { piMigrationPromise = p; }, async () => {
    // A unit price is a RATE with four decimals of sen. Shared with the PO and
    // GRN routes so the three cannot drift apart again.
    await ensureUnitPricePrecision(db);
    const stmts = [
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS grn_id TEXT",
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS grn_item_id TEXT",
      // Which purchase order this invoice LINE bills (owner 2026-08-04 — one
      // supplier invoice routinely covers several POs, e.g. ADD WOOD printing
      // `P/O No : 2607-003/2607-020`). `purchase_invoices.purchaseOrderId`
      // stays as the header/display PO. A GRN-sourced line can already derive
      // its PO through grn_item_id → grn_items.po_id; this column carries it
      // for lines invoiced straight off a PO with no receipt in between.
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS po_id TEXT",
      "ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS invoiced_qty NUMERIC DEFAULT 0",
      // Sub-cent unit prices are NOT here. They used to be — one ALTER in each
      // of three route files, each awaited on WRITES only, so the column stayed
      // INTEGER until somebody happened to save a document. It is one
      // definition in api/lib/unit-price-precision.ts now, and it is applied
      // from the read paths too. See the call above.
      // Supplier reference numbers (owner 2026-06-21): the supplier's own
      // invoice number AND their delivery-order number. snake_case → no
      // column-rename-map.json entry needed.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_invoice_no TEXT",
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS supplier_do_no TEXT",
      // What the status was when it was voided, so unvoid restores THAT rather
      // than guessing (owner 2026-08-05: 「我要可以 unvoid function」 — he had
      // voided the wrong half of a duplicate pair). Rows voided before this
      // column existed read NULL and fall back to CONFIRMED, which is what a
      // voidable invoice always was: void refuses DRAFT and refuses any paid
      // invoice, so PAID / PARTIAL_PAID can never be the pre-void status.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS pre_void_status TEXT",
      // 0200 — per-document purchase company override (HOOKKA / OHANA / HOUZS).
      // Inherits PO → GRN → supplier → HOOKKA on create; never null.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS purchase_org_code TEXT",
      "UPDATE purchase_invoices SET purchase_org_code = 'HOOKKA' WHERE purchase_org_code IS NULL",
      // The status CHECK. This used to keep its OWN list here — which omitted
      // 'PARTIAL_PAID', because it predates partial supplier payments. Once one
      // invoice reached PARTIAL_PAID the ALTER could never succeed again, and
      // `runSelfApply` THROWS on a real failure while being awaited at the top
      // of the create handler below: every purchase invoice create failed from
      // that moment, with the reason stripped by the global 500 handler.
      // Shared list now, so the two definitions cannot drift apart again.
      ...PI_STATUS_CHECK_SQL,
      // Now collapse PENDING_APPROVAL / APPROVED rows into CONFIRMED. Safe
      // because the CHECK above accepts CONFIRMED. Idempotent.
      "UPDATE purchase_invoices SET status = 'CONFIRMED' WHERE status IN ('PENDING_APPROVAL','APPROVED')",
      // SST breakdown (owner 2026-06-30): per-line SST + header Subtotal / SST.
      // Replaces the legacy single TAX line. snake_case → no rename-map entry.
      // Legacy TAX-line PIs keep working: on read we synthesize subtotal/tax
      // from the existing rows when header values are 0.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS subtotal_sen INTEGER DEFAULT 0",
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS tax_sen INTEGER DEFAULT 0",
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS tax_sen INTEGER DEFAULT 0",
      // Per-line discount in sen (DEV-14, 2026-09-24). line_total_sen is stored
      // NET of it, so every reader of line_total_sen (GL, costing, 3-way match)
      // sees the discounted amount without change. snake_case → no rename-map.
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS discount_sen INTEGER DEFAULT 0",
      // Source supplier document (owner 2026-06-30). When the PI was created
      // from a scan-queue auto-split chunk, this points to the file_assets
      // row holding THAT specific chunk's PDF — the operator can re-open the
      // source supplier document straight from the PI detail page. snake_case
      // → no column-rename-map.json entry needed.
      "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS source_document_file_id TEXT",
      // T-006 R8 (migration 0247): the PO LINE an invoice line bills, so the
      // PO ceiling can match a line whose material code is blank. grn.ts adds
      // grn_items.po_item_id too, but only once a GRN route has run.
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS po_item_id TEXT",
      "ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS po_item_id TEXT",
      // HK-0149 (migration 0254): the unit a line was billed in, stored only
      // when it differs from its PO line's unit (src/api/lib/pi-line-uom.ts).
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS uom TEXT",
      // HK-0149 (migration 0255): with uom set, how much of the PO line the
      // line covers in the PO line's unit (e.g. 2 of 3 ROLL for 100 MTR).
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS po_qty NUMERIC",
      // Why a line's price must not become the supplier's price (supplier-invoice-price.ts).
      "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS price_doubt TEXT",
    ];
    await runSelfApply(db, "purchase-invoices", stmts);
    // T-006 R5 (migration 0246): the DB backstop under the app-level
    // invoiced-vs-accepted check. Looked up first, because ADD CONSTRAINT takes
    // an exclusive lock on grn_items even when it then fails as a duplicate.
    const has = await db
      .prepare(`SELECT 1 AS x FROM pg_constraint WHERE conname = '${GRN_INVOICED_QTY_CHECK}' AND conrelid = 'grn_items'::regclass LIMIT 1`)
      .first()
      .catch(() => null);
    if (!has) {
      await runSelfApply(db, "purchase-invoices", [
        `ALTER TABLE grn_items ADD CONSTRAINT ${GRN_INVOICED_QTY_CHECK} CHECK (invoiced_qty >= 0 AND invoiced_qty <= accepted_qty) NOT VALID`,
      ]);
    }
  });
}

const AP_CONTROL = "400-0000"; // Trade Creditors
// Realised FX on Mark Paid posts to the accounts Setup › Currency & FX names
// (owner 2026-10-20; both 530-0000 GAIN ON FOREIGN EXCHANGE until he splits
// them): a gain credits the gain account, a loss debits the loss one.
export const DEFAULT_PURCHASE_ACCT = "704-0010";
// Fallback raw-material item_group → purchase account. The owner's
// editable kv_config `coa_stock_map` (rm[<group>].purchase /
// rmDefault.purchase) overrides this — purchase account is decided by
// the material bought, per the owner. Exported for the Maintenance
// stock-group grid (effective-mapping view).
export const DEFAULT_PURCHASE_MAP: Record<string, string> = {
  // REAL AutoCount stock-group codes (owner's grid screenshot 2026-06-12).
  // raw_materials.itemGroup carries these values — the previous keys
  // (FABRIC/FOAM/MECHANISM…) never matched, so every purchase silently
  // fell to the default account.
  "B.M-FABR": "701-0010",
  "S-FABRIC": "701-0020",
  "S.M-FABR": "701-0030",
  PLYWOOD: "702-0010",
  "WD STRIP": "702-0030",
  "B.FILLER": "703-0010",
  "S.FILLER": "703-0020",
  "B.OTHERS": "704-0010",
  "S.OTHERS": "704-0011",
  "B.ACCE": "704-0020",
  "S.ACC": "704-0021",
  MAINTENA: "704-0030",
  "B.MECHAN": "704-0040",
  "S.MECH": "704-0041",
  "B.WEBB": "704-0050",
  "S.WEBB": "704-0051",
  EQUIPMEN: "704-0060",
  "R&D": "900-R002",
  PACKING: "705-0020",
  // Legacy aspirational keys kept harmless for any stragglers.
  FABRIC: "701-0010",
  WOOD: "702-0010",
  FOAM: "703-0010",
  WEBBING: "704-0050",
  MECHANISM: "704-0040",
  ACCESSORY: "704-0020",
};
function apBankAcct(method: string | null | undefined): string {
  return String(method ?? "").toUpperCase() === "CASH"
    ? "320-0000"
    : "310-0010";
}

// Map purchase-document lines to GL purchase accounts — the SINGLE place
// that decides which 70x account a bought line belongs to (owner-editable
// kv `coa_stock_map` → DEFAULT_PURCHASE_MAP fallback → pdefault). Shared
// by the PI APPROVED posting and the purchase-credit-note posting so a
// supplier CN always reverses into the SAME accounts its PI debited.
// Phase 2 (2026-06): lines typed 'TAX' go to 706-0000 SST CHARGES —
// Malaysian SST is single-stage with no input credit, so supplier-billed
// tax is a manufacturing COST (matches the owner's P&L sample), not a
// recoverable asset.
export async function mapPurchaseLinesToAccounts(
  db: Env["Variables"]["DB"],
  // `taxAmt` (owner 2026-06-30): per-line SST in sen. Routed to 706-0000 SST
  // CHARGES on top of the goods amount so DR side stays in lockstep with AP
  // (total = subtotal + tax). Optional — legacy callers that pass only goods
  // amounts via lt='TAX' still work.
  lines: { mc: string | null; amt: number; lt: string; taxAmt?: number }[],
): Promise<{ bucket: Record<string, number>; pdefault: string }> {
  const rmRes = await db
    .prepare("SELECT * FROM raw_materials")
    .all<Record<string, unknown>>();
  const grpByCode = new Map<string, string>();
  for (const r of rmRes.results ?? []) {
    const code = String(r.item_code ?? r.itemCode ?? "");
    const grp = String(r.item_group ?? r.itemGroup ?? "");
    if (code) grpByCode.set(code, grp);
  }
  let pmap: Record<string, string> = {};
  let pdefault = DEFAULT_PURCHASE_ACCT;
  try {
    const row = await db
      .prepare("SELECT value FROM kv_config WHERE key = ?")
      .bind("coa_stock_map")
      .first<{ value: string }>();
    const m = JSON.parse(row?.value ?? "null") as {
      rm?: Record<string, { purchase?: string }>;
      rmDefault?: { purchase?: string };
    } | null;
    if (m?.rmDefault?.purchase) pdefault = m.rmDefault.purchase;
    if (m?.rm)
      for (const [g, v] of Object.entries(m.rm))
        if (v?.purchase) pmap[g] = v.purchase;
  } catch {
    pmap = {};
  }
  const bucket: Record<string, number> = {};
  for (const ln of lines) {
    if (ln.lt === "TAX") {
      bucket["706-0000"] = (bucket["706-0000"] ?? 0) + (Number(ln.amt) || 0);
      continue;
    }
    const grp = ln.mc ? grpByCode.get(ln.mc) ?? "" : "";
    const acct =
      (grp && (pmap[grp] ?? DEFAULT_PURCHASE_MAP[grp])) || pdefault;
    bucket[acct] = (bucket[acct] ?? 0) + (Number(ln.amt) || 0);
    // Per-line SST (owner 2026-06-30): route this line's tax to 706-0000 SST
    // CHARGES so DR side ties to AP (total = subtotal + tax). Goods amt stays
    // pre-tax in the purchase account.
    const tax = Number(ln.taxAmt) || 0;
    if (tax > 0) {
      bucket["706-0000"] = (bucket["706-0000"] ?? 0) + tax;
    }
  }
  return { bucket, pdefault };
}

const app = new Hono<Env>();

type PurchaseInvoiceRow = {
  id: string;
  piNo: string;
  purchaseOrderId: string | null;
  poRef: string | null;
  supplierId: string;
  supplierName: string;
  invoiceDate: string | null;
  dueDate: string | null;
  amountSen: number;
  paidAmountSen: number;
  status: string;
  remarks: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

// Line-item type. Mirrors purchase_order_items / grn_items with two
// PI-specific additions: materialCode is nullable for fee/rebate/tax lines
// that don't link to a stocked raw_material, and lineType labels the
// non-stocked categories so the UI can render a small badge instead of an
// item-code link.
export type PurchaseInvoiceItemLineType =
  | "STOCKED"
  | "FEE"
  | "TAX"
  | "REBATE"
  | "DISCOUNT"
  | "OTHER";

export type PurchaseInvoiceItem = {
  id: string;
  piId: string;
  materialCode: string | null;
  materialName: string;
  supplierSku: string | null;
  qty: number;
  unitPriceSen: number;
  lineTotalSen: number;
  // Per-line SST in sen (owner 2026-06-30). 0 for non-taxable lines and for
  // legacy rows that never recorded per-line tax. lineTotalSen stays PRE-TAX.
  taxSen: number;
  // Per-line discount in sen (DEV-14). lineTotalSen = qty × unit − discount.
  discountSen: number;
  lineType: PurchaseInvoiceItemLineType;
  notes: string | null;
  grnItemId: string | null;
  /** The PO this line bills (HK-0107: the editor sends it back on save). */
  poId: string | null;
  /** The PO LINE this line bills (T-006 R8); null for fee / manual lines. */
  poItemId: string | null;
  /** HK-0149: billed unit when it differs from the PO line's; null = the PO line's unit. */
  uom: string | null;
  /** HK-0149: with uom set, how much of the PO line it covers, in the PO line's unit. */
  poQty: number | null;
  /** The PO line's unit, read live with poUnitPriceSen (display only). */
  poUnit?: string | null;
  /** The raw material's baseUOM, read live (display/export only). */
  materialUnit?: string | null;
  /** The PO line's unit price, read live on the detail view only (Houzs
   *  review 2026-11-08) so the operator sees billed vs ordered price. */
  poUnitPriceSen?: number | null;
  created_at: string | null;
  updated_at: string | null;
};

type PurchaseInvoiceItemRow = {
  id: string;
  pi_id?: string;
  piId?: string;
  material_code?: string | null;
  materialCode?: string | null;
  material_name?: string;
  materialName?: string;
  supplier_sku?: string | null;
  supplierSku?: string | null;
  qty: number;
  unit_price_sen?: number;
  unitPriceSen?: number;
  line_total_sen?: number;
  lineTotalSen?: number;
  line_type?: string;
  lineType?: string;
  tax_sen?: number | null;
  taxSen?: number | null;
  discount_sen?: number | null;
  discountSen?: number | null;
  notes: string | null;
  grn_item_id?: string | null;
  grnItemId?: string | null;
  po_id?: string | null;
  poId?: string | null;
  po_item_id?: string | null;
  poItemId?: string | null;
  uom?: string | null;
  po_qty?: number | string | null;
  poQty?: number | string | null;
  price_doubt?: string | null;
  priceDoubt?: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

const VALID_LINE_TYPES: PurchaseInvoiceItemLineType[] = [
  "STOCKED",
  "FEE",
  "TAX",
  "REBATE",
  "DISCOUNT",
  "OTHER",
];

// Lifecycle (owner 2026-06-29): DRAFT → CONFIRMED → PAID. CONFIRMED is the
// "approved + GL posted" state and is terminal-for-editing; PAID is terminal.
// PENDING_APPROVAL and APPROVED are legacy source states (pre-2026-06-29) —
// kept here as equivalent to CONFIRMED so any row the runtime backfill hasn't
// reached yet still transitions to PAID without a 409 from the FE Confirm
// button. The backfill UPDATE in ensurePiMigrations() is the canonical fix;
// these entries are belt-and-braces.
const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["CONFIRMED"],
  CONFIRMED: ["PAID"],
  PAID: [],
  PENDING_APPROVAL: ["CONFIRMED", "PAID"],
  APPROVED: ["CONFIRMED", "PAID"],
};

function rowToPI(r: PurchaseInvoiceRow) {
  // Multi-currency fields read defensively — rows predating migration 0162
  // simply have no columns and fall back to home-currency MYR.
  const fx = r as unknown as {
    currency?: string | null;
    fxRate?: number | null;
    foreignAmountSen?: number | null;
    payFxRate?: number | null;
    paid_amount_sen?: number | null;
    grnId?: string | null;
    grn_id?: string | null;
    supplierInvoiceNo?: string | null;
    supplier_invoice_no?: string | null;
    supplierDoNo?: string | null;
    supplier_do_no?: string | null;
    purchaseOrgCode?: string | null;
    purchase_org_code?: string | null;
    subtotalSen?: number | null;
    subtotal_sen?: number | null;
    taxSen?: number | null;
    tax_sen?: number | null;
    sourceDocumentFileId?: string | null;
    source_document_file_id?: string | null;
    receivedDate?: string | null;
    received_date?: string | null;
  };
  return {
    id: r.id,
    piNo: r.piNo,
    purchaseOrderId: r.purchaseOrderId ?? "",
    poRef: r.poRef ?? "",
    grnId: fx.grnId ?? fx.grn_id ?? "",
    supplierId: r.supplierId,
    supplier: r.supplierName, // SPA reads `.supplier` (legacy field name)
    supplierName: r.supplierName,
    invoiceDate: r.invoiceDate ?? "",
    dueDate: r.dueDate ?? "",
    amountSen: r.amountSen,
    // SST breakdown (owner 2026-06-30). Header columns are authoritative when
    // populated. For legacy rows where they're still 0 the FE falls back to
    // computing subtotal = total − taxLine.amount on render via the items list.
    subtotalSen: Number(fx.subtotalSen ?? fx.subtotal_sen ?? 0) || 0,
    taxSen: Number(fx.taxSen ?? fx.tax_sen ?? 0) || 0,
    paidAmountSen: Number(fx.paid_amount_sen ?? r.paidAmountSen ?? 0),
    status: r.status,
    remarks: r.remarks ?? "",
    // Supplier reference numbers — toCamel folds snake_case to camelCase on
    // read in workers, but raw Postgres/mock rows stay snake_case; dual-key.
    supplierInvoiceNo: fx.supplierInvoiceNo ?? fx.supplier_invoice_no ?? "",
    supplierDoNo: fx.supplierDoNo ?? fx.supplier_do_no ?? "",
    // When the goods arrived, only where it differs from the invoice date
    // (PUT /:id/received-date; the P&L "By goods received" view).
    receivedDate: fx.receivedDate ?? fx.received_date ?? null,
    // Per-document purchase company override (HOOKKA default).
    purchaseOrgCode: fx.purchaseOrgCode ?? fx.purchase_org_code ?? "HOOKKA",
    currency: fx.currency ?? "MYR",
    fxRate: fx.fxRate ?? null,
    foreignAmountSen: fx.foreignAmountSen ?? null,
    payFxRate: fx.payFxRate ?? null,
    // Source supplier document (owner 2026-06-30). file_assets row id, or
    // empty string when the PI was created manually (not from a scan).
    sourceDocumentFileId:
      fx.sourceDocumentFileId ?? fx.source_document_file_id ?? "",
    created_at: r.createdAt ?? "",
    updated_at: r.updatedAt ?? "",
  };
}

// D1Compat translates camelCase identifiers in the SQL string but does NOT
// camelCase result rows, so we accept both shapes (raw Postgres in tests vs.
// D1 in workers — same pattern as src/api/lib/lead-times.ts).
function rowToItem(r: PurchaseInvoiceItemRow): PurchaseInvoiceItem {
  const lineType = (r.line_type ?? r.lineType ?? "STOCKED") as PurchaseInvoiceItemLineType;
  return {
    id: r.id,
    piId: r.pi_id ?? r.piId ?? "",
    materialCode: r.material_code ?? r.materialCode ?? null,
    materialName: r.material_name ?? r.materialName ?? "",
    supplierSku: r.supplier_sku ?? r.supplierSku ?? null,
    qty: Number(r.qty) || 0,
    unitPriceSen: Number(r.unit_price_sen ?? r.unitPriceSen) || 0,
    lineTotalSen: Number(r.line_total_sen ?? r.lineTotalSen) || 0,
    taxSen: Number(r.tax_sen ?? r.taxSen) || 0,
    discountSen: Number(r.discount_sen ?? r.discountSen) || 0,
    lineType: VALID_LINE_TYPES.includes(lineType) ? lineType : "OTHER",
    notes: r.notes ?? null,
    grnItemId: r.grnItemId ?? r.grn_item_id ?? null,
    poId: r.poId ?? r.po_id ?? null,
    poItemId: r.poItemId ?? r.po_item_id ?? null,
    uom: r.uom ?? null,
    poQty: r.uom && (r.poQty ?? r.po_qty) != null ? Number(r.poQty ?? r.po_qty) || 0 : null,
    created_at: r.createdAt ?? null,
    updated_at: r.updatedAt ?? null,
  };
}

type PurchaseInvoiceItemInput = {
  materialCode?: string | null;
  materialName?: string;
  supplierSku?: string | null;
  qty?: number;
  unitPriceSen?: number;
  // Per-line SST (owner 2026-06-30). When omitted the line is treated as
  // non-taxable (taxSen=0). The header pre-tax subtotal is the sum of goods-
  // line amounts; header taxSen is the sum of per-line taxes plus any legacy
  // TAX-line amount (so old payloads using lt='TAX' still produce a sensible
  // breakdown).
  taxSen?: number;
  // Per-line discount in sen (DEV-14). Omitted = 0.
  discountSen?: number;
  lineType?: string;
  notes?: string | null;
  // Convert-chain: when this line is sourced from a GRN line, the grn_items
  // row id (BIGSERIAL → number, but accepted as string too). Drives the
  // grn_items.invoiced_qty increment + the restore on delete/cancel.
  grnItemId?: string | number | null;
  /** The PO this line bills, and the PO LINE it bills (T-006 R8). */
  poId?: string | null;
  poItemId?: string | null;
  /** HK-0149: the unit billed in; resolved by resolvePiLineUoms. */
  uom?: string | null;
  /** HK-0149: with uom set, how much of the PO line it covers (PO line's unit). */
  poQty?: number | null;
  /** The supplier's own wording, when the scanner read it. */
  supplierDescription?: string | null;
  /** The scanner guessed the item from the whole catalogue. */
  unverifiedMatch?: boolean;
  /** The unit the scanner read, for a line with no order behind it. */
  readUnit?: string | null;
};

// Validate + normalize an items[] payload. Returns either an array of
// ready-to-insert rows (with computed line_total_sen) or an error string.
type PiLineRows = Extract<ReturnType<typeof normalizeItems>, { ok: true }>["rows"];

function normalizeItems(
  items: unknown,
): { ok: true; rows: Array<{
    id: string;
    materialCode: string | null;
    materialName: string;
    supplierSku: string | null;
    qty: number;
    unitPriceSen: number;
    lineTotalSen: number;
    discountSen: number;
    taxSen: number;
    lineType: PurchaseInvoiceItemLineType;
    notes: string | null;
    grnItemId: string | null;
    /** The PO this LINE bills — one invoice may cover several. */
    poId: string | null;
    poItemId: string | null;
    /** Why its price must not be remembered: MATCH / UNIT <unit> / null. */
    priceDoubt: string | null;
    /** undefined = not sent (PUT keeps the old line's). */
    uom?: string | null;
    poQty?: number | null;
  }> } | { ok: false; error: string } {
  if (!Array.isArray(items)) {
    return { ok: false, error: "items must be an array" };
  }
  const rows: Array<{
    id: string;
    materialCode: string | null;
    materialName: string;
    supplierSku: string | null;
    qty: number;
    unitPriceSen: number;
    lineTotalSen: number;
    discountSen: number;
    taxSen: number;
    lineType: PurchaseInvoiceItemLineType;
    notes: string | null;
    grnItemId: string | null;
    poId: string | null;
    poItemId: string | null;
    priceDoubt: string | null;
    uom?: string | null;
    poQty?: number | null;
  }> = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i] as PurchaseInvoiceItemInput;
    if (!it || typeof it !== "object") {
      return { ok: false, error: `items[${i}]: not an object` };
    }
    const qty = Number(it.qty);
    // NOT Math.round. A unit price is a RATE that gets multiplied by qty, so
    // rounding it here multiplies the error by the quantity: OCEAN SKY invoice
    // 2608-461 is "600 PCS @ 0.05500 = 33.00", and whole-sen rounding turned
    // RM0.055 into RM0.06 and the line into RM36.00. Keep two decimals of sen
    // (= four of ringgit, which is what suppliers quote at); the LINE TOTAL
    // below still lands on whole sen, because that is money that changes hands.
    const unitPriceSen = roundUnitPriceSen(Number(it.unitPriceSen));
    const materialName = String(it.materialName ?? "").trim();
    if (!materialName) {
      return { ok: false, error: `items[${i}]: materialName is required` };
    }
    if (!Number.isFinite(qty) || qty < 0) {
      return { ok: false, error: `items[${i}]: qty must be >= 0` };
    }
    if (!Number.isFinite(unitPriceSen) || unitPriceSen < 0) {
      return { ok: false, error: `items[${i}]: unitPriceSen must be >= 0` };
    }
    const lineType = (it.lineType ?? "STOCKED") as PurchaseInvoiceItemLineType;
    if (!VALID_LINE_TYPES.includes(lineType)) {
      return {
        ok: false,
        error: `items[${i}]: lineType must be one of ${VALID_LINE_TYPES.join(", ")}`,
      };
    }
    const matCode = it.materialCode == null ? null : String(it.materialCode).trim() || null;
    const supSku = it.supplierSku == null ? null : String(it.supplierSku).trim() || null;
    const grnItemId =
      it.grnItemId == null || String(it.grnItemId).trim() === ""
        ? null
        : String(it.grnItemId).trim();
    const taxSenIn = Math.round(Number(it.taxSen ?? 0));
    const taxSen = Number.isFinite(taxSenIn) && taxSenIn >= 0 ? taxSenIn : 0;
    // Round ONCE, on the product — never the rate first. 600 x 5.5 sen is
    // 3300 sen = RM33.00, which is exactly what the supplier billed. The
    // per-line discount (DEV-14) comes off that, clamped to [0, gross].
    const { discountSen, lineTotalSen } = discountedLineSen(qty, unitPriceSen, Number(it.discountSen));
    rows.push({
      id: `pii-${crypto.randomUUID().slice(0, 8)}`,
      materialCode: matCode,
      materialName,
      supplierSku: supSku,
      qty,
      unitPriceSen,
      lineTotalSen,
      discountSen,
      taxSen,
      lineType,
      notes: it.notes == null ? null : String(it.notes),
      grnItemId,
      poId: it.poId == null ? null : String(it.poId).trim() || null,
      poItemId: it.poItemId == null ? null : String(it.poItemId).trim() || null,
      uom: it.uom === undefined ? undefined : it.uom == null ? null : String(it.uom),
      poQty: it.poQty === undefined ? undefined : it.poQty == null ? null : Number(it.poQty),
      priceDoubt:
        it.unverifiedMatch === true
          ? "MATCH"
          : typeof it.readUnit === "string" && it.readUnit.trim()
            ? `UNIT ${it.readUnit.trim().slice(0, 20).toUpperCase()}`
            : null,
    });
  }
  return { ok: true, rows };
}

/** Only a confirmed invoice sets a supplier's price; DRAFT and CANCELLED do not. */
const isConfirmedPi = (status: unknown) => ["CONFIRMED", "PARTIAL_PAID", "PAID"].includes(String(status ?? ""));

/** A line's (internal code, supplier code) pair, as the binding learner keys it. */
function supplierPairKey(materialCode: string | null, supplierSku: string | null): string {
  return `${(materialCode ?? "").trim().toUpperCase()}\u0000${(supplierSku ?? "").trim().toUpperCase()}`;
}

// Duplicate supplier document (owner 2026-07; widened 2026-11-08 from the Houzs
// review). The same supplier invoice / DO number on two live PIs of one
// supplier is a re-scan or double entry — paying it twice is the risk. The
// numbers compare with case and spaces ignored ("INV 001" = "inv001"), and
// BOTH fields are searched because OCR sometimes files one under the other.
// `excludeId` leaves the invoice being edited out of its own check.
export { normSupplierDocNo };

export async function findDuplicateSupplierDoc(
  db: D1Database,
  supplierId: string,
  nums: readonly (string | null | undefined)[],
  excludeId: string | null = null,
): Promise<{ piNo: string; matched: string } | null> {
  const wanted = [...new Set(nums.map(normSupplierDocNo).filter(Boolean))];
  if (!supplierId || wanted.length === 0) return null;
  const ph = wanted.map(() => "?").join(", ");
  const N = (col: string) => `REPLACE(UPPER(TRIM(COALESCE(${col}, ''))), ' ', '')`;
  const row = await db
    .prepare(
      `SELECT piNo, supplier_invoice_no AS "supplierInvoiceNo", supplier_do_no AS "supplierDoNo"
         FROM purchase_invoices
        WHERE supplierId = ?
          AND status <> 'CANCELLED'
          ${excludeId ? "AND id <> ?" : ""}
          AND (${N("supplier_invoice_no")} IN (${ph}) OR ${N("supplier_do_no")} IN (${ph}))
        LIMIT 1`,
    )
    .bind(supplierId, ...(excludeId ? [excludeId] : []), ...wanted, ...wanted)
    .first<{ piNo: string; supplierInvoiceNo: string | null; supplierDoNo: string | null }>();
  if (!row) return null;
  const hit = [row.supplierInvoiceNo, row.supplierDoNo].find((n) => n && wanted.includes(normSupplierDocNo(n)));
  return { piNo: row.piNo, matched: hit ?? String(nums.find(Boolean) ?? "") };
}

export const duplicateSupplierDocMessage = (d: { piNo: string; matched: string }) =>
  `Supplier document "${d.matched}" is already on ${d.piNo} for this supplier — looks like a duplicate. Void that PI first, or change the number if it's genuinely a different document.`;

async function loadItemsForPI(
  db: D1Database,
  piId: string,
): Promise<PurchaseInvoiceItem[]> {
  const res = await db
    .prepare(
      "SELECT * FROM purchase_invoice_items WHERE pi_id = ? ORDER BY created_at ASC, id ASC",
    )
    .bind(piId)
    .all<PurchaseInvoiceItemRow>();
  return (res.results ?? []).map(rowToItem);
}

// The ordered price next to the billed price (Houzs review, owner 2026-11-08).
// Read live from the PO line the PI line names (po_item_id); a line without
// one falls back to the PO's line with the same material code when exactly
// one such line exists. Stock is valued at the PI price either way (owner:
// "入库应该根据PI 的价格") — this is display only.
export async function attachPoPrices(db: D1Database, items: PurchaseInvoiceItem[]): Promise<PurchaseInvoiceItem[]> {
  const poIds = [...new Set(items.map((i) => i.poId).filter((x): x is string => !!x))];
  if (poIds.length === 0) return items;
  try {
    const ph = poIds.map(() => "?").join(",");
    const res = await db
      .prepare(
        `SELECT poi.id, poi.purchaseOrderId AS "poId", poi.material_code AS "mc", poi.unitPriceSen AS "price", poi.unit AS "unit"
           FROM purchase_order_items poi WHERE poi.purchaseOrderId IN (${ph})`,
      )
      .bind(...poIds)
      .all<{ id: string | number; poId: string; mc: string | null; price: number | null; unit: string | null }>();
    const rows = res.results ?? [];
    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const norm = (s: string | null | undefined) => (s ?? "").trim().toUpperCase();
    return items.map((it) => {
      if (!it.poId) return it;
      const own = it.poItemId ? byId.get(String(it.poItemId)) : undefined;
      if (own) return { ...it, poUnitPriceSen: Number(own.price) || 0, poUnit: own.unit ?? null };
      const code = norm(it.materialCode);
      const same = code ? rows.filter((r) => r.poId === it.poId && norm(r.mc) === code) : [];
      return same.length === 1 ? { ...it, poUnitPriceSen: Number(same[0].price) || 0, poUnit: same[0].unit ?? null } : it;
    });
  } catch (e) {
    console.warn("[purchase-invoices] PO price lookup failed:", e instanceof Error ? e.message : e);
    return items;
  }
}

// The material's base unit, for lines with no billed unit and no PO line unit
// (the PI detail export's last UOM fallback). Display only.
export async function attachMaterialUnits(
  db: D1Database,
  orgId: string,
  items: PurchaseInvoiceItem[],
): Promise<PurchaseInvoiceItem[]> {
  const codes = [...new Set(items.map((i) => (i.materialCode ?? "").trim().toUpperCase()).filter(Boolean))];
  if (codes.length === 0) return items;
  try {
    // D1 caps bound parameters at 100 per statement: orgId + 90 codes per query.
    const chunks: string[][] = [];
    for (let i = 0; i < codes.length; i += 90) chunks.push(codes.slice(i, i + 90));
    const results = await Promise.all(
      chunks.map((chunk) =>
        db
          .prepare(
            `SELECT itemCode, baseUOM FROM raw_materials WHERE orgId = ? AND UPPER(TRIM(itemCode)) IN (${chunk.map(() => "?").join(",")})`,
          )
          .bind(orgId, ...chunk)
          .all<{ itemCode: string | null; baseUOM: string | null }>(),
      ),
    );
    const units = rmUnitMap(results.flatMap((r) => r.results ?? []));
    return items.map((it) => ({ ...it, materialUnit: units.get((it.materialCode ?? "").trim().toUpperCase()) ?? null }));
  } catch (e) {
    console.warn("[purchase-invoices] material unit lookup failed:", e instanceof Error ? e.message : e);
    return items;
  }
}

// ---------------------------------------------------------------------------
// Convert-chain RESTORE: build the UPDATE statements that decrement
// grn_items.invoiced_qty for every PI line that was sourced from a GRN line.
// Used on PI delete and on PI cancel so the consumed GRN qty becomes
// available again. Reads the line's grn_item_id (dual-keyed) and clamps each
// decrement so a double-restore can't drive invoiced_qty below 0.
// Returns prepared statements to run in the caller's batch (atomic with the
// delete / status flip).
// ---------------------------------------------------------------------------
async function buildGrnRestoreStatements(
  db: D1Database,
  piId: string,
): Promise<D1PreparedStatement[]> {
  const linesRes = await db
    .prepare(
      "SELECT grn_item_id, qty FROM purchase_invoice_items WHERE pi_id = ?",
    )
    .bind(piId)
    .all<{ grn_item_id?: string | null; grnItemId?: string | null; qty: number }>();
  const lines = linesRes.results ?? [];

  // Group requested qty by grn_item_id so we can clamp against the CURRENT
  // invoiced_qty per GRN line (multiple PI lines could point at one GRN line).
  const wantByGrnItem = new Map<string, number>();
  for (const ln of lines) {
    const giId = ln.grnItemId ?? ln.grn_item_id ?? null;
    if (!giId) continue;
    const q = Number(ln.qty) || 0;
    if (q <= 0) continue;
    wantByGrnItem.set(String(giId), (wantByGrnItem.get(String(giId)) ?? 0) + q);
  }
  if (wantByGrnItem.size === 0) return [];

  const statements: D1PreparedStatement[] = [lockReceiptLines(db, [...wantByGrnItem.keys()])];
  for (const [giId, want] of wantByGrnItem) {
    const gi = await db
      .prepare("SELECT invoiced_qty FROM grn_items WHERE id = ?")
      .bind(giId)
      .first<{ invoiced_qty?: number | null; invoicedQty?: number | null }>();
    const current = Number(gi?.invoicedQty ?? gi?.invoiced_qty ?? 0) || 0;
    const dec = clampDecrement(current, want);
    if (dec <= 0) continue;
    statements.push(billReceiptLine(db, giId, -dec));
  }
  return statements;
}

// ---------------------------------------------------------------------------
// Convert-chain CEILING guard for an items-replace edit. When a PI's lines are
// rewritten (DRAFT or CONFIRMED), the OLD GRN consumption is given back and the
// NEW lines re-consume. This verifies the NEW consumption can't push any GRN
// line's invoiced_qty past its acceptedQty — the invoice must never claim more
// than the GRN received.
//
// Per GRN line: projected = (currentInvoiced − thisPI'sOldQty) + thisPI'sNewQty
// must be ≤ acceptedQty. We subtract this PI's own old consumption because the
// edit replaces it (it does NOT stack on top of the existing rows).
// ---------------------------------------------------------------------------
// The inverse of buildGrnRestoreStatements: an unvoid re-claims the quantity
// the void handed back. It can only do that if the receipt still has the room —
// while the invoice sat cancelled, another invoice may have billed those lines.
// Refusing is the only safe answer: silently clamping would restore an invoice
// whose lines no longer add up to what it charges.
// ---------------------------------------------------------------------------
async function buildGrnReconsumeStatements(
  db: D1Database,
  piId: string,
): Promise<{ ok: true; statements: D1PreparedStatement[]; lines: string[] } | { ok: false; error: string }> {
  const linesRes = await db
    .prepare(
      "SELECT grn_item_id, qty, materialName FROM purchase_invoice_items WHERE pi_id = ?",
    )
    .bind(piId)
    .all<{
      grn_item_id?: string | null;
      grnItemId?: string | null;
      qty: number;
      materialName?: string | null;
    }>();

  const wantByGrnItem = new Map<string, { qty: number; name: string }>();
  for (const ln of linesRes.results ?? []) {
    const giId = ln.grnItemId ?? ln.grn_item_id ?? null;
    if (!giId) continue;
    const q = Number(ln.qty) || 0;
    if (q <= 0) continue;
    const prev = wantByGrnItem.get(String(giId));
    wantByGrnItem.set(String(giId), {
      qty: (prev?.qty ?? 0) + q,
      name: prev?.name ?? String(ln.materialName ?? "line"),
    });
  }
  if (wantByGrnItem.size === 0) return { ok: true, statements: [], lines: [] };

  // Goods sent back off the receipt while the invoice was cancelled are gone, and no debit note can ever credit them.
  const returned = await loadGrnReturnedBeforeBilling(db, [...wantByGrnItem.keys()]);
  const room = receiptRoomStatements(db, [...wantByGrnItem.keys()]);
  const statements: D1PreparedStatement[] = [...room.lock];
  for (const [giId, { qty, name }] of wantByGrnItem) {
    const gi = await db
      .prepare("SELECT acceptedQty, invoiced_qty FROM grn_items WHERE id = ?")
      .bind(giId)
      .first<{
        acceptedQty?: number | null;
        accepted_qty?: number | null;
        invoiced_qty?: number | null;
        invoicedQty?: number | null;
      }>();
    if (!gi) {
      return {
        ok: false,
        error: `Line "${name}": the goods receipt for this invoice was deleted, so the invoice can't be restored. Bill the order again on a new invoice instead.`,
      };
    }
    const accepted = Number(gi.acceptedQty ?? gi.accepted_qty ?? 0) || 0;
    const invoiced = Number(gi.invoicedQty ?? gi.invoiced_qty ?? 0) || 0;
    if (roundReturnQty(invoiced + qty - accepted) > 0) {
      return {
        ok: false,
        error: `Line "${name}": another invoice has billed this goods receipt since the void — only ${roundReturnQty(accepted - invoiced)} of the ${roundReturnQty(qty)} needed is still available (received ${roundReturnQty(accepted)}, already billed ${roundReturnQty(invoiced)}).${await draftHold(db, { grnItemIds: [giId] }, piId)}`,
      };
    }
    const back = returned.get(giId) ?? 0;
    if (back > 0 && roundReturnQty(invoiced + qty + back - accepted) > 0) {
      return {
        ok: false,
        error: `Line "${name}": ${roundReturnQty(back)} went back to the supplier from the goods receipt since the void (${(await returnsOffReceipt(db, giId)).join(", ")}), so only ${roundReturnQty(accepted - invoiced - back)} of the ${roundReturnQty(qty)} on this invoice can still be billed. Bill those on a new invoice, or delete the return first if it is still open.`,
      };
    }
    statements.push(billReceiptLine(db, giId, qty));
  }
  statements.push(...room.check);
  return { ok: true, statements, lines: [...wantByGrnItem.keys()] };
}

// ---------------------------------------------------------------------------
// A PI line drawn off a GRN line must bill the SAME material (Houzs review,
// owner 2026-11-08). Otherwise "10 m of PC151-01" received could be billed as
// 10 m of a dearer fabric and still pass the quantity ceiling. Codes compare
// trimmed and case-blind; a PO line's code may live in the name as
// "CODE - DESCRIPTION", so that prefix counts. When either side has no code
// at all there is nothing to compare and the line passes.
export function piGrnMaterialMismatch(
  pi: { materialCode?: string | null; materialName?: string | null },
  grn: { materialCode?: string | null; material_code?: string | null; materialName?: string | null },
): string | null {
  const codeOf = (code: string | null | undefined, name: string | null | undefined) => {
    const c = (code ?? "").trim();
    if (c) return c.toUpperCase();
    const n = name ?? "";
    const i = n.indexOf(" - ");
    return i > 0 ? n.slice(0, i).trim().toUpperCase() : "";
  };
  const a = codeOf(pi.materialCode, pi.materialName);
  const b = codeOf(grn.materialCode ?? grn.material_code, grn.materialName);
  if (!a || !b || a === b) return null;
  return `Line "${pi.materialName || a}" bills ${a}, but the goods-receipt line it draws from received ${b}. Pick the matching GRN line or correct the material.`;
}

// ---------------------------------------------------------------------------
async function checkInvoicedQtyCeilingAfterEdit(
  db: D1Database,
  piId: string,
  newRows: Array<{ grnItemId: string | null; qty: number; materialName: string; materialCode?: string | null }>,
): Promise<{ ok: true } | { ok: false; error: string; name: string; remaining?: number }> {
  // Same material as the GRN line, checked per row before the qty ceiling.
  // A row the edit leaves as it was (same GRN line, same code) is not
  // re-judged, so an older invoice saved before this rule stays editable.
  const kept = new Set(
    ((await db
      .prepare("SELECT grn_item_id, material_code FROM purchase_invoice_items WHERE pi_id = ?")
      .bind(piId)
      .all<{ grn_item_id?: string | null; grnItemId?: string | null; material_code?: string | null; materialCode?: string | null }>())
      .results ?? []
    ).map((l) => `${l.grnItemId ?? l.grn_item_id ?? ""}|${(l.materialCode ?? l.material_code ?? "").trim().toUpperCase()}`),
  );
  for (const r of newRows) {
    if (!r.grnItemId) continue;
    if (kept.has(`${r.grnItemId}|${(r.materialCode ?? "").trim().toUpperCase()}`)) continue;
    const g = await db
      .prepare("SELECT materialCode, materialName FROM grn_items WHERE id = ?")
      .bind(r.grnItemId)
      .first<{ materialCode?: string | null; material_code?: string | null; materialName?: string | null }>();
    const bad = g ? piGrnMaterialMismatch(r, g) : null;
    if (bad) return { ok: false, error: bad, name: r.materialName };
  }
  // New requested qty per GRN line.
  const newByGrnItem = new Map<string, { qty: number; name: string }>();
  for (const r of newRows) {
    if (!r.grnItemId || r.qty <= 0) continue;
    const prev = newByGrnItem.get(r.grnItemId);
    newByGrnItem.set(r.grnItemId, {
      qty: (prev?.qty ?? 0) + r.qty,
      name: prev?.name ?? r.materialName,
    });
  }
  if (newByGrnItem.size === 0) return { ok: true };

  // This PI's CURRENT (pre-edit) qty per GRN line — the consumption the edit
  // releases.
  const oldLinesRes = await db
    .prepare(
      "SELECT grn_item_id, qty FROM purchase_invoice_items WHERE pi_id = ?",
    )
    .bind(piId)
    .all<{ grn_item_id?: string | null; grnItemId?: string | null; qty: number }>();
  const oldByGrnItem = new Map<string, number>();
  for (const ln of oldLinesRes.results ?? []) {
    const giId = ln.grnItemId ?? ln.grn_item_id ?? null;
    if (!giId) continue;
    oldByGrnItem.set(String(giId), (oldByGrnItem.get(String(giId)) ?? 0) + (Number(ln.qty) || 0));
  }

  for (const [giId, { qty: newQty, name }] of newByGrnItem) {
    const gi = await db
      .prepare("SELECT acceptedQty, invoiced_qty FROM grn_items WHERE id = ?")
      .bind(giId)
      .first<{
        acceptedQty?: number | null;
        accepted_qty?: number | null;
        invoiced_qty?: number | null;
        invoicedQty?: number | null;
      }>();
    if (!gi) {
      return {
        ok: false,
        name,
        error: `Line "${name}": its goods receipt line no longer exists. Delete this draft, then bill the order again.`,
      };
    }
    // HK-0096 — goods returned off the GRN before billing are not billable.
    const accepted =
      (Number(gi.acceptedQty ?? gi.accepted_qty ?? 0) || 0) -
      ((await loadGrnReturnedBeforeBilling(db, [giId])).get(giId) ?? 0);
    const currentInvoiced = Number(gi.invoicedQty ?? gi.invoiced_qty ?? 0) || 0;
    const oldThisPi = oldByGrnItem.get(giId) ?? 0;
    const otherPIs = roundReturnQty(currentInvoiced - oldThisPi);
    const remaining = roundReturnQty(accepted - otherPIs);
    if (roundReturnQty(newQty) > remaining) {
      return {
        ok: false,
        name,
        remaining,
        error: `Line "${name}": invoicing ${roundReturnQty(newQty)} would exceed the ${remaining} still available on its goods receipt (received ${roundReturnQty(accepted)}, billed elsewhere ${otherPIs}). Keep this line at ${remaining}, and bill the rest on a new invoice once it has been received.${await draftHold(db, { grnItemIds: [giId] }, piId)}`,
      };
    }
  }
  return { ok: true };
}

/**
 * A confirmed invoice's line was linked to a goods receipt by the system, and is billed for more than that receipt
 * holds. The extra goes on the order's other receipts, as it does when an invoice is confirmed. Null when they do not
 * hold all of it.
 */
async function spreadGrownLines(db: D1Database, rows: PiLineRows, oldLines: PurchaseInvoiceItemRow[]): Promise<PiLineRows | null> {
  const receipts = await loadReceiptLines(db, [...new Set(rows.map((r) => r.poId).filter((x): x is string => !!x))]);
  const room = new Map(receipts.map((r) => [r.id, r.free]));
  for (const l of oldLines) {
    const on = String(l.grnItemId ?? l.grn_item_id ?? "");
    if (room.has(on)) room.set(on, roundReturnQty((room.get(on) ?? 0) + (Number(l.qty) || 0)));
  }
  type Part = { grnItemId: string | null; qty: number };
  const parts = new Map<string, Part[]>();
  for (const r of rows) {
    if (!r.grnItemId || !room.has(r.grnItemId) || r.uom || !(r.qty > 0)) continue;
    const kept = Math.min(r.qty, room.get(r.grnItemId) ?? 0);
    room.set(r.grnItemId, roundReturnQty((room.get(r.grnItemId) ?? 0) - kept));
    const extra = roundReturnQty(r.qty - kept);
    if (extra > 0) parts.set(r.id, [...(kept > 0 ? [{ grnItemId: r.grnItemId, qty: kept }] : []), { grnItemId: null, qty: extra }]);
  }
  if (parts.size === 0) return null;
  const extras = rows.filter((r) => parts.has(r.id)).map((r) => ({ ...r, grnItemId: null, qty: parts.get(r.id)?.at(-1)?.qty ?? 0 }));
  const plan = planReceiptLinks(extras, receipts.map((r) => ({ ...r, free: room.get(r.id) ?? 0, returned: 0 })));
  for (const e of extras) {
    const found = plan.get(e.id);
    if (!found || found.some((p) => !p.grnItemId)) return null;
    parts.set(e.id, [...(parts.get(e.id) ?? []).slice(0, -1), ...found]);
  }
  return rows.flatMap((r) => {
    const mine = parts.get(r.id);
    if (!mine) return [r];
    const money = shareMoney([r.lineTotalSen, r.discountSen, r.taxSen], mine);
    return mine.map((p, i) => ({
      ...r,
      id: i === 0 ? r.id : `pii-${crypto.randomUUID().slice(0, 8)}`,
      grnItemId: p.grnItemId,
      qty: p.qty,
      lineTotalSen: money[i][0],
      discountSen: money[i][1],
      taxSen: money[i][2],
    }));
  });
}

// Generate next PI number for the current YYMM. Pattern: PI-YYMM-NNN — the
// prefix is Finance Settings' (Document Numbering, 2026-10-20).
async function generatePiNo(db: D1Database): Promise<string> {
  return nextSelfNumber(db, "PI");
}

/**
 * What each invoice holds of tools and machine parts (stock groups Equipment and
 * Maintenance), SST included. Owner 2027-01-01: Costing's Materials do not count them.
 */
async function equipmentAndMaintenanceByInvoice(db: D1Database): Promise<Map<string, number>> {
  const res = await db
    .prepare(
      `SELECT pi_id AS "piId", SUM(COALESCE(line_total_sen, 0) + COALESCE(tax_sen, 0)) AS "sen"
         FROM purchase_invoice_items
        WHERE material_code IN (SELECT item_code FROM raw_materials WHERE item_group IN ('EQUIPMEN', 'MAINTENA'))
        GROUP BY pi_id`,
    )
    .all<{ piId: string; sen: number | string | null }>();
  return new Map((res.results ?? []).map((r) => [r.piId, Number(r.sen) || 0]));
}

// ---------------------------------------------------------------------------
// GET /api/purchase-invoices — list with optional filters.
//   ?status=DRAFT,CONFIRMED  (CSV)
//   ?supplierId=...
//   ?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD  (filters invoiceDate)
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  const refused = await requireAnyRead(c, PURCHASE_INVOICES_READ, ["operations"]);
  if (refused) return refused;
  const db = c.var.DB;
  // Opening the list is enough to widen the unit-price column. Cheap after the
  // first time (one catalogue read, no DDL), and it removes the dependency on
  // somebody saving a document before the schema fix reaches production.
  await ensureUnitPricePrecision(db);
  const statusParam = c.req.query("status") ?? "";
  const supplierIdParam = c.req.query("supplierId") ?? "";
  const dateFrom = c.req.query("dateFrom") ?? "";
  const dateTo = c.req.query("dateTo") ?? "";

  const wheres: string[] = [];
  const binds: (string | number)[] = [];
  if (statusParam) {
    const statuses = statusParam.split(",").map((s) => s.trim()).filter(Boolean);
    if (statuses.length > 0) {
      wheres.push(`status IN (${statuses.map(() => "?").join(",")})`);
      binds.push(...statuses);
    }
  }
  if (supplierIdParam) {
    wheres.push("supplierId = ?");
    binds.push(supplierIdParam);
  }
  if (dateFrom) {
    wheres.push("invoiceDate >= ?");
    binds.push(dateFrom);
  }
  if (dateTo) {
    wheres.push("invoiceDate <= ?");
    binds.push(dateTo);
  }
  const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(" AND ")}` : "";
  const sql = `SELECT * FROM purchase_invoices ${whereSql} ORDER BY invoiceDate DESC, piNo DESC`;
  const stmt = binds.length > 0 ? db.prepare(sql).bind(...binds) : db.prepare(sql);
  const res = await stmt.all<PurchaseInvoiceRow>();
  const full = (res.results ?? []).map(rowToPI);
  // ?slim=1 — header summary only, for the dashboards (Costing / Purchasing
  // panels, phone Operations view). They aggregate spend / owed per day and
  // list a handful of columns in a drill, so the fat fields (remarks, FX,
  // GRN / supplier references, source document) are dead weight:
  // the full list is the single largest payload those views download, and it
  // also has to fit the localStorage fetch cache. Same handler, same filters,
  // same RBAC — only the projection changes.
  if (c.req.query("slim") === "1") {
    const notMaterial = await equipmentAndMaintenanceByInvoice(db);
    return c.json({
      success: true,
      data: full.map((p) => ({
        id: p.id,
        piNo: p.piNo,
        invoiceDate: p.invoiceDate,
        dueDate: p.dueDate,
        amountSen: p.amountSen,
        // The SST inside amountSen: Costing's popup shows it as its own line.
        taxSen: p.taxSen,
        // Equipment and maintenance inside amountSen: Costing leaves them out.
        notMaterialSen: notMaterial.get(p.id) ?? 0,
        paidAmountSen: p.paidAmountSen,
        status: p.status,
        supplierName: p.supplierName,
      })),
    });
  }
  return c.json({ success: true, data: full });
});

// ---------------------------------------------------------------------------
// GET /api/purchase-invoices/:id
//
// Reverse links (owner 2026-08-01):
//   • linkedPayments — supplier_payments.purchase_invoice_id points AT the PI,
//     so cash-out was only visible from the payments list. A PI could be fully
//     settled and its own page gave no indication a payment existed; AP had to
//     open the supplier-payments screen to find out. idx_supplier_payments_pi
//     already exists (0119), so this is one index seek.
//   • linkedGRNs — the PI stores grn_id (the GRN it was raised from), which is
//     a FORWARD key, but the PI page had no way to resolve it to a document, so
//     it downloaded the ENTIRE /api/grn list and matched client-side. It also
//     lists GRNs reached through the lines' grn_item_id and the PI's own
//     auto-receipt ("grn-pi-<piId>"), which never set grn_id.
// Same `Promise.all` + `linkedX` shape as sales-orders.ts GET /:id.
// ---------------------------------------------------------------------------
// GET /api/purchase-invoices/auto-grn-preview?from=YYYY-MM-DD — read-only:
// what auto stock-in would receive for confirmed invoices since `from` that
// have no receipt yet (the April-October 2026 gap, for the owner to approve).
// GET  /api/purchase-invoices/auto-grn-link-backfill — read-only preview.
// POST /api/purchase-invoices/auto-grn-link-backfill?confirm=LINK_AUTO_GRNS —
// writes it. Links system GRNs made before #1218 back to their invoice
// (owner approved 2026-11-10): untouched GRN lines get invoiced_qty = their
// received qty; an unambiguous PI line gets its grn_item_id. Lines another
// invoice already billed are never touched and are listed for the owner.
app.get("/auto-grn-link-backfill", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "read");
  if (denied) return denied;
  await ensurePiMigrations(c.var.DB);
  return c.json({ success: true, data: await backfillAutoGrnLinks(c.var.DB, getOrgId(c), false) });
});
app.post("/auto-grn-link-backfill", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "update");
  if (denied) return denied;
  if (c.req.query("confirm") !== "LINK_AUTO_GRNS") {
    return c.json({ success: false, error: "Preview with GET first, then POST with ?confirm=LINK_AUTO_GRNS" }, 400);
  }
  await ensurePiMigrations(c.var.DB);
  return c.json({ success: true, data: await backfillAutoGrnLinks(c.var.DB, getOrgId(c), true) });
});

app.get("/auto-grn-preview", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "read");
  if (denied) return denied;
  const from = (c.req.query("from") ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    return c.json({ success: false, error: "from=YYYY-MM-DD is required" }, 400);
  }
  await ensurePiMigrations(c.var.DB);
  return c.json({ success: true, data: await previewPiAutoGrn(c.var.DB, getOrgId(c), from) });
});

app.get("/:id", async (c) => {
  const refused = await requireAnyRead(c, PURCHASE_INVOICES_READ, ["operations"]);
  if (refused) return refused;
  const id = c.req.param("id");
  const db = c.var.DB;
  const row = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!row) return c.json({ success: false, error: "PI not found" }, 404);
  const projected = rowToPI(row);
  const [items, linkedPayments, linkedGRNs] = await Promise.all([
    loadItemsForPI(db, id)
      .then((its) => attachPoPrices(db, its))
      .then((its) => attachMaterialUnits(db, getOrgId(c), its))
      .then(async (its) => {
        const auto = row.status === "CONFIRMED" ? await autoReceiptItemIds(db, id) : new Set<string>();
        return its.map((i) => ({ ...i, autoReceived: !!i.grnItemId && auto.has(String(i.grnItemId)) }));
      }),
    (async () => {
      // BUG-2026-12-02-695: a voided payment's row is kept (unvoid re-reads it), so
      // the page added it to "Paid to date". Return its state, drop DELETED like
      // GET /api/supplier-payments does, and let the page count ACTIVE only.
      const res = await db
        .prepare(
          `SELECT sp.id AS id, sp.payment_no AS payment_no, sp.date AS date,
                  sp.amount_sen AS amount_sen, sp.method AS method, sp.reference AS reference,
                  dl.state AS lifecycleState
             FROM supplier_payments sp
             LEFT JOIN document_lifecycle dl
                    ON dl.sourceType = 'supplier_payment'
                   AND dl.sourceId = sp.payment_no
                   AND dl.orgId = sp.org_id
            WHERE sp.purchase_invoice_id = ? AND (dl.state IS NULL OR dl.state <> 'DELETED')
            ORDER BY sp.date`,
        )
        .bind(id)
        .all<Record<string, string | number | null>>();
      return (res.results ?? []).map((p) => ({
        id: String(p.id),
        paymentNo: String(p.paymentNo ?? p.payment_no ?? ""),
        date: String(p.date ?? ""),
        amountSen: Number(p.amountSen ?? p.amount_sen ?? 0),
        method: String(p.method ?? ""),
        reference: String(p.reference ?? ""),
        lifecycleState: String(p.lifecycleState ?? "ACTIVE"),
      }));
    })(),
    (async () => {
      // grn_id is set only on PIs raised from a GRN. A PI-first receipt
      // ("grn-pi-<piId>", pi-auto-grn.ts) never sets it; that link lives on the
      // lines (grn_item_id) or in the id itself, so read all three.
      const res = await db
        .prepare(
          `SELECT id, grnNumber, status, receiveDate, totalAmount
             FROM grns
            WHERE id = ? OR id = 'grn-pi-' || CAST(? AS TEXT)
               OR id IN (SELECT gi.grnId FROM grn_items gi
                           JOIN purchase_invoice_items pii ON pii.grn_item_id = CAST(gi.id AS TEXT)
                          WHERE pii.pi_id = ?)
            ORDER BY grnNumber`,
        )
        .bind(projected.grnId || "", id, id)
        .all<{
          id: string;
          grnNumber: string | null;
          status: string | null;
          receiveDate: string | null;
          totalAmount: number | null;
        }>();
      return (res.results ?? []).map((g) => ({
        id: g.id,
        grnNumber: g.grnNumber ?? "",
        status: g.status ?? "",
        receiveDate: g.receiveDate ?? null,
        totalAmount: g.totalAmount ?? 0,
      }));
    })(),
  ]);
  // Legacy synthesis: if header subtotal/tax are still 0 but a TAX line
  // exists (or the line items now carry per-line tax), surface a sensible
  // breakdown on the fly — read-only, no writes.
  if (projected.subtotalSen === 0 && projected.taxSen === 0 && items.length > 0) {
    const legacyTax = items
      .filter((i) => i.lineType === "TAX")
      .reduce((s, i) => s + (Number(i.lineTotalSen) || 0), 0);
    const perLineTax = items.reduce((s, i) => s + (Number(i.taxSen) || 0), 0);
    const goodsTotal = items
      .filter((i) => i.lineType !== "TAX")
      .reduce((s, i) => s + (Number(i.lineTotalSen) || 0), 0);
    const synthTax = perLineTax || legacyTax;
    if (synthTax > 0 || goodsTotal !== projected.amountSen) {
      projected.taxSen = synthTax;
      projected.subtotalSen = projected.amountSen - synthTax;
    }
  }
  return c.json({
    success: true,
    data: { ...projected, items },
    linkedPayments,
    linkedGRNs,
  });
});

// ---------------------------------------------------------------------------
// POST /api/purchase-invoices — create from a PO (or standalone).
// Body: { purchaseOrderId?, supplierId, supplierName, invoiceDate, dueDate,
//         amountSen, remarks?, status? (default DRAFT) }
// PO denorm fields (poRef) auto-resolved when purchaseOrderId is given.
// ---------------------------------------------------------------------------
/**
 * A supplier invoice cannot be dated after the day it was keyed in.
 *
 * Owner 2026-08-05, on PI-2608-009: entered 1 August with invoice_date
 * 2026-09-03 — 33 days in the future. The supplier's own numbering
 * (SMI2608-055 — the 2608 is the month) says August, so it is a keying
 * slip on the month digit.
 *
 * It matters beyond a wrong figure: the payment term runs from THIS date
 * (that PI's due date landed on 31 October instead of 30 September), so a
 * slip here is a month of late payment nobody notices until the supplier
 * chases. One row in 350 today; the check costs nothing and stops the next.
 *
 * A small forward tolerance is allowed for timezone skew — the server is UTC
 * and Malaysia is UTC+8, so an invoice keyed this evening MYT can legitimately
 * carry tomorrow's date by the server's clock.
 */
function futureInvoiceDate(date: string | undefined | null): string | null {
  const d = (date ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const limit = new Date(Date.now() + 36 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  return d > limit ? d : null;
}

/**
 * THE purchase-order invoicing ceiling — one implementation, both invoice
 * paths (BUG-2026-08-07-003).
 *
 * A PI can reach a purchase order two ways: billed straight off the PO, or
 * billed off a GRN whose lines were received against that PO. Only the first
 * used to be capped by the order's own remaining quantity; the GRN path was
 * capped ONLY by `grn_items.accepted − invoiced_qty`. So 100 could be billed
 * off the PO and the same 100 billed again off the GRN — 200 of payable
 * against a 100 PO, with no 409 anywhere. The reverse order was already
 * caught, because already-invoiced below counts a GRN-sourced line through
 * `COALESCE(pii.po_id, pi.purchaseOrderId)`.
 *
 * Called once per purchase order with the lines that bill THAT order (a
 * supplier invoice routinely covers several — pooling them against the header
 * PO would over-invoice one and wrongly reject a line that is in budget on its
 * own). The requested quantity is aggregated PER MATERIAL CODE first: two
 * lines of the same material draw down one shared ceiling, and checking them
 * one at a time would let 60 + 60 through a remaining of 100.
 *
 * Nothing double-counts the invoice being created: it is not in the database
 * yet, so the already-invoiced sum covers only OTHER live invoices.
 */
type PoGuardRow = {
  materialCode: string | null;
  qty: number;
  /** The PO line this row bills, when known (T-006 R8). */
  poItemId?: string | null;
  /**
   * The row is a stocked line that names this PO itself (its own poId, or a
   * GRN line received against it) — not a fee line, and not a manual line that
   * only inherits the header PO. Such a row MUST land on a PO line.
   */
  linked?: boolean;
  name?: string | null;
};

/** A normalized invoice line, as the PO ceiling sees it. */
function poGuardRow(
  r: {
    materialCode: string | null;
    materialName: string;
    qty: number;
    lineType: PurchaseInvoiceItemLineType;
    poId: string | null;
    poItemId: string | null;
    grnItemId: string | null;
    uom?: string | null;
    poQty?: number | null;
  },
  /** The PO line the row's GRN line was received on. */
  grnPoItemId?: string | null,
  /** False where a poId alone says nothing: the re-line path (inherited, see
   *  PUT) and the GRN branch (capped by the receipt; pre-R8 GRN lines carry
   *  no po_item_id, so a blank-code one must not be refused). */
  ownPoIdCounts = true,
): PoGuardRow {
  return {
    materialCode: r.materialCode,
    // HK-0149: billed in another unit — counts the PO line's share it covers.
    qty: r.uom ? Number(r.poQty) || 0 : r.qty,
    poItemId: r.poItemId ?? grnPoItemId ?? null,
    linked: r.lineType === "STOCKED" && ownPoIdCounts && !!r.poId,
    name: r.materialName,
  };
}

type PoOver = { name: string; code: string; poNo: string | null; requested: number; remaining: number; ceiling: number; invoiced: number };

/** Billing on an order takes turns: whoever holds this lock sees every invoice that was confirmed or restored before. */
const lockOrderBilling = (db: D1Database, poId: string) =>
  db.prepare("SELECT pg_advisory_xact_lock(hashtext(?)::bigint)").bind(`po-billing:${poId}`);

/** The confirmed invoices, other than this one, that bill an item of an order. */
async function otherInvoicesOn(db: D1Database, poId: string, piId: string, code: string): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT DISTINCT pi.piNo AS "no" FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.pi_id
        WHERE COALESCE(pii.po_id, pi.purchaseOrderId) = ? AND pi.id <> ? AND pi.status NOT IN ('CANCELLED', 'DRAFT')
          AND (? = '' OR pii.material_code = ?) ORDER BY 1`,
    )
    .bind(poId, piId, code, code)
    .all<{ no: string }>();
  return (res.results ?? []).map((r) => r.no);
}

/**
 * The next step for an invoice that is already refused as it was saved. `lower` says how to bring it within the limit
 * while some quantity is still allowed; null when nothing is, so no edit can save.
 */
async function voidAndBillAgain(db: D1Database, piId: string, why: string, lower: string | null): Promise<string> {
  await ensurePurchaseReturnTables(db);
  const notes = await returnsWithDebitNote(db, piId);
  if (!lower) {
    const next = notes.length
      ? `A debit note was issued from it (${notes.join(", ")}), so it cannot be voided either: ask finance.`
      : "Void this invoice, then bill the order again.";
    return `${why}, so it cannot be edited and nothing was saved. ${next}`;
  }
  const otherwise = notes.length
    ? `A debit note was issued from this invoice (${notes.join(", ")}), so it cannot be voided: if that does not save, ask finance.`
    : "If the whole bill is wrong, void this invoice, then bill the order again.";
  return `${why}, so nothing was saved. ${lower} ${otherwise}`;
}

/**
 * An order's billed quantity, checked again inside the save that makes an invoice count: confirm, restore, and a
 * change to a confirmed one. The check when it was made was a look at that moment, and a draft can lie around while
 * another invoice bills the same goods. Same ceiling as then; the other drafts do not count here, or two drafts for the
 * same goods would keep each other from being confirmed. Run it after the receipt lines are locked, before the ledger.
 */
async function checkOrdersNotOverbilled(db: D1Database, piId: string, doing: "confirm" | "restore" | "save"): Promise<void> {
  const lines = (
    await db
      .prepare(
        `SELECT COALESCE(pii.po_id, pi.purchaseOrderId) AS "poId", COALESCE(pii.po_item_id, gi.po_item_id) AS "poItemId",
                pii.material_code AS "code", pii.material_name AS "name",
                CASE WHEN pii.uom IS NULL THEN pii.qty ELSE COALESCE(pii.po_qty, 0) END AS "qty"
           FROM purchase_invoice_items pii
           JOIN purchase_invoices pi ON pi.id = pii.pi_id
           LEFT JOIN grn_items gi ON CAST(gi.id AS TEXT) = pii.grn_item_id
          WHERE pii.pi_id = ?`,
      )
      .bind(piId)
      .all<{ poId: string | null; poItemId: string | null; code: string | null; name: string | null; qty: number }>()
  ).results ?? [];
  const poIds = [...new Set(lines.map((l) => l.poId).filter((x): x is string => !!x).map(String))].sort();
  if (poIds.length === 0) return;
  await db.batch(poIds.map((poId) => lockOrderBilling(db, poId)));
  for (const poId of poIds) {
    const rows = lines.filter((l) => String(l.poId) === poId).map((l) => ({ materialCode: l.code, qty: Number(l.qty) || 0, poItemId: l.poItemId, name: l.name }));
    const guard = await checkPoRemaining(db, poId, rows, piId, true);
    if (guard.ok || !guard.over) continue;
    const { name, code, poNo, requested, remaining, ceiling, invoiced } = guard.over;
    const on = await otherInvoicesOn(db, poId, piId, code);
    const next = {
      confirm: remaining > 0 ? `Lower it to ${remaining}, then confirm it.` : "If this draft bills the same goods again, delete it. If not, void the other invoice first.",
      restore: "Leave this invoice void, or void the other invoice first.",
      save: remaining > 0 ? `Lower it to ${remaining} and save again.` : "Take it off this invoice, or void the other invoice first.",
    }[doing];
    throw new InvoiceRefused(
      `"${code || name}": ${poNo ? `order ${poNo}` : "the purchase order"} allows ${ceiling} to be billed, and ${invoiced} ${invoiced === 1 ? "is" : "are"} already billed${on.length ? ` on ${on.join(", ")}` : ""}, so ${requested} on this invoice is too many. Nothing was saved. ${next}`,
    );
  }
}

/** Restoring an invoice bills its goods again, so they must still be in: every receipt it names, and its own stock-in. */
async function checkReceiptsPosted(db: D1Database, piId: string): Promise<void> {
  const gone = await db
    .prepare(
      `SELECT g.grnNumber AS "no", g.status AS "status" FROM grns g
        WHERE (g.id = ? OR g.id IN (SELECT gi.grnId FROM grn_items gi JOIN purchase_invoice_items pii ON pii.grn_item_id = CAST(gi.id AS TEXT) WHERE pii.pi_id = ?))
          AND UPPER(COALESCE(g.status, '')) NOT IN ('POSTED', 'CONFIRMED')
        ORDER BY 1 LIMIT 1`,
    )
    .bind(autoGrnIdForPi(piId), piId)
    .first<{ no: string; status: string | null }>();
  if (!gone) return;
  const was = String(gone.status ?? "").toUpperCase() === "CANCELLED" ? "was cancelled" : "is no longer posted";
  throw new InvoiceRefused(`The goods receipt for this invoice (${gone.no}) ${was}, so the invoice can't be restored. Bill the order again on a new invoice instead.`);
}

/**
 * Per order line: goods that came in, went back from an invoice and were not replaced, while an invoice still bills
 * them. That invoice is the one they went back from, or, once it is cancelled, one that bills at least as much: this one
 * (`requested`) or a confirmed one. A bill for only the goods that were kept gets no more room.
 */
async function returnedStillBilled(
  db: D1Database,
  poId: string,
  piId: string | null,
  requested: ReadonlyMap<string, number>,
  bucketFor: (poItemId: string | null | undefined, code: string | null | undefined) => string | undefined,
): Promise<Map<string, number>> {
  const rows =
    (
      await db
        .prepare(
          `SELECT pii.pi_id AS "piId", pi.status AS "status", COALESCE(pii.po_item_id, gi.po_item_id) AS "poItemId", pii.material_code AS "code",
                  SUM(CASE WHEN pii.uom IS NULL THEN pii.qty ELSE COALESCE(pii.po_qty, 0) END) AS "qty"
             FROM purchase_invoice_items pii
             JOIN purchase_invoices pi ON pi.id = pii.pi_id
             LEFT JOIN grn_items gi ON CAST(gi.id AS TEXT) = pii.grn_item_id
            WHERE COALESCE(pii.po_id, pi.purchaseOrderId) = ? AND pi.status <> 'DRAFT'
            GROUP BY 1, 2, 3, 4`,
        )
        .bind(poId)
        .all<{ piId: string; status: string; poItemId: string | null; code: string | null; qty: number }>()
    ).results ?? [];
  const bills = new Map<string, { live: boolean; piId: string; key: string; qty: number }>();
  for (const r of rows) {
    const key = bucketFor(r.poItemId, r.code);
    if (!key) continue;
    const id = `${r.piId} ${key}`;
    const qty = roundReturnQty((bills.get(id)?.qty ?? 0) + Number(r.qty));
    bills.set(id, { live: r.piId === piId || r.status !== "CANCELLED", piId: r.piId, key, qty });
  }
  return loadReopened(db, [poId], (from, poItemId) => {
    const key = bucketFor(poItemId, null);
    const own = key && bills.get(`${from} ${key}`);
    if (!own) return false;
    if (own.live) return true;
    return (
      roundReturnQty(requested.get(own.key)) >= own.qty ||
      [...bills.values()].some((b) => b.live && b.piId !== piId && b.key === own.key && b.qty >= own.qty)
    );
  });
}

export async function checkPoRemaining(
  db: D1Database,
  poId: string,
  rows: PoGuardRow[],
  /**
   * A PI whose OWN lines must not count toward already-invoiced. Set by the
   * re-line path (PUT): those lines are about to be replaced by `rows`, so
   * counting them as well would measure the same quantity twice and block
   * every edit — including one that REDUCES the invoice.
   */
  excludePiId?: string | null,
  /** Leave other drafts out (checkOrdersNotOverbilled). Without it they count, which is the stricter way. */
  confirmedOnly = false,
): Promise<{ ok: true } | { ok: false; error: string; over?: PoOver }> {
  const poItemsRes = await db
    .prepare(
      "SELECT id, material_code, materialName, quantity, receivedQty FROM purchase_order_items WHERE purchaseOrderId = ?",
    )
    .bind(poId)
    .all<{
      id: string | number;
      material_code?: string | null;
      materialCode?: string | null;
      materialName: string | null;
      quantity: number;
      receivedQty?: number | null;
      received_qty?: number | null;
    }>();
  // One ceiling per BUCKET (T-006 R8, staging f740d53c): the material code
  // when the PO line has one — so a material ordered on two lines shares one
  // ceiling, as before — and the PO line's own id when it has none. A blank
  // code used to match nothing, and the line skipped the ceiling entirely.
  const bucketForItemId = new Map<string, string>();
  const bucketForCode = new Map<string, string>();
  const ordered = new Map<string, { code: string; name: string; qty: number }>();
  // `reopened`: goods that went back but are still billed (returnedStillBilled).
  const readOrdered = (reopened: ReadonlyMap<string, number>) => {
    ordered.clear();
    for (const po of poItemsRes.results ?? []) {
      const itemId = String(po.id);
      const code = String(po.material_code ?? po.materialCode ?? "");
      const key = code ? `code:${code}` : `item:${itemId}`;
      bucketForItemId.set(itemId, key);
      if (code) bucketForCode.set(code, key);
      const prev = ordered.get(key);
      ordered.set(key, {
        code,
        name: po.materialName ?? code,
        // Ceiling = ordered, or what was actually received when the receipt ran
        // over the order (accepted goods must stay invoiceable).
        qty:
          (prev?.qty ?? 0) +
          poInvoiceCeiling(
            Number(po.quantity) || 0,
            (Number(po.receivedQty ?? po.received_qty ?? 0) || 0) + (reopened.get(itemId) ?? 0),
          ),
      });
    }
  };
  readOrdered(new Map());
  // Material code first when it is on this PO, PO line second — for invoiced
  // and requested alike. Code first, because a line re-coded after it was
  // picked keeps its old poItemId and must count under the code it now bills.
  const bucketFor = (poItemId: string | null | undefined, code: string | null | undefined) =>
    (code ? bucketForCode.get(String(code)) : undefined) ??
    (poItemId ? bucketForItemId.get(String(poItemId)) : undefined);

  // Already-invoiced against THIS PO. Counts lines by their own po_id as well
  // as PIs whose header points here, so a multi-PO invoice still contributes
  // to the right ceiling. A line's PO line is its own po_item_id, or the one
  // its GRN line was received on. grn_items.id is BIGINT and grn_item_id is
  // TEXT: without the cast Postgres refuses the join (BUG-2026-09-24-182).
  const invRes = await db
    .prepare(
      `SELECT COALESCE(pii.po_item_id, gi.po_item_id) AS "poItemId", pii.material_code AS mc,
              COALESCE(SUM(CASE WHEN pii.uom IS NULL THEN pii.qty ELSE COALESCE(pii.po_qty, 0) END), 0) AS qty
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.pi_id
         LEFT JOIN grn_items gi ON gi.id::text = pii.grn_item_id
        WHERE COALESCE(pii.po_id, pi.purchaseOrderId) = ? AND pi.status != 'CANCELLED'${confirmedOnly ? " AND pi.status != 'DRAFT'" : ""}${
          excludePiId ? " AND pii.pi_id != ?" : ""
        }
        GROUP BY COALESCE(pii.po_item_id, gi.po_item_id), pii.material_code`,
    )
    .bind(...(excludePiId ? [poId, excludePiId] : [poId]))
    .all<{
      poItemId?: string | null;
      po_item_id?: string | null;
      mc?: string | null;
      material_code?: string | null;
      qty: number;
    }>();
  const invoiced = new Map<string, number>();
  for (const row of invRes.results ?? []) {
    const key = bucketFor(row.poItemId ?? row.po_item_id, row.mc ?? row.material_code);
    if (key) invoiced.set(key, (invoiced.get(key) ?? 0) + (Number(row.qty) || 0));
  }

  // Aggregate the REQUESTED quantity per bucket before measuring.
  const requested = new Map<string, number>();
  for (const r of rows) {
    const qty = Number(r.qty) || 0;
    if (qty <= 0) continue;
    const key = bucketFor(r.poItemId, r.materialCode);
    if (!key) {
      // A row with a material code that is simply not on this PO stays
      // unguarded, as before. A row that claims this PO but carries neither a
      // PO line nor a code cannot be measured at all — refuse it rather than
      // let it through uncapped (T-006 R8).
      if (!r.materialCode && r.linked) {
        const po = await db
          .prepare("SELECT poNo FROM purchase_orders WHERE id = ?")
          .bind(poId)
          .first<{ poNo?: string | null }>();
        return {
          ok: false,
          error: `Line "${r.name || "this line"}" is billed against ${po?.poNo ? `PO ${po.poNo}` : "a purchase order"} but matches none of its lines (no PO line and no material code), so the PO's remaining quantity cannot be checked. Pick the line from the purchase order, or set its material code.`,
        };
      }
      continue; // fee / tax / unmatched lines don't draw a PO line down
    }
    requested.set(key, (requested.get(key) ?? 0) + qty);
  }
  const check = () =>
    checkConvertAvailability(
      [...requested].map(([key, requestedQty]): ConvertLineRequest => ({
        ref: key,
        orderedQty: ordered.get(key)?.qty ?? 0,
        consumedQty: invoiced.get(key) ?? 0,
        requestedQty,
      })),
    );
  let guard = check();
  if (guard.ok) return { ok: true };
  // Goods that went back came off the order's received quantity, but their invoice goes on billing them.
  const reopened = await returnedStillBilled(db, poId, excludePiId ?? null, requested, bucketFor);
  if (reopened.size > 0) {
    readOrdered(reopened);
    guard = check();
    if (guard.ok) return { ok: true };
  }
  // Only on a block: name the purchase order the operator has to act on.
  const line = ordered.get(guard.ref);
  const po = await db
    .prepare("SELECT poNo FROM purchase_orders WHERE id = ?")
    .bind(poId)
    .first<{ poNo?: string | null }>();
  const hold = confirmedOnly ? "" : await draftHold(db, { poId, code: line?.code ?? "" }, excludePiId ?? null);
  return {
    ok: false,
    error: poCeilingError({
      // Never print a bucket key or a raw PO-line id.
      materialCode: line?.code || line?.name || "this line",
      materialName: line?.code ? line.name : null,
      poNo: po?.poNo ?? null,
      requested: guard.requested,
      remaining: guard.available,
      ceiling: roundReturnQty(line?.qty),
      invoiced: roundReturnQty(invoiced.get(guard.ref)),
    }) + hold,
    over: {
      name: line?.name || "this line",
      code: line?.code ?? "",
      poNo: po?.poNo ?? null,
      requested: roundReturnQty(guard.requested),
      remaining: roundReturnQty(guard.available),
      ceiling: roundReturnQty(line?.qty ?? 0),
      invoiced: roundReturnQty(invoiced.get(guard.ref) ?? 0),
    },
  };
}

/** What the person is told when a new invoice is refused as it is saved; null when it failed for another reason. */
function createRefusal(e: unknown, ownPiNo: string | null): string | null {
  if (e instanceof InvoiceRefused) return e.message;
  if (isDocNoTaken(e) || isUniqueViolation(e)) {
    return ownPiNo ? `Purchase invoice ${ownPiNo} already exists` : "Another invoice took this number a moment ago, so nothing was saved. Save again.";
  }
  if (isReceiptReturned(e)) return RECEIPT_RETURNED_ERROR;
  // T-006 R5: another invoice took the GRN quantity between our check and this write. Not a missing column — the
  // legacy retry would only hit it again.
  return isGrnInvoicedQtyViolation(e) ? GRN_INVOICED_QTY_CONFLICT : null;
}

app.post("/", idempotent(), async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "create");
  if (denied) return denied;

  const db = c.var.DB;
  // Convert-chain columns must exist before the line-availability guard reads
  // grn_items.invoiced_qty and before the insert writes grn_id / grn_item_id.
  //
  // `runSelfApply` THROWS when an ALTER genuinely fails, and this sits before
  // every statement — so a self-apply failure produces the same symptom as a
  // failed insert: nothing written, and an anonymous 500 whose message the
  // global handler strips. The insert path already reports its own cause;
  // without this the other half of the possibility space stays invisible, and
  // the two are indistinguishable from the outside.
  try {
    await ensurePiMigrations(db);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[pi] self-apply failed before create:", msg);
    return c.json(
      { success: false, error: `Database is missing a column and it could not be added: ${msg}` },
      400,
    );
  }
  const body = await c.req.json().catch(() => ({})) as {
    purchaseOrderId?: string;
    grnId?: string;
    supplierId?: string;
    supplierName?: string;
    invoiceDate?: string;
    dueDate?: string;
    amountSen?: number;
    remarks?: string;
    status?: string;
    supplierInvoiceNo?: string | null;
    supplierDoNo?: string | null;
    purchaseOrgCode?: string;
    items?: PurchaseInvoiceItemInput[];
    currency?: string;
    fxRate?: number;
    // Source supplier document — file_assets row id of the (possibly chunked)
    // PDF the scan modal uploaded right before this POST. Owner 2026-06-30.
    sourceDocumentFileId?: string | null;
    // Kept in the request shape so the FE can keep sending ocrUsed (legacy flag);
    // status is now ALWAYS DRAFT on create regardless of OCR vs manual.
    ocrUsed?: boolean;
  };
  // Free-text length caps (hardening batch 2026-11-08) — see lib/text-caps.ts.
  const tooLong = textCapError(body, PI_HEADER_CAPS, PI_ITEM_CAPS);
  if (tooLong) return c.json({ success: false, error: tooLong }, 400);

  if (!body.supplierId || !body.supplierName) {
    return c.json(
      { success: false, error: "supplierId and supplierName are required" },
      400,
    );
  }
  const futureDate = futureInvoiceDate(body.invoiceDate);
  if (futureDate) {
    return c.json(
      {
        success: false,
        error: `Invoice date ${futureDate} is in the future — check the supplier's invoice. The payment term is calculated from this date.`,
      },
      400,
    );
  }
  // Phase 3.6 multi-currency (owner: rate keyed PER DOCUMENT). A foreign
  // PI is entered entirely in its currency; we convert to HOME MYR at the
  // booking rate right here, so amountSen / line totals / stock-map
  // buckets / AP control all stay MYR and nothing downstream changes.
  // Currency and rate are fixed at creation — re-keying a wrong rate means
  // cancelling and re-raising the PI, same as the SST snapshot rule.
  const currency = String(body.currency || "MYR").toUpperCase();
  const fxRate = Number(body.fxRate) || 0;
  const isForeign = currency !== "MYR";
  if (isForeign && !(fxRate > 0)) {
    return c.json(
      { success: false, error: `A ${currency} invoice needs a positive exchange rate (MYR per 1 ${currency})` },
      400,
    );
  }
  const toHome = (sen: number) => (isForeign ? Math.round(sen * fxRate) : sen);
  const status = body.status || "DRAFT";
  if (!VALID_TRANSITIONS[status] && status !== "DRAFT") {
    return c.json({ success: false, error: `Invalid initial status: ${status}` }, 400);
  }
  // Supplier reference numbers — trimmed, empty → null.
  const supplierInvoiceNo =
    body.supplierInvoiceNo == null || String(body.supplierInvoiceNo).trim() === ""
      ? null
      : String(body.supplierInvoiceNo).trim();
  const supplierDoNo =
    body.supplierDoNo == null || String(body.supplierDoNo).trim() === ""
      ? null
      : String(body.supplierDoNo).trim();

  // Duplicate-document guard (owner 2026-07). A supplier invoice/DO number that
  // already lives on a non-cancelled PI for this supplier is almost always a
  // re-scan or double-entry — block it with a clear message so the operator can
  // never silently create duplicate PIs (the "scanned the same bundle twice"
  // incident). Checks BOTH number fields because the OCR sometimes files the
  // invoice no under the DO field (and vice versa).
  {
    const dupNums = [supplierInvoiceNo, supplierDoNo].filter(
      (n): n is string => !!n,
    );
    // Skip for the one-time historical import (body.piNo supplied) — those
    // preserve original numbers and must not be blocked by dup detection.
    const isHistoricalImport =
      typeof (body as { piNo?: unknown }).piNo === "string";
    if (dupNums.length > 0 && !isHistoricalImport) {
      const dup = await findDuplicateSupplierDoc(db, String(body.supplierId ?? ""), dupNums);
      if (dup) {
        return c.json(
          { success: false, error: duplicateSupplierDocMessage(dup), duplicateOf: dup.piNo },
          409,
        );
      }
    }
  }

  // Validate items[] up-front so we can fail before any insert.
  let normalizedItems: ReturnType<typeof normalizeItems> | null = null;
  if (body.items !== undefined) {
    normalizedItems = normalizeItems(body.items);
    if (!normalizedItems.ok) {
      return c.json({ success: false, error: normalizedItems.error }, 400);
    }
    const uomCheck = await resolvePiLineUoms(db, normalizedItems.rows);
    if (!uomCheck.ok) return c.json({ success: false, error: uomCheck.error }, 400);
  }

  // Resolve poRef + the source PO's purchase company override if given.
  let poRef: string | null = null;
  let sourcePoOrgCode: string | null = null;
  if (body.purchaseOrderId) {
    const po = await db
      .prepare("SELECT poNo, purchase_org_code FROM purchase_orders WHERE id = ?")
      .bind(body.purchaseOrderId)
      .first<{ poNo: string; purchase_org_code?: string | null; purchaseOrgCode?: string | null }>();
    poRef = po?.poNo ?? null;
    sourcePoOrgCode =
      po?.purchaseOrgCode ?? po?.purchase_org_code ?? null;
  }

  // ── LINE-LEVEL double-bill guard (replaces the old PO-level 409) ─────────
  // The old guard blocked ANY 2nd invoice for a PO even when quantity
  // remained — that wrongly stopped legitimate multi-shipment invoicing. Now
  // we validate PER LINE that requested qty ≤ that source line's AVAILABLE:
  //   • GRN source (body.grnId): available = accepted_qty − invoiced_qty,
  //     AND — since BUG-2026-08-07-003 — the PO ceiling below for whichever
  //     purchase order the GRN's lines resolve to. Billing off a receipt does
  //     not create fresh entitlement: the goods were ordered once.
  //   • PO source (body.purchaseOrderId, no grnId): available = quantity −
  //     already-invoiced (summed across this PO's live PIs).
  // Only an over-drawn line is rejected; a 2nd PI is allowed when qty remains.
  // grnId resolves the GRN → its PO so poRef/header stay populated.
  let sourceGrnId: string | null = null;
  let sourceGrnOrgCode: string | null = null;
  // The source GRN's header purchase order — the last-resort fallback for a
  // GRN line written before grn_items.po_id existed. Null for a direct receipt.
  let sourceGrnPoId: string | null = null;
  // grn_items.id → the purchase order that GRN line was received against.
  // Populated by the GRN branch; read again by the INSERT so the po_id stored
  // on a GRN-sourced line is the SAME order this guard measured it against.
  const grnLinePoId = new Map<string, string>();
  // grn_items.id → the PO LINE it was received on (T-006 R8). Same reuse: the
  // INSERT stores it as purchase_invoice_items.po_item_id.
  const grnLinePoItemId = new Map<string, string>();
  if (body.grnId) {
    const grn = await db
      .prepare("SELECT id, poId, poNumber, purchase_org_code, status FROM grns WHERE id = ?")
      .bind(body.grnId)
      .first<{
        id: string;
        poId: string | null;
        poNumber: string | null;
        purchase_org_code?: string | null;
        purchaseOrgCode?: string | null;
        status?: string | null;
      }>();
    if (!grn) {
      return c.json({ success: false, error: "Source GRN not found" }, 404);
    }
    // HK-0096 — only goods actually received can be billed off a receipt. A
    // DRAFT (OCR-parked / in transit) or CANCELLED receipt has nothing in
    // stock behind its accepted qty; the UI already hides "Convert to PI"
    // unless POSTED, this is the server-side backstop.
    const grnStatus = String(grn.status ?? "DRAFT").toUpperCase();
    if (grnStatus !== "POSTED" && grnStatus !== "CONFIRMED") {
      return c.json(
        {
          success: false,
          error: `Goods receipt is ${grnStatus} — only a received (POSTED) receipt can be invoiced.`,
        },
        409,
      );
    }
    sourceGrnId = grn.id;
    sourceGrnOrgCode =
      grn.purchaseOrgCode ?? grn.purchase_org_code ?? null;
    sourceGrnPoId = grn.poId ?? null;
    if (!poRef) poRef = grn.poNumber ?? null;

    if (normalizedItems && normalizedItems.ok) {
      // Load this GRN's lines (accepted + already-invoiced) keyed by id.
      const giRes = await db
        .prepare(
          "SELECT id, materialCode, materialName, acceptedQty, invoiced_qty, po_id, po_item_id FROM grn_items WHERE grnId = ?",
        )
        .bind(sourceGrnId)
        .all<{
          id: number | string;
          materialCode?: string | null;
          material_code?: string | null;
          materialName: string | null;
          acceptedQty: number;
          invoiced_qty?: number | null;
          invoicedQty?: number | null;
          po_id?: string | null;
          poId?: string | null;
          po_item_id?: string | null;
          poItemId?: string | null;
        }>();
      const giById = new Map<string, (typeof giRes.results)[number]>();
      for (const gi of giRes.results ?? []) {
        giById.set(String(gi.id), gi);
        const linePo = gi.po_id ?? gi.poId ?? null;
        if (linePo) grnLinePoId.set(String(gi.id), String(linePo));
        const linePoItem = gi.po_item_id ?? gi.poItemId ?? null;
        if (linePoItem) grnLinePoItemId.set(String(gi.id), String(linePoItem));
      }

      // Returned off the GRN before billing — no DN will ever credit these.
      const returnedBeforeBilling = await loadGrnReturnedBeforeBilling(db, [...giById.keys()]);
      // Per receipt line, not per invoice line: two lines can bill the same one.
      const lines = new Map<string, ConvertLineRequest>();
      for (const r of normalizedItems.rows) {
        if (!r.grnItemId) continue; // fee/tax/non-stocked lines don't draw down
        const gi = giById.get(String(r.grnItemId));
        if (!gi) {
          return c.json(
            {
              success: false,
              error: `Line "${r.materialName}" references grn item ${r.grnItemId}, which is not part of GRN ${body.grnId}.`,
            },
            400,
          );
        }
        const wrongMaterial = piGrnMaterialMismatch(r, gi);
        if (wrongMaterial) return c.json({ success: false, error: wrongMaterial }, 400);
        lines.set(String(r.grnItemId), {
          ref: gi.materialName ?? r.materialName,
          orderedQty: Number(gi.acceptedQty) || 0,
          consumedQty:
            (Number(gi.invoicedQty ?? gi.invoiced_qty ?? 0) || 0) +
            (returnedBeforeBilling.get(String(r.grnItemId)) ?? 0),
          requestedQty: roundReturnQty((lines.get(String(r.grnItemId))?.requestedQty ?? 0) + r.qty),
        });
      }
      const guard = checkConvertAvailability([...lines.values()]);
      if (!guard.ok) {
        const full = [...lines].filter(([, l]) => !checkConvertAvailability([l]).ok).map(([id]) => id);
        return c.json({ success: false, error: guard.error + (await draftHold(db, { grnItemIds: full }, null)) }, 409);
      }

      // ── AND the purchase order's own ceiling (BUG-2026-08-07-003) ────────
      // The GRN ceiling above only knows what this RECEIPT has left. It knows
      // nothing about quantity already billed straight off the purchase
      // order, so 100 could be invoiced off the PO and the same 100 invoiced
      // again off the GRN — 200 of payable against a 100 PO. Resolve each
      // line to its purchase order and measure it against the SAME ceiling
      // the PO-source branch below uses. A GRN line with no purchase order (a
      // direct receipt) resolves to nothing and stays invoiceable.
      const byPo = new Map<string, PoGuardRow[]>();
      for (const r of normalizedItems.rows) {
        const gi = r.grnItemId ? giById.get(String(r.grnItemId)) : undefined;
        // Same resolution the INSERT uses for purchase_invoice_items.po_id, so
        // the order this line is measured against is the order it will be
        // recorded against — one ceiling, one counter.
        const linePoId =
          r.poId ??
          body.purchaseOrderId ??
          (r.grnItemId ? grnLinePoId.get(String(r.grnItemId)) : undefined) ??
          sourceGrnPoId;
        if (!linePoId) continue; // no purchase order behind this line
        const bucket = byPo.get(String(linePoId)) ?? [];
        bucket.push(
          poGuardRow(
            { ...r, materialCode: r.materialCode ?? gi?.materialCode ?? gi?.material_code ?? null },
            r.grnItemId ? grnLinePoItemId.get(String(r.grnItemId)) : undefined,
            false,
          ),
        );
        byPo.set(String(linePoId), bucket);
      }
      for (const [poId, rows] of byPo) {
        const poGuard = await checkPoRemaining(db, poId, rows);
        if (!poGuard.ok) {
          return c.json({ success: false, error: poGuard.error }, 409);
        }
      }
    }
  } else if (normalizedItems && normalizedItems.ok) {
    // PO source without a GRN: cap each requested qty at the PO line's
    // remaining (quantity − already-invoiced across live PIs). Match lines to
    // PO lines by po_item_id, then materialCode (T-006 R8).
    //
    // Grouped BY PURCHASE ORDER (owner 2026-08-04): one supplier invoice
    // routinely covers several POs. Pooling them would measure every line
    // against the header PO's ceiling — over-invoicing one PO while wrongly
    // rejecting a line that is perfectly in budget on its own.
    //
    // No header PO is needed (T-006 R9): a line naming its own poId is capped
    // even when the body carries neither purchaseOrderId nor grnId. That used
    // to skip the ceiling entirely.
    const byPo = new Map<string, PoGuardRow[]>();
    for (const r of normalizedItems.rows) {
      const poId = r.poId || body.purchaseOrderId;
      if (!poId) continue; // no purchase order behind this line
      const bucket = byPo.get(String(poId)) ?? [];
      bucket.push(poGuardRow(r));
      byPo.set(String(poId), bucket);
    }

    for (const [poId, rows] of byPo) {
      // Same ceiling the GRN-sourced branch above applies — deliberately ONE
      // implementation. Two ceilings that can disagree is how a PO came to be
      // invoiceable twice for the same goods (BUG-2026-08-07-003).
      const guard = await checkPoRemaining(db, poId, rows);
      if (!guard.ok) {
        return c.json({ success: false, error: guard.error }, 409);
      }
    }
  }

  // Import override: a one-time historical import can supply the original piNo
  // (e.g. PI-2604-019 from the accounting system) so the number is preserved;
  // otherwise the save takes the next one, under the numbering lock.
  const importPiNo = (body as { piNo?: unknown }).piNo;
  const ownPiNo = typeof importPiNo === "string" && /^PI-\d/.test(importPiNo.trim()) ? importPiNo.trim() : null;
  let piNo = "";
  const id = `pi-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  // Owner term: fixed 1 month, by calendar month — due = end of next
  // month (src/lib/terms.ts). Enforced server-side.
  const piInvoiceDate = body.invoiceDate ?? todayYmdMY();
  const piDueDate = nextMonthDueDate(piInvoiceDate);

  // When items[] is provided, the PI's amountSen is the sum of line totals
  // PLUS per-line tax PLUS any legacy TAX-line amount (overrides any explicit
  // body.amountSen). When omitted, fall back to body.amountSen for backward
  // compat with the header-only API shape.
  // Foreign PIs: incoming amounts are in the document currency — the
  // FOREIGN total is preserved in foreignAmountSen, everything stored is
  // converted to home MYR at the booking rate.
  // ── SST breakdown (owner 2026-06-30) ────────────────────────────────────
  // subtotal = sum of GOODS line amounts (lt !== 'TAX').
  // tax      = sum of per-line taxSen + any legacy TAX-line amount.
  // total    = subtotal + tax. Always overrides body.amountSen.
  const foreignSubtotalSen = normalizedItems && normalizedItems.ok
    ? normalizedItems.rows
        .filter((r) => r.lineType !== "TAX")
        .reduce((s, r) => s + r.lineTotalSen, 0)
    : 0;
  const foreignTaxSen = normalizedItems && normalizedItems.ok
    ? normalizedItems.rows.reduce(
        (s, r) => s + (r.taxSen || 0) + (r.lineType === "TAX" ? r.lineTotalSen : 0),
        0,
      )
    : 0;
  const foreignTotalSen = normalizedItems && normalizedItems.ok
    ? foreignSubtotalSen + foreignTaxSen
    : body.amountSen ?? 0;
  const amountSen = toHome(foreignTotalSen);
  const subtotalSenHome = toHome(foreignSubtotalSen);
  const taxSenHome = toHome(foreignTaxSen);

  // Resolve per-document purchase company. Order: body → source PO → source
  // GRN → supplier default → "HOOKKA". Never null in writes.
  const bodyOrg =
    typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
      ? body.purchaseOrgCode.trim()
      : "";
  let purchaseOrgCode: string = bodyOrg;
  if (!purchaseOrgCode && sourcePoOrgCode && String(sourcePoOrgCode).trim()) {
    purchaseOrgCode = String(sourcePoOrgCode).trim();
  }
  if (!purchaseOrgCode && sourceGrnOrgCode && String(sourceGrnOrgCode).trim()) {
    purchaseOrgCode = String(sourceGrnOrgCode).trim();
  }
  if (!purchaseOrgCode && body.supplierId) {
    const sup = await db
      .prepare("SELECT purchaseOrgCode FROM suppliers WHERE id = ?")
      .bind(body.supplierId)
      .first<{ purchaseOrgCode?: string | null; purchase_org_code?: string | null }>();
    const supOrg = sup?.purchaseOrgCode ?? sup?.purchase_org_code ?? null;
    if (supOrg && String(supOrg).trim()) purchaseOrgCode = String(supOrg).trim();
  }
  if (!purchaseOrgCode) purchaseOrgCode = "HOOKKA";

  // Source supplier document file id — owner 2026-06-30. Trimmed; empty → null.
  const sourceDocumentFileId =
    body.sourceDocumentFileId == null ||
    String(body.sourceDocumentFileId).trim() === ""
      ? null
      : String(body.sourceDocumentFileId).trim();

  let headerInsert = (): D1PreparedStatement =>
    db
      .prepare(
        `INSERT INTO purchase_invoices (
           id, piNo, purchaseOrderId, poRef, grn_id, supplierId, supplierName,
           invoiceDate, dueDate, amountSen, subtotal_sen, tax_sen, status, remarks,
           supplier_invoice_no, supplier_do_no,
           currency, fxRate, foreignAmountSen,
           purchase_org_code,
           source_document_file_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        piNo,
        body.purchaseOrderId ?? null,
        poRef,
        sourceGrnId,
        body.supplierId,
        body.supplierName,
        piInvoiceDate,
        piDueDate,
        amountSen,
        subtotalSenHome,
        taxSenHome,
        status,
        body.remarks ?? null,
        supplierInvoiceNo,
        supplierDoNo,
        currency,
        isForeign ? fxRate : null,
        isForeign ? foreignTotalSen : null,
        purchaseOrgCode,
        sourceDocumentFileId,
        now,
        now,
      );
  const statements: D1PreparedStatement[] = [];

  if (normalizedItems && normalizedItems.ok) {
    await ensurePurchaseReturnTables(db);
    await ensureGrnMigrations(db);
    const room = receiptRoomStatements(db, normalizedItems.rows.map((r) => (r.qty > 0 ? r.grnItemId : null)));
    // All of them at once, or two saves that hold one another's lines would wait for each other.
    const orders = status === "CONFIRMED" ? normalizedItems.rows.map((r) => r.poId ?? body.purchaseOrderId).filter((x): x is string => !!x) : [];
    statements.push(lockReceiptLines(db, normalizedItems.rows.map((r) => r.grnItemId), [...new Set(orders)]));
    for (const r of normalizedItems.rows) {
      statements.push(
        db
          .prepare(
            `INSERT INTO purchase_invoice_items (
               id, pi_id, material_code, material_name, supplier_sku,
               qty, unit_price_sen, line_total_sen, discount_sen, tax_sen, line_type, notes,
               grn_item_id, po_id, po_item_id, uom, po_qty, price_doubt, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            r.id,
            id,
            r.materialCode,
            r.materialName,
            r.supplierSku,
            r.qty,
            toHome(r.unitPriceSen),
            toHome(r.lineTotalSen),
            toHome(r.discountSen),
            toHome(r.taxSen),
            r.lineType,
            r.notes,
            r.grnItemId,
            // The purchase order this LINE bills. Resolved exactly as the
            // ceiling guard above resolved it — a GRN-sourced line falls back
            // to its GRN line's own PO — so what was measured is what gets
            // counted next time (BUG-2026-08-07-003). Null only for a line
            // with no purchase order behind it at all.
            r.poId ??
              body.purchaseOrderId ??
              (r.grnItemId ? grnLinePoId.get(String(r.grnItemId)) : undefined) ??
              sourceGrnPoId ??
              null,
            // The PO LINE it bills (T-006 R8) — the picker's, else the one its
            // GRN line was received on. The ceiling buckets by this first.
            r.poItemId ??
              (r.grnItemId ? grnLinePoItemId.get(String(r.grnItemId)) : undefined) ??
              null,
            r.uom ?? null,
            r.uom ? r.poQty ?? 0 : null,
            r.priceDoubt,
            now,
            null,
          ),
      );
      // Convert-chain: when this line is sourced from a GRN line, increment
      // that grn_items.invoiced_qty IN THE SAME batch as the PI insert — this
      // is what makes the consume atomic (two concurrent PIs can't both bill
      // the same available qty: the second batch's guard already ran, and the
      // increment lands transactionally with the line write).
      if (r.grnItemId && r.qty > 0) {
        statements.push(billReceiptLine(db, r.grnItemId, r.qty));
      }
    }
    statements.push(...room.check);
  }

  // A CONFIRMED-on-create PI must hit the GL exactly like the DRAFT → CONFIRMED
  // transition does (PUT below): DR mapped buckets · CR 400-0000. Without this
  // a PI born CONFIRMED (e.g. a bulk import that sets status directly) feeds AP
  // aging but never the ledger, so 400-0000 drifts from its subsidiary. Same
  // leg builder as the PUT path + ledgerHasSource keep it identical and
  // idempotent. Opening balances use /opening-balance/ap (isOpening, no GL) and
  // never reach this handler. (BUG-2026-06-23-007 — renamed APPROVED→CONFIRMED
  // as part of the 2026-06-29 lifecycle simplification.)
  const orgId = getOrgId(c);
  const actorUserId =
    (c as unknown as { get: (k: string) => string | undefined }).get("userId") ??
    null;
  const post = async (tx: D1Database): Promise<D1PreparedStatement[]> => {
    if (await ledgerHasSource(tx, orgId, "purchase_invoice", id)) return [];
    const lines =
      normalizedItems && normalizedItems.ok
        ? normalizedItems.rows.map((r) => ({
            mc: r.materialCode,
            amt: toHome(r.lineTotalSen),
            lt: r.lineType,
            taxAmt: toHome(r.taxSen),
          }))
        : [];
    const { bucket, pdefault } = await mapPurchaseLinesToAccounts(tx, lines);
    const legs: Parameters<typeof buildJournalEntryStatements>[2] =
      buildPiApprovalLegs({
        piNo,
        supplierName: body.supplierName ?? "",
        apTotalSen: amountSen,
        drBucket: bucket,
        pdefault,
      }).map((leg) => ({
        id: `lje-${crypto.randomUUID().slice(0, 12)}`,
        sourceType: "purchase_invoice",
        sourceId: id,
        legNo: leg.legNo,
        accountCode: leg.accountCode,
        debitSen: leg.debitSen,
        creditSen: leg.creditSen,
        description: leg.description,
        actorUserId,
        orgId,
      }));
    const { statements: ls } = await buildJournalEntryStatements(
      tx,
      orgId,
      legs,
      { docDate: piInvoiceDate },
    );
    return ls;
  };

  // One transaction: the number (its lock is held from reading it to the save), the invoice with its lines, the link
  // to goods already received, what the orders still allow, the ledger.
  const save = () =>
    inOneTransaction(db, async (tx) => {
      await holdDocNoLock(tx, "purchase_invoices");
      piNo = ownPiNo ?? (await generatePiNo(tx));
      await tx.batch([...docNoGuardStatements(tx, "purchase_invoices", piNo), headerInsert(), ...statements]);
      if (status !== "CONFIRMED") return;
      await linkInvoiceToReceipts(tx, id);
      await checkOrdersNotOverbilled(tx, id, "save");
      const ledger = await post(tx);
      if (ledger.length > 0) await tx.batch(ledger);
    });

  try {
    await save();
  } catch (e) {
    // ALWAYS record why the first attempt failed.
    //
    // This used to log only for a foreign PI, so a plain MYR failure was
    // discarded entirely — then retried with a near-identical statement, and
    // whatever the retry threw became an untraceable 500 with the real cause
    // gone. That is exactly how a create failure became undiagnosable (owner
    // 2026-08-04: "为什么第三张照片会有这样的问题，create 不到？"), and no
    // amount of reading the source could recover it because the information
    // was thrown away at runtime.
    const firstErr = e instanceof Error ? e.message : String(e);
    console.error(`[pi] ${id} first insert attempt failed:`, firstErr);
    if (e instanceof ClosedYearError) throw e;
    const refusal = createRefusal(e, ownPiNo);
    if (refusal) return c.json({ success: false, error: refusal }, 409);

    // Pre-migration-0162 DB (currency columns absent): a plain MYR PI must
    // still save — retry with the legacy column list. A FOREIGN PI cannot
    // be stored truthfully without the columns, so that one fails loudly.
    if (isForeign) {
      console.error(`[pi] foreign PI ${id} insert failed:`, e);
      return c.json(
        { success: false, error: "Foreign-currency PIs need migration 0162 (currency columns) — run the paste-version SQL first." },
        400,
      );
    }
    // Legacy column list (no multi-currency cols). grn_id is kept — it is
    // self-applied by ensurePiMigrations() at the top of this handler, so it
    // reliably exists even on a pre-0162 DB. subtotal_sen/tax_sen are also
    // self-applied above so we always include them.
    headerInsert = () => db
      .prepare(
        `INSERT INTO purchase_invoices (
           id, piNo, purchaseOrderId, poRef, grn_id, supplierId, supplierName,
           invoiceDate, dueDate, amountSen, subtotal_sen, tax_sen, status, remarks,
           supplier_invoice_no, supplier_do_no, purchase_org_code,
           source_document_file_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id, piNo, body.purchaseOrderId ?? null, poRef, sourceGrnId, body.supplierId,
        body.supplierName, piInvoiceDate, piDueDate, amountSen, subtotalSenHome, taxSenHome, status,
        body.remarks ?? null, supplierInvoiceNo, supplierDoNo, purchaseOrgCode,
        sourceDocumentFileId,
        now, now,
      );
    // The legacy retry only ever addressed MISSING COLUMNS. If it fails too,
    // the original error was something else entirely — bad data, a constraint,
    // a missing row — and retrying achieved nothing. Say so, with the first
    // error attached, instead of letting it reach the generic 500 handler that
    // strips the message for safety.
    try {
      await save();
    } catch (e2) {
      const secondErr = e2 instanceof Error ? e2.message : String(e2);
      console.error(`[pi] ${id} legacy-column retry ALSO failed:`, secondErr);
      return c.json(
        {
          success: false,
          error: `Could not save the invoice: ${firstErr}`,
          detail: secondErr === firstErr ? undefined : secondErr,
        },
        400,
      );
    }
  }

  let learned: Learned[] = [];
  // Remember what this invoice just proved: supplier wording ↔ internal code.
  // That pairing used to be discarded, so the same supplier document was
  // re-picked by hand every month (owner 2026-08-04).
  if (normalizedItems && normalizedItems.ok) {
    // Read off the REQUEST: the scanner marks a line whose code came from its
    // weakest tier — text matched against the whole catalogue, with no PO line
    // and no history with this supplier behind it. Those may fill the field but
    // must not teach a binding, because a binding resolves silently on every
    // future document and would turn a visible guess into an invisible one.
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const unverifiedCodes = new Set(
      rawItems
        .filter((i) => (i as { unverifiedMatch?: boolean })?.unverifiedMatch === true)
        .map((i) => String((i as { materialCode?: string }).materialCode ?? "").trim().toUpperCase())
        .filter(Boolean),
    );
    learned = (await learnSupplierBindings(
      db,
      String(body.supplierId ?? ""),
      normalizedItems.rows.map((r, i) => ({
        materialCode: r.materialCode,
        supplierSku: r.supplierSku,
        supplierDescription: (rawItems[i] as PurchaseInvoiceItemInput | undefined)?.supplierDescription || r.materialName,
        learnable: !unverifiedCodes.has((r.materialCode ?? "").trim().toUpperCase()),
      })),
      { orgId, document: piNo },
    )).learned;
  }
  const pricesTaken = isConfirmedPi(status) ? await takePricesFromInvoice(db, orgId, id) : [];

  const stockIn = status === "CONFIRMED" ? await autoReceivePiStock(db, id) : undefined;

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "create",
    after: {
      piNo,
      status,
      amountSen,
      currency,
      itemCount: normalizedItems && normalizedItems.ok ? normalizedItems.rows.length : 0,
      supplierCodesLearned: learned.length ? learned : undefined,
      supplierPricesTaken: pricesForLog(pricesTaken),
    },
  });

  const created = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  const items = await loadItemsForPI(db, id);
  return c.json({
    success: true,
    data: created ? { ...rowToPI(created), items } : null,
    stockIn,
  });
});

// ---------------------------------------------------------------------------
// backfillPiGlPostings — core GL-repost logic shared by the owner-facing
// button (POST /backfill-gl-postings below) AND the nightly cron
// (POST /api/internal/nightly-pi-gl-backfill in worker.ts) so the two paths
// can NEVER drift apart.
//
// Posts CONFIRMED PIs that never got their GL legs (created/confirmed before the
// create-as-CONFIRMED posting fix — BUG-2026-06-23-007 — or bulk-imported, so they
// fed AP aging + the P&L but never ledger_journal_entries → 400-0000 drifted from
// its subsidiary). Reuses the EXACT same leg path as create/transition
// (mapPurchaseLinesToAccounts → buildPiApprovalLegs → buildJournalEntryStatements)
// off the STORED items (already home MYR — toHome applied at create), and
// ledgerHasSource for idempotency, so re-running can NEVER double-post. Opening-AP
// PIs (is_opening) carry NO GL entry by design and are skipped.
export async function backfillPiGlPostings(
  db: D1Database,
  orgId: string,
  opts: { dry?: boolean; limit?: number; from?: string; actorUserId?: string | null } = {},
): Promise<{
  dry: boolean; from: string | null; scanned: number; alreadyPosted: number; openingSkipped: number;
  posted: number; postedRm: number; failed: number;
  samples: { piNo: string; rm: number }[]; failures: { piNo: string; error: string }[];
}> {
  const dry = !!opts.dry;
  const limit = opts.limit && opts.limit > 0 ? opts.limit : Infinity;
  const from = (opts.from ?? "").trim();
  const actorUserId = opts.actorUserId ?? null;

  const pisRes = await db
    .prepare(
      `SELECT id, piNo, supplierName, amountSen, is_opening, invoiceDate
         FROM purchase_invoices
        WHERE orgId = ? AND status NOT IN ('DRAFT','CANCELLED')${from ? " AND invoiceDate >= ?" : ""}
        ORDER BY invoiceDate ASC, id ASC`,
    )
    .bind(...(from ? [orgId, from] : [orgId]))
    .all<{ id: string; piNo: string | null; supplierName: string | null; amountSen: number | null; isOpening?: number | boolean | null; is_opening?: number | boolean | null }>();
  const pis = pisRes.results ?? [];

  // Who already has ledger rows (hidden ones too, as ledgerHasSource sees them),
  // asked once. Asked invoice by invoice it outlasted the nightly caller.
  const inLedgerRes = await db
    .prepare("SELECT DISTINCT sourceId FROM ledger_journal_entries WHERE orgId = ? AND sourceType = 'purchase_invoice'")
    .bind(orgId)
    .all<{ sourceId?: string; source_id?: string }>();
  const inLedger = new Set((inLedgerRes.results ?? []).map((r) => r.sourceId ?? r.source_id));

  let scanned = 0, alreadyPosted = 0, openingSkipped = 0, posted = 0, postedSen = 0, failed = 0;
  const samples: { piNo: string; rm: number }[] = [];
  const failures: { piNo: string; error: string }[] = [];
  const statements: D1PreparedStatement[] = [];

  for (const pi of pis) {
    scanned++;
    if (pi.isOpening ?? pi.is_opening) { openingSkipped++; continue; }
    if (posted >= limit) break;
    try {
      // One not in that list is asked again right before it is posted.
      if (inLedger.has(pi.id) || (await ledgerHasSource(db, orgId, "purchase_invoice", pi.id))) { alreadyPosted++; continue; }
      const items = await loadItemsForPI(db, pi.id);
      // Stored items are ALREADY home MYR (toHome at create) → no conversion here.
      const lines = items.map((it) => ({
        mc: it.materialCode,
        amt: it.lineTotalSen,
        lt: it.lineType,
        taxAmt: it.taxSen,
      }));
      const { bucket, pdefault } = await mapPurchaseLinesToAccounts(db, lines);
      const apTotalSen = Math.round(Number(pi.amountSen) || 0);
      const legs: Parameters<typeof buildJournalEntryStatements>[2] = buildPiApprovalLegs({
        piNo: pi.piNo ?? pi.id,
        supplierName: pi.supplierName ?? "",
        apTotalSen,
        drBucket: bucket,
        pdefault,
      }).map((leg) => ({
        id: `lje-${crypto.randomUUID().slice(0, 12)}`,
        sourceType: "purchase_invoice",
        sourceId: pi.id,
        legNo: leg.legNo,
        accountCode: leg.accountCode,
        debitSen: leg.debitSen,
        creditSen: leg.creditSen,
        description: leg.description,
        actorUserId,
        orgId,
      }));
      const { statements: ls } = await buildJournalEntryStatements(db, orgId, legs, { docDate: String((pi as { invoiceDate?: string | null }).invoiceDate ?? "").slice(0, 10) || null });
      if (!dry) statements.push(...ls);
      posted++;
      postedSen += apTotalSen;
      if (samples.length < 8) samples.push({ piNo: pi.piNo ?? pi.id, rm: apTotalSen / 100 });
    } catch (e) {
      failed++;
      if (failures.length < 8) failures.push({ piNo: pi.piNo ?? pi.id, error: String((e as Error)?.message ?? e) });
    }
  }
  if (!dry && statements.length) await db.batch(statements);

  return {
    dry,
    from: from || null,
    scanned,
    alreadyPosted,
    openingSkipped,
    posted,
    postedRm: Math.round(postedSen) / 100,
    failed,
    samples,
    failures,
  };
}

// POST /api/purchase-invoices/backfill-gl-postings — owner-facing button
// (Purchase Invoices page "Post to GL"). Read-safe knobs:
//   ?dry=1   → report what WOULD post, write nothing.
//   ?limit=N → post at most N new PIs (incremental verification).
// ---------------------------------------------------------------------------
// POST /repair-gl-visibility — one-shot repair (BUG-2026-07-08-003, OCEAN SKY
// "2605-922" RM 723): an ACTIVE purchase invoice whose GL legs are ALL hidden
// (a void/restore cycle that missed the unhide) is invisible to every report
// AND to the backfill (ledgerHasSource sees hidden rows too). If the document
// is ACTIVE and has base legs but zero visible ones, unhide the base legs.
app.post("/repair-gl-visibility", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "update");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { piId?: string };
  const piId = String(body.piId ?? "").trim();
  if (!piId) return c.json({ success: false, error: "piId is required" }, 400);
  const db = c.var.DB;
  const orgId = getOrgId(c);
  const pi = await db
    .prepare("SELECT id, pi_no, status FROM purchase_invoices WHERE id = ?")
    .bind(piId)
    .first<{ id: string; pi_no?: string; piNo?: string; status: string }>();
  if (!pi) return c.json({ success: false, error: "PI not found" }, 404);
  if (["DRAFT", "CANCELLED"].includes(pi.status)) {
    return c.json({ success: false, error: `PI is ${pi.status} — nothing to repair` }, 400);
  }
  const legs =
    (
      await db
        .prepare(
          `SELECT id, hidden FROM ledger_journal_entries
            WHERE source_id = ? AND org_id = ? AND source_type = 'purchase_invoice'`,
        )
        .bind(piId, orgId)
        .all<{ id: string; hidden?: number }>()
    ).results ?? [];
  const total = legs.length;
  const visible = legs.filter((l) => Number(l.hidden) !== 1).length;
  if (total === 0) return c.json({ success: false, error: "No base GL legs exist — use Post to GL instead" }, 400);
  if (visible > 0) return c.json({ success: false, error: `Legs already visible (${visible}/${total}) — nothing to repair` }, 400);
  await db
    .prepare(
      `UPDATE ledger_journal_entries SET hidden = 0
        WHERE source_id = ? AND org_id = ? AND source_type = 'purchase_invoice'`,
    )
    .bind(piId, orgId)
    .run();
  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: piId,
    action: "update",
    after: { repair: "gl-visibility", piNo: pi.piNo ?? pi.pi_no ?? "", legsUnhidden: total },
  });
  return c.json({ success: true, data: { piNo: pi.piNo ?? pi.pi_no ?? "", legsUnhidden: total } });
});

app.post("/backfill-gl-postings", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "update");
  if (denied) return denied;
  const actorUserId =
    (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  const dry = c.req.query("dry") === "1" || c.req.query("dry") === "true";
  const limitRaw = parseInt(c.req.query("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : Infinity;
  // Optional floor: only post PIs dated >= from (the owner's opening cutoff —
  // anything earlier is carried by opening balances and must NOT be re-posted).
  const from = (c.req.query("from") ?? "").trim();
  const result = await backfillPiGlPostings(c.var.DB, getOrgId(c), { dry, limit, from, actorUserId });
  return c.json({ success: true, ...result });
});

// ---------------------------------------------------------------------------
// PUT /api/purchase-invoices/:id — update fields + status (with transition
// guard). Body: { status?, remarks?, invoiceDate?, dueDate?, amountSen? }
// ---------------------------------------------------------------------------
app.put("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  const db = c.var.DB;
  // Convert-chain columns must exist before we read/write invoiced_qty on a
  // cancel or items-replace.
  await ensurePiMigrations(db);
  const existing = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!existing) return c.json({ success: false, error: "PI not found" }, 404);

  const body = await c.req.json().catch(() => ({})) as {
    status?: string;
    remarks?: string;
    invoiceDate?: string;
    dueDate?: string;
    amountSen?: number;
    supplierInvoiceNo?: string | null;
    supplierDoNo?: string | null;
    purchaseOrgCode?: string;
    items?: PurchaseInvoiceItemInput[];
  };
  // Free-text length caps (hardening batch 2026-11-08) — see lib/text-caps.ts.
  const tooLong = textCapError(body, PI_HEADER_CAPS, PI_ITEM_CAPS);
  if (tooLong) return c.json({ success: false, error: tooLong }, 400);

  // Same guard as on create — an edit is exactly where a month digit gets
  // fixed, and exactly where a new one gets introduced.
  const futureEdit = futureInvoiceDate(body.invoiceDate);
  if (futureEdit) {
    return c.json(
      {
        success: false,
        error: `Invoice date ${futureEdit} is in the future — check the supplier's invoice. The payment term is calculated from this date.`,
      },
      400,
    );
  }

  // Status transition guard.
  if (body.status && body.status !== existing.status) {
    const allowed = VALID_TRANSITIONS[existing.status] ?? [];
    if (existing.status === "PARTIAL_PAID" && body.status === "PAID") {
      return c.json({ success: false, error: "Part of this invoice is already paid. Record the rest as a supplier payment." }, 409);
    }
    // Paid or cancelled, maybe by someone else a moment ago.
    if (allowed.length === 0) {
      return c.json({ success: false, error: `This invoice is already ${existing.status.toLowerCase().replace("_", " ")}, so nothing was saved. Reload the page to see it.` }, 409);
    }
    if (!allowed.includes(body.status)) {
      return c.json(
        {
          success: false,
          error: `Invalid status transition: ${existing.status} → ${body.status}. Allowed: ${allowed.join(", ") || "none"}`,
        },
        400,
      );
    }
  }

  // A posted invoice's amount is the sum of its lines, corrected in the ledger when they change. Set on its own it
  // would leave the ledger, and any debit note, on the old amount.
  if (
    body.items === undefined &&
    body.amountSen !== undefined &&
    existing.status !== "DRAFT" &&
    Math.round(Number(body.amountSen)) !== Math.round(Number(existing.amountSen) || 0) &&
    (await db.prepare("SELECT id FROM purchase_invoice_items WHERE pi_id = ? LIMIT 1").bind(id).first())
  ) {
    return c.json(
      { success: false, error: "The amount of a confirmed invoice comes from its lines, so it can't be changed on its own. Edit the lines instead." },
      409,
    );
  }

  // If items[] is given, validate and use it to recompute amountSen.
  // If items[] is omitted, leave existing items + amountSen logic untouched.
  let normalizedItems: ReturnType<typeof normalizeItems> | null = null;
  let redoUndo: D1PreparedStatement[] | null = null;
  let oldGrnItemIds: Array<string | null> = [];
  let orderIds: string[] = [];
  let added = new Map<string, number>();
  let debitNotes: string[] = [];
  if (body.items !== undefined) {
    // Line-item edits are allowed while DRAFT or CONFIRMED (owner ruling
    // 2026-06-22 / re-confirmed 2026-06-29 — "editable, with stock/ledger
    // following the change"). CONFIRMED edits flow into the GL CORRECTION
    // block below which reverses the original PI posting and posts a new one
    // for the delta. PAID has a settled payment (+ realised FX) and CANCELLED
    // has already released its GRN consumption, so both stay locked. The
    // shared rule + message keep the frontend Save handler and this guard in
    // lock-step.
    if (!isPiEditable(existing.status)) {
      return c.json(
        { success: false, error: piEditBlockedError(existing.status) },
        409,
      );
    }
    // A foreign-currency PI snapshots its exchange rate at creation (same as the
    // SST rule). This edit path has NO currency conversion — recomputing
    // amountSen from the new lines would store the FOREIGN figure as home MYR
    // and post a mis-scaled GL correction. Block it: to change a foreign PI,
    // cancel and re-raise it. (BUG-2026-06-23-008)
    const piCurrency = String(
      (existing as unknown as { currency?: string | null }).currency ?? "MYR",
    ).toUpperCase();
    if (piCurrency !== "MYR") {
      return c.json(
        {
          success: false,
          error:
            "A foreign-currency PI can't be line-edited — cancel and re-raise it (the exchange rate is fixed at creation).",
        },
        409,
      );
    }
    normalizedItems = normalizeItems(body.items);
    if (!normalizedItems.ok) {
      return c.json({ success: false, error: normalizedItems.error }, 400);
    }
    // HK-0107: a line whose body omits poId keeps its OLD line's PO (matched
    // by line id, then grn_item_id) — only then the header PO below. Without
    // this a multi-PO invoice collapsed every line onto the header PO on edit.
    const oldPiLines = (
      await db
        .prepare("SELECT * FROM purchase_invoice_items WHERE pi_id = ?")
        .bind(id)
        .all<PurchaseInvoiceItemRow>()
    ).results ?? [];
    oldGrnItemIds = oldPiLines.map((l) => l.grnItemId ?? l.grn_item_id ?? null);
    // The PO LINE (T-006 R8) is inherited the same way.
    normalizedItems.rows.forEach((r, i) => {
      if (r.poId && r.poItemId) return;
      const bodyId = (body.items?.[i] as { id?: unknown } | undefined)?.id;
      const old =
        (bodyId != null && oldPiLines.find((l) => String(l.id) === String(bodyId))) ||
        (r.grnItemId && oldPiLines.find((l) => String(l.grnItemId ?? l.grn_item_id ?? "") === r.grnItemId)) ||
        null;
      if (!r.poId) r.poId = old ? (old.poId ?? old.po_id ?? null) : null;
      if (!r.poItemId) r.poItemId = old ? (old.poItemId ?? old.po_item_id ?? null) : null;
    });
    // A guess stays a guess while the line keeps its codes; another item clears it.
    for (const r of normalizedItems.rows) {
      const pair = supplierPairKey(r.materialCode, r.supplierSku);
      r.priceDoubt ??=
        oldPiLines
          .filter((l) => supplierPairKey(l.materialCode ?? l.material_code ?? null, l.supplierSku ?? l.supplier_sku ?? null) === pair)
          .map((l) => l.price_doubt ?? l.priceDoubt ?? null)
          .find(Boolean) ?? null;
    }
    // HK-0149: a client that does not send `uom` / `poQty` keeps the old line's.
    normalizedItems.rows.forEach((r, i) => {
      if (r.uom !== undefined && r.poQty !== undefined) return;
      const bodyId = (body.items?.[i] as { id?: unknown } | undefined)?.id;
      const old =
        (bodyId != null && oldPiLines.find((l) => String(l.id) === String(bodyId))) ||
        (r.poItemId && oldPiLines.find((l) => String(l.poItemId ?? l.po_item_id ?? "") === r.poItemId)) ||
        null;
      if (r.uom === undefined) r.uom = old?.uom ?? null;
      if (r.poQty === undefined) {
        const q = old ? old.poQty ?? old.po_qty : null;
        r.poQty = q == null ? null : Number(q);
      }
    });
    const uomCheck = await resolveUomsWithAutoReceipt(
      db,
      id,
      normalizedItems.rows,
      oldPiLines,
      existing.status === "CONFIRMED" && (body.status ?? existing.status) === "CONFIRMED",
    );
    if (!uomCheck.ok) return c.json({ success: false, error: uomCheck.error }, uomCheck.status);
    redoUndo = uomCheck.undo;
    // A GRN-sourced line with no stored PO line yet (saved before R8): take
    // the PO line its GRN line was received on.
    const grnIdsNeedingPoLine = normalizedItems.rows
      .filter((r) => r.grnItemId && !r.poItemId)
      .map((r) => String(r.grnItemId));
    if (grnIdsNeedingPoLine.length > 0) {
      const res = await db
        .prepare(
          `SELECT id, po_item_id FROM grn_items WHERE id IN (${grnIdsNeedingPoLine.map(() => "?").join(", ")})`,
        )
        .bind(...grnIdsNeedingPoLine)
        .all<{ id: string | number; po_item_id?: string | null; poItemId?: string | null }>();
      const byGrnItem = new Map(
        (res.results ?? []).map((g) => [String(g.id), g.poItemId ?? g.po_item_id ?? null]),
      );
      for (const r of normalizedItems.rows) {
        if (r.grnItemId && !r.poItemId) r.poItemId = byGrnItem.get(String(r.grnItemId)) ?? null;
      }
    }
    // GRN-sourced lines drive grn_items.invoiced_qty. When this PI is being
    // re-lined, the OLD consumption is decremented (buildGrnRestoreStatements)
    // and the NEW lines re-increment. Before we commit, verify the NEW qty per
    // GRN line does not push invoiced_qty PAST that line's acceptedQty — i.e.
    // the edited invoice can't claim more than the GRN received. This is the
    // ceiling counterpart to clampDecrement's floor; together they keep
    // invoiced_qty in [0, acceptedQty].
    let ceilGuard = await checkInvoicedQtyCeilingAfterEdit(db, id, normalizedItems.rows);
    // An invoice made from one receipt names that receipt itself; its lines stay there.
    const fromReceipt = (existing as unknown as { grnId?: string | null }).grnId ?? (existing as unknown as { grn_id?: string | null }).grn_id;
    if (!ceilGuard.ok && existing.status === "CONFIRMED" && !fromReceipt) {
      await ensurePurchaseReturnTables(db);
      const spread = await spreadGrownLines(db, normalizedItems.rows, oldPiLines);
      if (spread) {
        normalizedItems.rows = spread;
        ceilGuard = await checkInvoicedQtyCeilingAfterEdit(db, id, spread);
      }
    }
    // An invoice that is already refused as it was saved (before the limits existed) can't be put right by editing it.
    const posted = existing.status !== "DRAFT";
    if (!ceilGuard.ok) {
      const asSaved = oldPiLines.map((l) => ({ grnItemId: l.grnItemId ?? l.grn_item_id ?? null, qty: Number(l.qty) || 0, materialName: l.materialName ?? l.material_name ?? "line", materialCode: l.materialCode ?? l.material_code ?? null }));
      const stored = posted ? await checkInvoicedQtyCeilingAfterEdit(db, id, asSaved) : null;
      let error = ceilGuard.error;
      if (stored && !stored.ok) {
        const lower = (stored.remaining ?? 0) > 0 ? `Lower "${stored.name}" to ${stored.remaining} on this invoice and save again.` : null;
        error = await voidAndBillAgain(db, id, `This invoice no longer matches its goods receipt ("${stored.name}")`, lower);
      }
      return c.json({ success: false, error }, 409);
    }
    // A debit note took goods off this invoice: it must go on charging for them.
    await ensurePurchaseReturnTables(db);
    debitNotes = await returnsWithDebitNote(db, id);
    if (debitNotes.length > 0) {
      const kept = claimAgainst(await loadReturnedGoods(db, id, true), [], chargedGoods(normalizedItems.rows));
      if ("error" in kept) {
        return c.json(
          { success: false, error: `A debit note was issued for goods returned from this invoice (${debitNotes.join(", ")}), so the invoice must go on charging for them. ${kept.error}` },
          409,
        );
      }
    }
    // ...AND the purchase order's own ceiling (BUG-2026-08-07-003). Without
    // this, the create-time PO guard is trivially walked around: raise the
    // invoice for 1 unit, then re-line it to 100. Same helper, so the edit
    // path can never drift from the create path. This PI's CURRENT lines are
    // EXCLUDED from already-invoiced — they are the ones being replaced, and
    // counting them too would reject even an edit that lowers the quantity.
    const editPoId =
      (existing as unknown as { purchaseOrderId?: string | null })
        .purchaseOrderId ?? null;
    const byPo = new Map<string, PoGuardRow[]>();
    for (const r of normalizedItems.rows) {
      const linePoId = r.poId ?? editPoId;
      if (!linePoId) continue; // no purchase order behind this line
      const bucket = byPo.get(String(linePoId)) ?? [];
      // ownPoIdCounts=false: on edit every stored line comes back with a poId
      // (a manual line was stored with the header PO), so a poId alone cannot
      // mean "billed off a PO line". A PO line id or a GRN line still does.
      bucket.push(poGuardRow(r, null, false));
      byPo.set(String(linePoId), bucket);
    }
    orderIds = [...byPo.keys()];
    // A unit change takes the invoice's own receipt back and posts it again.
    if (existing.status === "CONFIRMED" && !redoUndo) {
      added = addedWithoutReceipt(
        normalizedItems.rows.map((r) => ({ ...r, poId: r.poId ?? editPoId })),
        oldPiLines.map((l) => ({
          id: String(l.id),
          poId: l.poId ?? l.po_id ?? editPoId,
          poItemId: l.poItemId ?? l.po_item_id ?? null,
          materialCode: l.materialCode ?? l.material_code ?? null,
          qty: Number(l.qty) || 0,
          unitPriceSen: 0,
          lineType: l.lineType ?? l.line_type ?? null,
          grnItemId: l.grnItemId ?? l.grn_item_id ?? null,
        })),
      );
    }
    for (const [poId, rows] of byPo) {
      const poGuard = await checkPoRemaining(db, poId, rows, id);
      if (poGuard.ok) continue;
      const saved = oldPiLines.filter((l) => String(l.poId ?? l.po_id ?? editPoId) === poId);
      // HK-0149: a line billed in another unit counts the order's share it covers, as poGuardRow does.
      const asSaved = saved.map((l) => ({ materialCode: l.materialCode ?? l.material_code ?? null, qty: Number(l.uom ? l.poQty ?? l.po_qty : l.qty) || 0, poItemId: l.poItemId ?? l.po_item_id ?? null, name: l.materialName ?? l.material_name }));
      const stored = posted ? await checkPoRemaining(db, poId, asSaved, id, true) : null;
      let error = poGuard.error;
      if (stored && !stored.ok && stored.over) {
        const { code, name: itemName, poNo, remaining } = stored.over;
        const item = code || itemName;
        const others = await otherInvoicesOn(db, poId, id, code);
        const inOtherUnit = saved.some((l) => l.uom && (!code || (l.materialCode ?? l.material_code) === code));
        let lower: string | null = null;
        if (remaining > 0) {
          lower = inOtherUnit ? `Lower the quantity "${item}" covers on the order to ${remaining} and save again.` : `Lower "${item}" to ${remaining} on this invoice and save again.`;
          lower += await draftHold(db, { poId, code }, id);
        }
        error = await voidAndBillAgain(db, id, `This invoice bills more than order ${poNo ?? "it was made from"} allows for "${item}"${others.length ? ` (also billed on ${others.join(", ")})` : ""}`, lower);
      }
      return c.json({ success: false, error }, 409);
    }
  }

  // SST breakdown (owner 2026-06-30). When items[] is replaced we recompute
  // subtotal (sum of goods-line amounts) + tax (sum of per-line tax + any
  // legacy TAX-line amount); total is their sum. Otherwise the header
  // breakdown is left as-is.
  const recomputedSubtotal = normalizedItems && normalizedItems.ok
    ? normalizedItems.rows
        .filter((r) => r.lineType !== "TAX")
        .reduce((s, r) => s + r.lineTotalSen, 0)
    : null;
  const recomputedTax = normalizedItems && normalizedItems.ok
    ? normalizedItems.rows.reduce(
        (s, r) => s + (r.taxSen || 0) + (r.lineType === "TAX" ? r.lineTotalSen : 0),
        0,
      )
    : null;
  const recomputedAmount = recomputedSubtotal !== null && recomputedTax !== null
    ? recomputedSubtotal + recomputedTax
    : null;

  const existingRefs = existing as unknown as {
    supplierInvoiceNo?: string | null;
    supplier_invoice_no?: string | null;
    supplierDoNo?: string | null;
    supplier_do_no?: string | null;
    purchaseOrgCode?: string | null;
    purchase_org_code?: string | null;
  };
  const normRef = (v: string | null | undefined): string | null =>
    v == null || String(v).trim() === "" ? null : String(v).trim();
  const existingOrgCode =
    existingRefs.purchaseOrgCode ?? existingRefs.purchase_org_code ?? "HOOKKA";
  const existingRefsForBreakdown = existing as unknown as {
    subtotalSen?: number | null;
    subtotal_sen?: number | null;
    taxSen?: number | null;
    tax_sen?: number | null;
  };
  const existingSubtotal = Number(
    existingRefsForBreakdown.subtotalSen ?? existingRefsForBreakdown.subtotal_sen ?? 0,
  ) || 0;
  const existingTax = Number(
    existingRefsForBreakdown.taxSen ?? existingRefsForBreakdown.tax_sen ?? 0,
  ) || 0;
  const merged = {
    status: body.status ?? existing.status,
    remarks: body.remarks ?? existing.remarks,
    invoiceDate: body.invoiceDate ?? existing.invoiceDate,
    dueDate: body.dueDate ?? existing.dueDate,
    amountSen: recomputedAmount ?? body.amountSen ?? existing.amountSen,
    subtotalSen: recomputedSubtotal ?? existingSubtotal,
    taxSen: recomputedTax ?? existingTax,
    supplierInvoiceNo:
      body.supplierInvoiceNo !== undefined
        ? normRef(body.supplierInvoiceNo)
        : (existingRefs.supplierInvoiceNo ?? existingRefs.supplier_invoice_no ?? null),
    supplierDoNo:
      body.supplierDoNo !== undefined
        ? normRef(body.supplierDoNo)
        : (existingRefs.supplierDoNo ?? existingRefs.supplier_do_no ?? null),
    purchaseOrgCode:
      typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
        ? body.purchaseOrgCode.trim()
        : existingOrgCode || "HOOKKA",
  };
  // An edit that CHANGES the supplier invoice / DO number is held to the same
  // duplicate rule as a new invoice; an untouched number is not re-judged.
  {
    const before = [existingRefs.supplierInvoiceNo ?? existingRefs.supplier_invoice_no, existingRefs.supplierDoNo ?? existingRefs.supplier_do_no].map(normSupplierDocNo);
    const changed = [merged.supplierInvoiceNo, merged.supplierDoNo].filter(
      (n): n is string => !!n && !before.includes(normSupplierDocNo(n)),
    );
    if (changed.length > 0 && merged.status !== "CANCELLED") {
      const dup = await findDuplicateSupplierDoc(db, String(existing.supplierId ?? ""), changed, id);
      if (dup) {
        return c.json({ success: false, error: duplicateSupplierDocMessage(dup), duplicateOf: dup.piNo }, 409);
      }
    }
  }
  const now = new Date().toISOString();
  const confirming = merged.status === "CONFIRMED" && existing.status !== "CONFIRMED";
  // These change what is billed on the orders.
  const billing = confirming || (!!normalizedItems && merged.status === "CONFIRMED");
  if (billing) {
    await ensurePurchaseReturnTables(db);
    await ensureGrnMigrations(db);
  }

  const statements: D1PreparedStatement[] = [
    ...invoiceUnchangedStatements(db, existing),
    db
      .prepare(
        `UPDATE purchase_invoices SET
           status = ?, remarks = ?, invoiceDate = ?, dueDate = ?, amountSen = ?,
           subtotal_sen = ?, tax_sen = ?,
           supplier_invoice_no = ?, supplier_do_no = ?, purchase_org_code = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        merged.status,
        merged.remarks,
        merged.invoiceDate,
        merged.dueDate,
        merged.amountSen,
        merged.subtotalSen,
        merged.taxSen,
        merged.supplierInvoiceNo,
        merged.supplierDoNo,
        merged.purchaseOrgCode,
        now,
        id,
      ),
  ];

  // Replace-all semantics for items[] when provided: DELETE existing, then
  // INSERT new. CASCADE on the FK doesn't help us here — that's only on PI
  // delete. Doing it inside the same batch keeps the swap atomic.
  //
  // Convert-chain re-sync (DRAFT or APPROVED — guarded above by isPiEditable +
  // the ceiling check): the OLD lines may have consumed grn_items.invoiced_qty.
  // Decrement that consumption first, then the new lines re-increment below —
  // net effect leaves invoiced_qty correct for whatever the operator changed
  // the lines to, never below 0 (clampDecrement) and never above acceptedQty
  // (checkInvoicedQtyCeilingAfterEdit).
  if (normalizedItems && normalizedItems.ok) {
    statements.unshift(...debitNoteGuardStatements(db, id, debitNotes.length));
    const room = receiptRoomStatements(db, normalizedItems.rows.map((r) => (r.qty > 0 ? r.grnItemId : null)));
    // All of them at once, or two saves that hold one another's lines would wait for each other.
    statements.push(lockReceiptLines(db, [...oldGrnItemIds, ...normalizedItems.rows.map((r) => r.grnItemId)], confirming || added.size > 0 ? orderIds : []));
    const restoreOld = await buildGrnRestoreStatements(db, id);
    statements.push(...restoreOld);
    if (redoUndo) statements.push(...redoUndo);
    statements.push(
      db.prepare("DELETE FROM purchase_invoice_items WHERE pi_id = ?").bind(id),
    );
    for (const r of normalizedItems.rows) {
      statements.push(
        db
          .prepare(
            `INSERT INTO purchase_invoice_items (
               id, pi_id, material_code, material_name, supplier_sku,
               qty, unit_price_sen, line_total_sen, discount_sen, tax_sen, line_type, notes,
               grn_item_id, po_id, po_item_id, uom, po_qty, price_doubt, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            r.id,
            id,
            r.materialCode,
            r.materialName,
            r.supplierSku,
            r.qty,
            r.unitPriceSen,
            r.lineTotalSen,
            r.discountSen,
            r.taxSen,
            r.lineType,
            r.notes,
            r.grnItemId,
            // On update the header PO comes from the stored invoice, not the
            // body — a PUT does not re-declare it.
            r.poId ??
              (existing as unknown as { purchaseOrderId?: string | null }).purchaseOrderId ??
              null,
            r.poItemId,
            r.uom ?? null,
            r.uom ? r.poQty ?? 0 : null,
            r.priceDoubt,
            now,
            null,
          ),
      );
      // Convert-chain: re-increment grn_items.invoiced_qty for the new lines
      // (the old consumption was decremented just above). Same atomic batch.
      if (r.grnItemId && r.qty > 0) {
        statements.push(billReceiptLine(db, r.grnItemId, r.qty));
      }
    }
    statements.push(...room.check);
  }

  // Convert-chain RESTORE on cancel: if this PUT moves the PI to CANCELLED,
  // give back the GRN consumption. (CANCELLED is not in VALID_TRANSITIONS
  // today — the live remove path is DELETE — but if a cancel status is ever
  // wired this keeps invoiced_qty honest. Skipped when items[] was provided
  // since that branch already re-synced consumption.)
  if (
    !normalizedItems &&
    body.status === "CANCELLED" &&
    existing.status !== "CANCELLED"
  ) {
    const restore = await buildGrnRestoreStatements(db, id);
    statements.push(...restore);
  }

  // Kept apart from the rest: the invoice is linked to its goods receipts, and its orders are checked, before it posts.
  const posting: D1PreparedStatement[] = [];
  // ---- GL posting on status transitions (Phase 7b APPROVED / 7c PAID) ----
  if (body.status && body.status !== existing.status) {
    try {
      const orgId = getOrgId(c);
      const actorUserId =
        (c as unknown as { get: (k: string) => string | undefined }).get(
          "userId",
        ) ?? null;
      const piNo = (existing as unknown as { piNo?: string }).piNo ?? id;

      if (
        merged.status === "CONFIRMED" &&
        !(await ledgerHasSource(db, orgId, "purchase_invoice", id))
      ) {
        const lines = normalizedItems?.ok
          ? normalizedItems.rows.map((r) => ({
              mc: r.materialCode,
              amt: r.lineTotalSen,
              lt: r.lineType,
              taxAmt: r.taxSen,
            }))
          : (
              (
                await db
                  .prepare(
                    "SELECT * FROM purchase_invoice_items WHERE pi_id = ?",
                  )
                  .bind(id)
                  .all<Record<string, unknown>>()
              ).results ?? []
            ).map((r) => ({
              mc: (r.material_code ?? r.materialCode ?? null) as
                | string
                | null,
              amt: Number(r.line_total_sen ?? r.lineTotalSen ?? 0),
              lt: String(r.line_type ?? r.lineType ?? "STOCKED"),
              taxAmt: Number(r.tax_sen ?? r.taxSen ?? 0),
            }));
        const { bucket, pdefault } = await mapPurchaseLinesToAccounts(
          db,
          lines,
        );
        const apTotal = Math.round(Number(merged.amountSen) || 0);
        const legs: Parameters<typeof buildJournalEntryStatements>[2] =
          buildPiApprovalLegs({
            piNo,
            supplierName: existing.supplierName ?? "",
            apTotalSen: apTotal,
            drBucket: bucket,
            pdefault,
          }).map((leg) => ({
            id: `lje-${crypto.randomUUID().slice(0, 12)}`,
            sourceType: "purchase_invoice",
            sourceId: id,
            legNo: leg.legNo,
            accountCode: leg.accountCode,
            debitSen: leg.debitSen,
            creditSen: leg.creditSen,
            description: leg.description,
            actorUserId,
            orgId,
          }));
        const { statements: ls } = await buildJournalEntryStatements(
          db,
          orgId,
          legs,
          { docDate: [existing.invoiceDate ?? null, body.invoiceDate ?? null] },
        );
        posting.push(...ls);
      } else if (merged.status === "PAID") {
        // Mark Paid = a one-allocation, full-settlement supplier payment from
        // the ONE shared builder, so its rows and GL legs are keyed by the
        // payment no. exactly like Supplier Payments (whose Void reverses by
        // payment no.). BUG-2026-12-01-679: the old inline copy keyed
        // the legs by the PI id, so a Void reversed nothing.
        // Phase 3.6 / #1646 — a FOREIGN PI needs the payment-day rate: AP
        // clears at the BOOKED MYR, the bank pays foreign × payFxRate, the
        // difference posts as realised FX (all inside the builder).
        const bookedSen = Math.round(Number(merged.amountSen) || 0);
        const piCurrency = String(
          (existing as unknown as { currency?: string | null }).currency ?? "MYR",
        ).toUpperCase();
        const foreignSen =
          Number((existing as unknown as { foreignAmountSen?: number | null }).foreignAmountSen) || 0;
        // Same test as the builder: any non-MYR currency is foreign.
        const isForeign = piCurrency !== "MYR";
        const payRate = Number((body as { payFxRate?: number }).payFxRate) || 0;
        if (isForeign) {
          if (!(foreignSen > 0)) {
            return c.json(
              { success: false, error: `This ${piCurrency} invoice has no ${piCurrency} amount recorded, so it cannot be marked PAID. Pay it from Supplier Payments instead.` },
              400,
            );
          }
          if (!(payRate > 0)) {
            return c.json(
              { success: false, error: `This is a ${piCurrency} invoice — provide payFxRate (MYR per 1 ${piCurrency}, the payment-day rate) when marking it PAID` },
              400,
            );
          }
          statements.push(
            db.prepare("UPDATE purchase_invoices SET payFxRate = ? WHERE id = ?").bind(payRate, id),
          );
        }
        // A PI paid by the old Mark Paid and then voided still has live
        // settle legs keyed by its own id (the void could not find them).
        // Paying it again would post AP + bank a second time.
        // Net of the LIVE AP legs, so a repair (hiding or reversing them) clears it.
        const legacyAp = await db
          .prepare(
            `SELECT COALESCE(SUM(debitSen - creditSen), 0) AS s FROM ledger_journal_entries
              WHERE orgId = ? AND sourceType = 'supplier_payment' AND sourceId = ? AND hidden = 0 AND accountCode = ?`,
          )
          .bind(orgId, id, AP_CONTROL)
          .first<{ s: number | null }>();
        if ((Number(legacyAp?.s) || 0) !== 0) {
          return c.json(
            { success: false, error: "This invoice still has settlement entries from an earlier Mark Paid that were not reversed. Ask an admin to repair the ledger before marking it paid again." },
            409,
          );
        }
        if (bookedSen > 0) {
          const payFrom = apBankAcct("BANK_TRANSFER");
          const today = todayYmdMY();
          const payNo = await issueDocNumber(db, {
            bankAccountCode: payFrom,
            direction: "out",
            dateIso: today,
          });
          const built = await buildSupplierPaymentCreate(db, {
            orgId,
            actorUserId,
            supplierId: String(existing.supplierId ?? ""),
            payFrom,
            date: today,
            reference: piNo,
            allocations: [
              isForeign
                ? { piId: id, foreignSen, payRate, full: true }
                : { piId: id, payMyrSen: bookedSen, full: true },
            ],
            advanceSen: 0,
            paymentNo: payNo,
            invoiceGuarded: true,
          });
          if (!built.ok) {
            if (await invoiceHasChanged(db, existing)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
            return c.json({ success: false, error: built.error }, 400);
          }
          statements.push(...built.statements);
        }
      }
    } catch (e) {
      if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
      // Phase 1 (2026-06) — previously this catch only console.warn'd and
      // let the PI flip to APPROVED/PAID anyway, leaving the GL with NO AP
      // entry (trial balance silently out of sync, discoverable only via
      // logs). A status transition must never apply without its GL legs:
      // abort the whole request so the operator retries explicitly.
      console.error(`[ledger] failed to BUILD PI ${id} posting — aborting:`, e);
      return c.json(
        {
          success: false,
          error:
            "Failed to build the GL posting for this purchase invoice — the status change was NOT saved. Retry, and report if it persists.",
        },
        500,
      );
    }
  }

  // ---- GL CORRECTION on editing an already-CONFIRMED PI's amount ----
  // A CONFIRMED PI already posted its purchase + AP legs at the OLD amount. The
  // ledger is an append-only hash chain (journal-hash.ts) — we must NOT mutate
  // those legs. Instead, when an edit changes the amount, post a CORRECTING
  // double-entry for the DELTA against a fresh sourceId so the trial balance
  // re-syncs to the new total. A reduction reverses (credit purchase / debit
  // AP); an increase posts the same direction as the original. No transition is
  // happening here — this is the amount-changed path, distinct from the
  // status-transition block above. PAID/CANCELLED never reach here (the edit is
  // blocked by isPiEditable); legacy APPROVED rows get backfilled to CONFIRMED
  // by ensurePiMigrations() so they also flow through this path.
  if (
    normalizedItems &&
    normalizedItems.ok &&
    existing.status === "CONFIRMED" &&
    merged.status === existing.status && // no transition (handled above), also when the same status was sent
    recomputedAmount !== null &&
    recomputedAmount !== existing.amountSen
  ) {
    const editedItems = normalizedItems; // narrowed: ok-true for closure use
    try {
      const orgId = getOrgId(c);
      const actorUserId =
        (c as unknown as { get: (k: string) => string | undefined }).get(
          "userId",
        ) ?? null;
      const piNo = (existing as unknown as { piNo?: string }).piNo ?? id;
      const oldAmount = Math.round(Number(existing.amountSen) || 0);
      const newAmount = Math.round(Number(recomputedAmount) || 0);
      const delta = newAmount - oldAmount; // +ve → bill more, −ve → bill less

      // Distribute the NEW total across purchase accounts, subtract the OLD
      // distribution → per-account deltas. Each non-zero account delta debits
      // (when +) or credits (when −) the purchase bucket; AP control takes the
      // opposite side for the net delta. Reuses mapPurchaseLinesToAccounts so a
      // correction lands in the SAME 70x accounts the original PI debited.
      const newLines = editedItems.rows.map((r) => ({
        mc: r.materialCode,
        amt: r.lineTotalSen,
        lt: r.lineType,
        taxAmt: r.taxSen,
      }));
      const oldItemsRes = (
        await db
          .prepare("SELECT * FROM purchase_invoice_items WHERE pi_id = ?")
          .bind(id)
          .all<Record<string, unknown>>()
      ).results ?? [];
      const oldLines = oldItemsRes.map((r) => ({
        mc: (r.material_code ?? r.materialCode ?? null) as string | null,
        amt: Number(r.line_total_sen ?? r.lineTotalSen ?? 0),
        lt: String(r.line_type ?? r.lineType ?? "STOCKED"),
        taxAmt: Number(r.tax_sen ?? r.taxSen ?? 0),
      }));
      const { bucket: newBucket } = await mapPurchaseLinesToAccounts(db, newLines);
      const { bucket: oldBucket, pdefault } = await mapPurchaseLinesToAccounts(db, oldLines);
      const deltaBucket: Record<string, number> = {};
      for (const acct of new Set([...Object.keys(newBucket), ...Object.keys(oldBucket)])) {
        const d = (newBucket[acct] ?? 0) - (oldBucket[acct] ?? 0);
        if (d !== 0) deltaBucket[acct] = d;
      }
      // Tie the sum of account deltas to the header delta (rounding / unmapped
      // lines fall to the default purchase account, mirroring the post path).
      const sumDeltas = Object.values(deltaBucket).reduce((s, v) => s + v, 0);
      if (sumDeltas !== delta) {
        deltaBucket[pdefault] = (deltaBucket[pdefault] ?? 0) + (delta - sumDeltas);
      }

      const correctionSourceId = `${id}:edit-${Date.now()}`;
      const legs: Parameters<typeof buildJournalEntryStatements>[2] = [];
      let legNo = 1;
      for (const [acct, amt] of Object.entries(deltaBucket)) {
        if (amt === 0) continue;
        legs.push({
          id: `lje-${crypto.randomUUID().slice(0, 12)}`,
          sourceType: "purchase_invoice",
          sourceId: correctionSourceId,
          legNo: legNo++,
          accountCode: acct,
          debitSen: amt > 0 ? amt : 0,
          creditSen: amt < 0 ? -amt : 0,
          description: `Purchase edit · PI ${piNo}`,
          actorUserId,
          orgId,
        });
      }
      if (delta !== 0) {
        legs.push({
          id: `lje-${crypto.randomUUID().slice(0, 12)}`,
          sourceType: "purchase_invoice",
          sourceId: correctionSourceId,
          legNo: legNo++,
          accountCode: AP_CONTROL,
          debitSen: delta < 0 ? -delta : 0,
          creditSen: delta > 0 ? delta : 0,
          description: `AP edit · PI ${piNo} · ${existing.supplierName ?? ""}`,
          actorUserId,
          orgId,
        });
      }
      if (legs.length > 0) {
        const { statements: ls } = await buildJournalEntryStatements(db, orgId, legs, { docDate: [existing.invoiceDate ?? null, body.invoiceDate ?? null] });
        posting.push(...ls);
      }
    } catch (e) {
      if (e instanceof ClosedYearError) return c.json({ success: false, error: e.message }, 400);
      console.error(`[ledger] failed to BUILD PI ${id} edit-correction — aborting:`, e);
      return c.json(
        {
          success: false,
          error:
            "Failed to build the GL correction for this invoice edit — the change was NOT saved. Retry, and report if it persists.",
        },
        500,
      );
    }
  }

  // The pairs on file BEFORE this edit — so the learner below can tell which
  // lines the operator actually corrected.
  const priorPairs = normalizedItems && normalizedItems.ok
    ? new Set((await loadItemsForPI(db, id)).map((it) => supplierPairKey(it.materialCode, it.supplierSku)))
    : new Set<string>();

  try {
    if (!billing) await db.batch(statements);
    else {
      await inOneTransaction(db, async (tx) => {
        await tx.batch(statements);
        if (confirming) await linkInvoiceToReceipts(tx, id);
        else if (added.size > 0) await linkAddedLines(tx, id, added);
        await checkOrdersNotOverbilled(tx, id, confirming ? "confirm" : "save");
        if (posting.length > 0) await tx.batch(posting);
      });
    }
  } catch (e) {
    if (e instanceof InvoiceRefused) return c.json({ success: false, error: e.message }, 409);
    if (isInvoiceChanged(e)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
    if (isDebitNotesChanged(e)) return c.json({ success: false, error: DEBIT_NOTES_CHANGED }, 409);
    if (isReceiptReturned(e)) return c.json({ success: false, error: RECEIPT_RETURNED_ERROR }, 409);
    // T-006 R5: the re-lined quantity lost a race for a GRN line.
    if (isGrnInvoicedQtyViolation(e)) {
      return c.json({ success: false, error: GRN_INVOICED_QTY_CONFLICT }, 409);
    }
    throw e;
  }

  let learned: Learned[] = [];
  // A line the operator CORRECTED here (supplier code NICCA-6-FOG now points at
  // NICCA-06) teaches the binding, exactly as Create does — otherwise fixing it
  // on this page left the next scan of the same supplier code blank again.
  // Only changed pairs: an untouched line may be a catalogue guess from the scan
  // that Create deliberately declined to learn, and re-saving the invoice for
  // some other reason must not quietly turn it into a permanent binding.
  if (normalizedItems && normalizedItems.ok) {
    learned = (await learnSupplierBindings(
      db,
      String(existing.supplierId ?? ""),
      normalizedItems.rows.map((r) => ({
        materialCode: r.materialCode,
        supplierSku: r.supplierSku,
        supplierDescription: r.materialName,
        learnable: !priorPairs.has(supplierPairKey(r.materialCode, r.supplierSku)),
      })),
      { orgId: getOrgId(c), document: String(existing.piNo ?? id) },
    )).learned;
  }
  // An edit may take an item off the invoice; its price is then read again too.
  const priceMayMove = !!normalizedItems || existing.status === "DRAFT" || body.invoiceDate !== undefined;
  const pricesTaken = priceMayMove && isConfirmedPi(merged.status)
    ? await takePricesFromInvoice(db, getOrgId(c), id, [...priorPairs].map((k) => k.split("\u0000")[0]))
    : [];

  const restock = (merged.status === "CONFIRMED" && existing.status !== "CONFIRMED") || !!redoUndo;
  const stockIn = restock ? await autoReceivePiStock(db, id) : undefined;

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "update",
    before: existing,
    after: {
      ...merged,
      itemsReplaced: normalizedItems && normalizedItems.ok
        ? normalizedItems.rows.length
        : undefined,
      supplierCodesLearned: learned.length ? learned : undefined,
      supplierPricesTaken: pricesForLog(pricesTaken),
    },
  });

  const updated = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  const items = await loadItemsForPI(db, id);
  return c.json({
    success: true,
    data: updated ? { ...rowToPI(updated), items } : null,
    stockIn,
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/purchase-invoices/:id — only DRAFT rows are deletable.
// Approved / paid PIs are kept for audit (use PUT to flip back to DRAFT
// first if you really need to delete one). Line items are removed by the
// purchase_invoice_items.pi_id ON DELETE CASCADE FK — no app-side delete.
//
// Convert-chain RESTORE: any line that consumed a GRN line's invoiced_qty
// gives it back so the GRN line is available to invoice again. The decrement
// runs in the SAME batch as the row delete (atomic) and is computed BEFORE
// the delete, since the FK cascade is about to remove the lines it reads.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// POST /api/purchase-invoices/:id/source-document — link a file as this invoice's SOURCE document AFTER it was created.
// `sourceDocumentFileId` used to be settable only by the create, so an invoice made without its scan (or whose upload failed)
// could never show it on the desktop's "View source document". The file is uploaded first through the generic file API
// (resourceType "PI", resourceId = this invoice); this call links it.
//   · permission purchase-invoices:update; allowed on any status except CANCELLED (evidence, not a money edit);
//   · the file must exist IN THIS ORGANISATION and be attached to THIS invoice (resourceType PI, resourceId = :id);
//   · linking the file that is already the source is a no-op (safe to retry); replacing a DIFFERENT source needs
//     `replace: true` (an explicit action), otherwise 409.
// ---------------------------------------------------------------------------
// When the goods on this invoice actually arrived (owner 2026-12-02). Set only
// for the invoices dated in a later month than their goods (e.g. delivered and
// counted 31 Oct, invoiced 2 Nov). Feeds ONLY the P&L's "By goods received"
// view; the ledger, AP and the invoice date are untouched. Empty clears it.
app.put("/:id/received-date", async (c) => {
  // It moves the invoice's ledger purchase to another P&L month (#1693): a
  // finance decision, gated like void / unvoid, not by purchase-invoices:update.
  const denied = requireFinance(c);
  if (denied?.status === 403) {
    return c.json({ success: false, error: "Only Finance or a Super Admin can change an invoice's received date." }, 403);
  }
  if (denied) return denied;
  const db = c.var.DB;
  const id = c.req.param("id");
  await ensurePiReceivedDate(db);
  const body = (await c.req.json().catch(() => ({}))) as { receivedDate?: unknown };
  const norm = normReceivedDate(body.receivedDate);
  if (!norm.ok) return c.json({ success: false, error: "receivedDate must be YYYY-MM-DD, or empty to clear it" }, 400);
  const pi = await db
    .prepare(`SELECT id, piNo, invoiceDate, (to_jsonb(purchase_invoices) ->> 'received_date') AS "receivedDate"
                FROM purchase_invoices WHERE id = ? AND orgId = ?`)
    .bind(id, getOrgId(c))
    .first<{ id: string; piNo: string; invoiceDate: string | null; receivedDate: string | null }>();
  if (!pi) return c.json({ success: false, error: "PI not found" }, 404);
  const before = pi.receivedDate ?? null;
  // The same day as the invoice is no move at all — store nothing.
  const value = norm.value && norm.value === String(pi.invoiceDate ?? "").slice(0, 10) ? null : norm.value;
  if (before === value) return c.json({ success: true, data: { receivedDate: value, unchanged: true } });
  await db
    .prepare("UPDATE purchase_invoices SET received_date = ?, updated_at = ? WHERE id = ?")
    .bind(value, new Date().toISOString(), id)
    .run();
  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "set-received-date",
    before: { receivedDate: before },
    after: { receivedDate: value },
  });
  return c.json({ success: true, data: { receivedDate: value } });
});

app.post("/:id/source-document", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "update");
  if (denied) return denied;
  const db = c.var.DB;
  const id = c.req.param("id");
  await ensurePiMigrations(db);
  const body = (await c.req.json().catch(() => ({}))) as { fileId?: unknown; replace?: unknown };
  const fileId = String(body.fileId ?? "").trim();
  if (!fileId) return c.json({ success: false, error: "fileId is required" }, 400);
  const pi = await db.prepare("SELECT * FROM purchase_invoices WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!pi) return c.json({ success: false, error: "PI not found" }, 404);
  if (String(pi.status ?? "").toUpperCase() === "CANCELLED") {
    return c.json({ success: false, error: "A cancelled invoice takes no new source document." }, 409);
  }
  const file = await db
    .prepare("SELECT id, resourceType, resourceId FROM file_assets WHERE id = ? AND orgId = ?")
    .bind(fileId, getOrgId(c))
    .first<Record<string, unknown>>();
  if (!file) return c.json({ success: false, error: "File not found" }, 404);
  const fileType = String(file.resourceType ?? file.resource_type ?? "");
  const fileOwner = String(file.resourceId ?? file.resource_id ?? "");
  if (fileType !== "PI" || fileOwner !== id) {
    return c.json({ success: false, error: "That file is not attached to this invoice." }, 400);
  }
  const current = String(pi.sourceDocumentFileId ?? pi.source_document_file_id ?? "").trim();
  if (current === fileId) return c.json({ success: true, data: { sourceDocumentFileId: fileId, unchanged: true } });
  if (current && body.replace !== true) {
    return c.json({ success: false, error: "This invoice already has a source document. Replacing it needs an explicit confirmation." }, 409);
  }
  await db
    .prepare("UPDATE purchase_invoices SET source_document_file_id = ?, updated_at = ? WHERE id = ?")
    .bind(fileId, new Date().toISOString(), id)
    .run();
  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: current ? "replace-source-document" : "link-source-document",
    before: { sourceDocumentFileId: current || null },
    after: { sourceDocumentFileId: fileId },
  });
  return c.json({ success: true, data: { sourceDocumentFileId: fileId, unchanged: false } });
});

app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-invoices", "delete");
  if (denied) return denied;

  const id = c.req.param("id");
  const db = c.var.DB;
  await ensurePiMigrations(db);
  const existing = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!existing) return c.json({ success: false, error: "PI not found" }, 404);
  if (existing.status !== "DRAFT") {
    return c.json(
      {
        success: false,
        error: `Only DRAFT invoices can be deleted (current: ${existing.status})`,
      },
      409,
    );
  }

  // Restore GRN availability for every line this PI consumed, then delete —
  // both in one atomic batch so a partial failure can't leave invoiced_qty
  // double-counted with the rows gone.
  const restore = await buildGrnRestoreStatements(db, id);
  try {
    await db.batch([
      ...invoiceUnchangedStatements(db, existing),
      ...restore,
      db.prepare("DELETE FROM purchase_invoices WHERE id = ?").bind(id),
    ]);
  } catch (e) {
    if (isInvoiceChanged(e)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
    throw e;
  }

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "delete",
    before: existing,
  });
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// The ledger state of one purchase invoice, as NET amounts per account.
//
// `base` = what raising the invoice posted (its own legs plus any edit legs).
// `total` = the net of EVERY visible leg, reversals included.
//
// Void and unvoid are then the same operation with a different target:
//   void   → target 0     (delta = −total)      the liability disappears
//   unvoid → target base  (delta = base − total) the liability comes back
//
// Deriving the delta from what is actually posted — rather than counting how
// many times each button was pressed — is what makes a void → unvoid → void
// cycle safe. A press whose delta is all-zero has nothing to do and writes
// nothing, so every one of them is idempotent for free. The earlier
// "has it ever been voided?" test could not tell a second void from a redundant
// one, and would have skipped the reversal on a re-void after an unvoid,
// leaving the liability on 400-0000 while the subledger dropped the invoice.
// ---------------------------------------------------------------------------
const PI_REVERSAL_TYPES = ["purchase_invoice_void", "purchase_invoice_unvoid"];

async function loadPiLedgerNet(
  db: D1Database,
  piId: string,
): Promise<{ base: Map<string, number>; total: Map<string, number>; orgId: string | null; legs: number }> {
  const res = await db
    .prepare(
      `SELECT accountCode, sourceType, debitSen, creditSen, orgId FROM ledger_journal_entries
        WHERE (sourceId = ? OR sourceId LIKE ?) AND hidden = 0 AND sourceType LIKE 'purchase_invoice%'`,
    )
    // An edit posts its correction under '<id>:edit-<stamp>'.
    .bind(piId, `${piId}:edit-%`)
    .all<{ accountCode: string; sourceType: string; debitSen: number; creditSen: number; orgId: string }>();
  const rows = res.results ?? [];
  const base = new Map<string, number>();
  const total = new Map<string, number>();
  let orgId: string | null = null;
  for (const l of rows) {
    orgId = l.orgId ?? orgId;
    const signed = (Number(l.debitSen) || 0) - (Number(l.creditSen) || 0);
    total.set(l.accountCode, (total.get(l.accountCode) ?? 0) + signed);
    if (!PI_REVERSAL_TYPES.includes(String(l.sourceType))) {
      base.set(l.accountCode, (base.get(l.accountCode) ?? 0) + signed);
    }
  }
  return { base, total, orgId, legs: rows.length };
}

/** Legs that move the invoice's ledger position from `total` to `target`. */
async function buildPiDeltaLegs(
  db: D1Database,
  target: Map<string, number>,
  total: Map<string, number>,
  opts: { sourceType: string; sourceId: string; description: string; actorUserId: string | null; orgId: string },
): Promise<Parameters<typeof buildJournalEntryStatements>[2]> {
  const accounts = new Set([...target.keys(), ...total.keys()]);
  const deltas = [...accounts]
    .map((accountCode) => ({ accountCode, delta: (target.get(accountCode) ?? 0) - (total.get(accountCode) ?? 0) }))
    .filter((d) => d.delta !== 0);
  if (deltas.length === 0) return [];
  // BUG-2026-10-14-286: a second void / unvoid / re-sync of the same invoice
  // reuses this sourceType + sourceId, and the ledger is UNIQUE on legNo.
  const maxRow = await db
    .prepare(
      "SELECT COALESCE(MAX(legNo), 0) AS m FROM ledger_journal_entries WHERE sourceType = ? AND sourceId = ?",
    )
    .bind(opts.sourceType, opts.sourceId)
    .first<{ m: number }>();
  const legs: Parameters<typeof buildJournalEntryStatements>[2] = [];
  let legNo = (Number(maxRow?.m) || 0) + 1;
  for (const { accountCode, delta } of deltas) {
    legs.push({
      id: `lje-${crypto.randomUUID().slice(0, 12)}`,
      sourceType: opts.sourceType,
      sourceId: opts.sourceId,
      legNo: legNo++,
      accountCode,
      debitSen: delta > 0 ? delta : 0,
      creditSen: delta < 0 ? -delta : 0,
      description: opts.description,
      actorUserId: opts.actorUserId,
      orgId: opts.orgId,
    });
  }
  return legs;
}

// ---------------------------------------------------------------------------
// POST /api/purchase-invoices/:id/void — cancel a POSTED purchase invoice.
//
// Owner 2026-08-05, on an imported GVP invoice: 「帮我做 void 的功能」. Until
// now the only way out of CONFIRMED was PAID: DELETE is DRAFT-only and the
// status machine has no CANCELLED edge, so a wrongly-imported invoice sat in
// the creditor aging and on 400-0000 forever (PI-2605-011: RM 2,650 of GVP's
// balance was exactly this).
//
// Voiding must undo everything raising it did, or the books drift:
//   • REVERSE the GL — mirror the invoice's own VISIBLE legs per account, so
//     400-0000 and the expense accounts come back to where they were. Org-
//     agnostic and derived from what is actually posted (the same rule
//     buildCancelReversalStatements uses for sales invoices), because an
//     imported document's legs may carry a different orgId.
//   • RELEASE the convert chain — give grn_items.invoiced_qty back, or the
//     GRN can never be billed again.
//   • Flip status to CANCELLED so every aging / recon / P&L reader drops it.
//
// Refused when any money has been applied: un-apply the payment first, so a
// void can never silently strand a supplier payment against a dead invoice.
// Refused too once a debit note for returned goods was issued against it: the
// note already lowered what we owe, and the void would take the bill off again.
// Idempotent — voiding twice is a no-op, not a double reversal.
// ---------------------------------------------------------------------------
app.post("/:id/void", async (c) => {
  const denied = requireFinance(c);
  if (denied) return denied;

  const id = c.req.param("id");
  const db = c.var.DB;
  await ensurePiMigrations(db);

  const pi = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!pi) return c.json({ success: false, error: "Purchase invoice not found" }, 404);

  const status = String(pi.status ?? "");
  if (status === "CANCELLED") {
    return c.json({ success: true, data: { id, status: "CANCELLED", alreadyVoid: true } });
  }
  if (status === "DRAFT") {
    return c.json(
      { success: false, error: "A draft isn't posted — delete it instead of voiding it." },
      409,
    );
  }
  const paidSen = Number(
    (pi as unknown as { paid_amount_sen?: number; paidAmountSen?: number }).paidAmountSen ??
      (pi as unknown as { paid_amount_sen?: number }).paid_amount_sen ??
      0,
  );
  if (paidSen > 0) {
    return c.json(
      {
        success: false,
        error: `RM ${(paidSen / 100).toFixed(2)} has been paid against this invoice — void or un-apply that payment first.`,
      },
      409,
    );
  }

  // Refused like a paid invoice: the note already took these goods off what we owe.
  await ensurePurchaseReturnTables(db);
  const debitNotes = await returnsWithDebitNote(db, id);
  if (debitNotes.length > 0) {
    return c.json(
      {
        success: false,
        error: `A debit note was already issued for goods returned from this invoice (${debitNotes.join(", ")}), so it can't be voided: the supplier's balance would be reduced twice. If something else on it is wrong, edit the invoice and keep the returned goods on it.`,
      },
      409,
    );
  }

  // The invoice, then its receipt lines, then the ledger: every save takes them in this order.
  const statements: D1PreparedStatement[] = [
    ...invoiceUnchangedStatements(db, pi),
    ...debitNoteGuardStatements(db, id, 0),
    // 1. Give the GRN lines their availability back.
    ...(await buildGrnRestoreStatements(db, id)),
  ];
  const actorUserId =
    (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;

  // 2. Move the invoice's ledger position to zero — target 0, delta = −total.
  const { total, orgId: legOrgId, legs } = await loadPiLedgerNet(db, id);
  const revLegs = await buildPiDeltaLegs(db, new Map(), total, {
    sourceType: "purchase_invoice_void",
    sourceId: id,
    description: `Void · PI ${pi.piNo ?? id} · ${pi.supplierName ?? ""}`,
    actorUserId,
    orgId: legOrgId ?? getOrgId(c),
  });
  if (revLegs.length > 0) {
    const { statements: ls } = await buildJournalEntryStatements(db, legOrgId ?? getOrgId(c), revLegs, { docDate: pi.invoiceDate ?? null });
    statements.push(...ls);
  }

  // 3. Drop it out of every subledger read, remembering what to restore to.
  statements.push(
    db
      .prepare(
        "UPDATE purchase_invoices SET status = 'CANCELLED', pre_void_status = ?, updated_at = ? WHERE id = ?",
      )
      .bind(status, new Date().toISOString(), id),
  );

  try {
    await db.batch(statements);
  } catch (e) {
    if (isInvoiceChanged(e)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
    if (isDebitNotesChanged(e)) return c.json({ success: false, error: DEBIT_NOTES_CHANGED }, 409);
    throw e;
  }

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "void",
    before: { status, amountSen: pi.amountSen },
    after: { status: "CANCELLED", reversedLegs: legs },
  });

  return c.json({
    success: true,
    data: { id, piNo: pi.piNo, status: "CANCELLED", reversedLegs: legs },
  });
});

// ---------------------------------------------------------------------------
// POST /api/purchase-invoices/:id/unvoid — bring a CANCELLED invoice back.
//
// Owner 2026-08-05: clearing a batch of duplicate invoices, he voided the wrong
// half of the SUNMAT pair — the copy carrying the supplier's DO number — and
// asked for a way back (「我要可以 unvoid function」). Without one the only
// recovery is re-keying the invoice under a new number, which loses its
// history and its place in the numbering.
//
// It is void run backwards, and every step has to reverse:
//   • the ledger goes back to `base` (see loadPiLedgerNet) — appended as a new
//     `purchase_invoice_unvoid` batch, never by deleting the void legs: the
//     journal is hash-chained and append-only.
//   • the GRN lines are re-consumed — and REFUSED if another invoice has taken
//     that quantity in the meantime, because restoring would push
//     invoiced_qty past what was actually received.
//   • the status returns to what it was before the void, not a guess.
//
// Idempotent: unvoiding a live invoice changes nothing and says so.
// ---------------------------------------------------------------------------
app.post("/:id/unvoid", async (c) => {
  const denied = requireFinance(c);
  if (denied) return denied;

  const id = c.req.param("id");
  const db = c.var.DB;
  await ensurePiMigrations(db);

  const pi = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!pi) return c.json({ success: false, error: "Purchase invoice not found" }, 404);

  const status = String(pi.status ?? "");
  if (status !== "CANCELLED") {
    return c.json({ success: true, data: { id, piNo: pi.piNo, status, alreadyLive: true } });
  }

  // The GRN lines this invoice used to claim must still be free, or restoring
  // it would bill more than was received.
  await ensurePurchaseReturnTables(db);
  await ensureGrnMigrations(db);
  const reconsume = await buildGrnReconsumeStatements(db, id);
  if (!reconsume.ok) return c.json({ success: false, error: reconsume.error }, 409);

  // The invoice before its receipt lines, as a return saved from an invoice locks them; the ledger last.
  const orderIds = ((await db.prepare("SELECT DISTINCT po_id FROM purchase_invoice_items WHERE pi_id = ?").bind(id).all<{ po_id?: string | null; poId?: string | null }>()).results ?? [])
    .map((r) => r.poId ?? r.po_id)
    .filter((x): x is string => !!x);
  const claim = [...invoiceUnchangedStatements(db, pi), lockReceiptLines(db, reconsume.lines, orderIds), ...reconsume.statements];
  const statements: D1PreparedStatement[] = [];
  const actorUserId =
    (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;

  const { base, total, orgId: legOrgId, legs } = await loadPiLedgerNet(db, id);
  const restoreLegs = await buildPiDeltaLegs(db, base, total, {
    sourceType: "purchase_invoice_unvoid",
    sourceId: id,
    description: `Unvoid · PI ${pi.piNo ?? id} · ${pi.supplierName ?? ""}`,
    actorUserId,
    orgId: legOrgId ?? getOrgId(c),
  });
  if (restoreLegs.length > 0) {
    const { statements: ls } = await buildJournalEntryStatements(db, legOrgId ?? getOrgId(c), restoreLegs, { docDate: pi.invoiceDate ?? null });
    statements.push(...ls);
  }

  const restored =
    String(
      (pi as unknown as { pre_void_status?: string | null; preVoidStatus?: string | null })
        .preVoidStatus ??
        (pi as unknown as { pre_void_status?: string | null }).pre_void_status ??
        "",
    ) || "CONFIRMED";
  statements.push(
    db
      .prepare(
        "UPDATE purchase_invoices SET status = ?, pre_void_status = NULL, updated_at = ? WHERE id = ?",
      )
      .bind(restored, new Date().toISOString(), id),
  );

  try {
    await inOneTransaction(db, async (tx) => {
      await tx.batch(claim);
      await checkReceiptsPosted(tx, id);
      await checkOrdersNotOverbilled(tx, id, "restore");
      await tx.batch(statements);
    });
  } catch (e) {
    if (e instanceof InvoiceRefused) return c.json({ success: false, error: e.message }, 409);
    if (isInvoiceChanged(e)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
    if (isReceiptReturned(e)) return c.json({ success: false, error: RECEIPT_RETURNED_ERROR }, 409);
    // T-006 R5: another invoice took the GRN quantity after the check above.
    if (isGrnInvoicedQtyViolation(e)) {
      return c.json({ success: false, error: GRN_INVOICED_QTY_CONFLICT }, 409);
    }
    throw e;
  }

  const pricesTaken = isConfirmedPi(restored) ? await takePricesFromInvoice(db, getOrgId(c), id) : [];

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "unvoid",
    before: { status: "CANCELLED", amountSen: pi.amountSen },
    after: { status: restored, restoredLegs: restoreLegs.length, ledgerLegsSeen: legs, supplierPricesTaken: pricesForLog(pricesTaken) },
  });

  return c.json({
    success: true,
    data: { id, piNo: pi.piNo, status: restored, restoredLegs: restoreLegs.length },
  });
});

// ---------------------------------------------------------------------------
// POST /api/purchase-invoices/:id/resync-gl?dryRun=false
//
// Move a CONFIRMED invoice's ledger position to what its lines say TODAY.
//
// ## Why this exists
//
// The PUT path already posts a correcting double-entry when an edit changes a
// CONFIRMED invoice's amount. It fires on `recomputedAmount !== existing.amountSen`
// — so it is blind to a repair that writes the lines directly, which is exactly
// what `import-completion/rounded-price-repair.ts` does: by the time it finishes,
// the header already agrees with the lines and there is no delta left to detect.
// Measured on prod 2026-08-28: five invoices whose face had moved while the GL
// still carried the old amount, and they were the ONLY `pi_gl_mismatch` rows in
// the system.
//
// ## Why it is safe to run twice
//
// It reuses `loadPiLedgerNet` + `buildPiDeltaLegs`, the same pair the void path
// uses. Those derive the move from WHAT IS ACTUALLY POSTED rather than from a
// count of button presses — so a second call computes an all-zero delta and
// writes nothing. Idempotence is a property of the arithmetic here, not a flag.
//
// The legs carry `purchase_invoice_restate_post`, deliberately reusing an
// existing suffix in `doc-date.ts`'s alternation so they date to the INVOICE,
// not to the day the repair ran. Inventing a new sourceType is a two-file change
// and forgetting the second file is silent — that is BUG-2026-08-06-001, class
// C5, which has now happened three times.
//
// Refused on anything but CONFIRMED-and-unpaid: a DRAFT was never posted (use
// backfill-gl-postings), a CANCELLED invoice is deliberately at zero, and a paid
// one is a credit note, not an edit.
// ---------------------------------------------------------------------------
app.post("/:id/resync-gl", async (c) => {
  const denied = requireFinance(c);
  if (denied) return denied;
  const id = c.req.param("id");
  const db = c.var.DB;
  await ensurePiMigrations(db);
  const dryRun = c.req.query("dryRun") !== "false";

  const pi = await db
    .prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(id)
    .first<PurchaseInvoiceRow>();
  if (!pi) return c.json({ success: false, error: "Purchase invoice not found" }, 404);

  const status = String(pi.status ?? "");
  if (status !== "CONFIRMED") {
    return c.json(
      {
        success: false,
        error:
          status === "DRAFT"
            ? "A draft has no posting to re-sync."
            : status === "CANCELLED"
              ? "A voided invoice is deliberately netted to zero."
              : `An invoice in ${status} has money applied — correct it with a credit note, not a re-sync.`,
      },
      409,
    );
  }
  const paidSen = Number(
    (pi as unknown as { paidAmountSen?: number; paid_amount_sen?: number }).paidAmountSen ??
      (pi as unknown as { paid_amount_sen?: number }).paid_amount_sen ??
      0,
  );
  if (paidSen > 0) {
    return c.json(
      {
        success: false,
        error: `RM ${(paidSen / 100).toFixed(2)} has been paid against this invoice — un-apply the payment first.`,
      },
      409,
    );
  }

  const { total, orgId: legOrgId, legs } = await loadPiLedgerNet(db, id);
  if (legs === 0) {
    return c.json(
      {
        success: false,
        error:
          "This invoice has never been posted, so there is nothing to re-sync — use /backfill-gl-postings to post it.",
      },
      409,
    );
  }

  // The TARGET: what this invoice's CURRENT lines would post as, built through
  // the same mapper + leg builder the original posting used, so a correction
  // lands in the same 70x accounts rather than a parallel set.
  const itemRows =
    (
      await db
        .prepare("SELECT * FROM purchase_invoice_items WHERE pi_id = ?")
        .bind(id)
        .all<Record<string, unknown>>()
    ).results ?? [];
  const lines = itemRows.map((r) => ({
    mc: (r.material_code ?? r.materialCode ?? null) as string | null,
    amt: Number(r.line_total_sen ?? r.lineTotalSen ?? 0),
    lt: String(r.line_type ?? r.lineType ?? "STOCKED"),
    taxAmt: Number(r.tax_sen ?? r.taxSen ?? 0),
  }));
  const { bucket, pdefault } = await mapPurchaseLinesToAccounts(db, lines);
  const apTotalSen = Math.round(Number(pi.amountSen) || 0);
  const wanted = buildPiApprovalLegs({
    piNo: String(pi.piNo ?? id),
    supplierName: String(pi.supplierName ?? ""),
    apTotalSen,
    drBucket: bucket,
    pdefault,
  });
  const target = new Map<string, number>();
  for (const l of wanted) {
    target.set(
      l.accountCode,
      (target.get(l.accountCode) ?? 0) + (Number(l.debitSen) || 0) - (Number(l.creditSen) || 0),
    );
  }

  const actorUserId =
    (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  const orgId = legOrgId ?? getOrgId(c);
  const deltaLegs = await buildPiDeltaLegs(db, target, total, {
    sourceType: "purchase_invoice_restate_post",
    sourceId: id,
    description: `GL re-sync · PI ${pi.piNo ?? id} · ${pi.supplierName ?? ""}`,
    actorUserId,
    orgId,
  });

  const movement = deltaLegs.map((l) => ({
    accountCode: l.accountCode,
    debitSen: l.debitSen,
    creditSen: l.creditSen,
  }));

  if (deltaLegs.length === 0) {
    return c.json({
      success: true,
      dryRun,
      data: { id, piNo: pi.piNo, alreadyInSync: true, apTotalSen, movement: [] },
    });
  }
  if (dryRun) {
    return c.json({
      success: true,
      dryRun: true,
      data: { id, piNo: pi.piNo, alreadyInSync: false, apTotalSen, movement },
    });
  }

  const { statements } = await buildJournalEntryStatements(db, orgId, deltaLegs, { docDate: pi.invoiceDate ?? null });
  try {
    await db.batch([
      ...invoiceUnchangedStatements(db, pi),
      ...statements,
      // So that a save worked out before this one finds the invoice changed.
      db.prepare("UPDATE purchase_invoices SET updated_at = ? WHERE id = ?").bind(new Date().toISOString(), id),
    ]);
  } catch (e) {
    if (isInvoiceChanged(e)) return c.json({ success: false, error: INVOICE_CHANGED }, 409);
    throw e;
  }

  await emitAudit(c, {
    resource: "purchase-invoices",
    resourceId: id,
    action: "resync-gl",
    before: { amountSen: pi.amountSen, ledgerLegsSeen: legs },
    after: { apTotalSen, correctionLegs: movement },
  });

  return c.json({
    success: true,
    dryRun: false,
    data: { id, piNo: pi.piNo, alreadyInSync: false, apTotalSen, movement },
  });
});

export default app;
