// ---------------------------------------------------------------------------
// purchase-returns.ts — supplier-side returns (owner 2026-07-30), the mirror of
// delivery-returns.ts. Slice 1: create a Purchase Return from a Purchase
// Invoice (pick lines + qty + editable return cost + reason), PR numbering, and
// list / detail reads. NO inventory or AP ledger movement yet — status stays
// OPEN (slices 2 + 3 add the stock reversal + the supplier Debit Note, each
// owner-verified). See docs/plans/2026-07-30-purchase-return.md.
//
// RBAC-gated on `purchase-invoices` (same resource as the source doc);
// tenant-scoped by org_id. Tables self-applied at runtime.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { idempotent } from "../lib/idempotency";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import {
  ensurePurchaseReturnTables,
  createCheckedPurchaseReturn,
  loadPiItemsForReturn,
  loadGrnItemsForReturn,
  applyPurchaseReturnStockOut,
  issuePurchaseReturnDebitNote,
  purchaseReturnRestoreStatements,
  resolveManualReturnLines,
  type PRCreateItem,
} from "../lib/purchase-return-create";
import { piReturnBlockedError } from "../../lib/purchase-edit-rules";
import { recomputePoStatusFromReceipts } from "./grn";

const app = new Hono<Env>();

function actingUserId(c: Context<Env>): string | null {
  return (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
}
const pick = (r: Record<string, unknown>, snake: string, camel: string): unknown =>
  r[snake] ?? r[camel];

// GET /api/purchase-returns — list (newest first)
app.get("/", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "read");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const res = await c.var.DB.prepare(
    `SELECT * FROM purchase_returns WHERE org_id = ? OR org_id IS NULL
      ORDER BY created_at DESC`,
  )
    .bind(getOrgId(c))
    .all<Record<string, unknown>>();
  return c.json({ success: true, data: res.results ?? [] });
});

// GET /api/purchase-returns/source/pi/:piId — the PI header + its returnable
// (stocked) lines, so the create form can pre-fill the picker.
app.get("/source/pi/:piId", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "read");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const piId = c.req.param("piId");
  const pi = await c.var.DB.prepare("SELECT * FROM purchase_invoices WHERE id = ?")
    .bind(piId)
    .first<Record<string, unknown>>();
  if (!pi) return c.json({ success: false, error: "Purchase invoice not found" }, 404);
  const blocked = piReturnBlockedError(String(pi.status ?? ""));
  if (blocked) return c.json({ success: false, error: blocked }, 409);
  const items = await loadPiItemsForReturn(c.var.DB, piId);
  return c.json({
    success: true,
    data: {
      purchaseInvoiceId: piId,
      piNo: String(pick(pi, "pi_no", "piNo") ?? ""),
      supplierId: String(pick(pi, "supplier_id", "supplierId") ?? ""),
      supplierName: String(pick(pi, "supplier_name", "supplierName") ?? ""),
      status: String(pi.status ?? ""),
      paidAmountSen: Number(pick(pi, "paid_amount_sen", "paidAmountSen") ?? 0),
      items,
    },
  });
});

// GET /api/purchase-returns/source/grn/:grnId — a GRN header + its received
// lines, so a return can be created straight from a goods receipt.
app.get("/source/grn/:grnId", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "read");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const grnId = c.req.param("grnId");
  const grn = await c.var.DB.prepare("SELECT * FROM grns WHERE id = ?")
    .bind(grnId)
    .first<Record<string, unknown>>();
  if (!grn) return c.json({ success: false, error: "Goods receipt not found" }, 404);
  const items = await loadGrnItemsForReturn(c.var.DB, grnId);
  return c.json({
    success: true,
    data: {
      grnId,
      grnNo: String(pick(grn, "grnNumber", "grn_number") ?? ""),
      supplierId: String(pick(grn, "supplier_id", "supplierId") ?? ""),
      supplierName: String(pick(grn, "supplier_name", "supplierName") ?? ""),
      status: String(grn.status ?? ""),
      // A GRN return is not invoiced → no supplier Debit Note step.
      fromGrn: true,
      items,
    },
  });
});

// GET /api/purchase-returns/:id — header + items
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "read");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const id = c.req.param("id");
  const header = await c.var.DB.prepare(
    "SELECT * FROM purchase_returns WHERE id = ? AND (org_id = ? OR org_id IS NULL)",
  )
    .bind(id, getOrgId(c))
    .first<Record<string, unknown>>();
  if (!header) return c.json({ success: false, error: "Purchase return not found" }, 404);
  const items = await c.var.DB.prepare(
    "SELECT * FROM purchase_return_items WHERE purchase_return_id = ? ORDER BY id ASC",
  )
    .bind(id)
    .all<Record<string, unknown>>();
  return c.json({ success: true, data: { ...header, items: items.results ?? [] } });
});

// POST /api/purchase-returns — create from a PI, a GRN, or (manual: true) no ERP document
app.post("/", idempotent(), async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "create");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const purchaseInvoiceId = String(b.purchaseInvoiceId ?? b.purchase_invoice_id ?? "").trim();
  const grnId = String(b.grnId ?? b.grn_id ?? "").trim();
  // No PI / GRN in the ERP (old paper invoice or PO): pick the supplier, type
  // the lines; `oldDocRef` keeps the paper document no. (owner 2026-11-30).
  const manual = !purchaseInvoiceId && !grnId && b.manual === true;
  const manualSupplierId = String(b.supplierId ?? "").trim();
  if (!purchaseInvoiceId && !grnId && !manual) {
    return c.json({ success: false, error: "a source purchaseInvoiceId or grnId is required" }, 400);
  }
  if (manual && !manualSupplierId) {
    return c.json({ success: false, error: "Pick a supplier." }, 400);
  }
  const rawItems = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : [];
  let items: PRCreateItem[] = rawItems
    .map((it) => ({
      purchaseInvoiceItemId: it.purchaseInvoiceItemId ? String(it.purchaseInvoiceItemId) : undefined,
      materialCode: (it.materialCode as string) ?? null,
      materialName: (it.materialName as string) ?? "",
      supplierSku: (it.supplierSku as string) ?? null,
      grnItemId: (it.grnItemId as string) ?? null,
      quantity: Number(it.quantity ?? 0),
      unitCostSen: Number(it.unitCostSen ?? 0),
      problem: (it.problem as string) ?? "",
    }))
    .filter((it) => Number(it.quantity) > 0);
  if (items.length === 0) {
    return c.json({ success: false, error: "at least one line with quantity > 0 is required" }, 400);
  }
  // Snapshot the supplier + source-doc no from the source header (PI or GRN).
  let src: {
    purchaseInvoiceId?: string;
    piNo?: string;
    grnId?: string;
    grnNo?: string;
    supplierId: string;
    supplierName: string;
  };
  if (manual) {
    const sup = await c.var.DB.prepare("SELECT id, name FROM suppliers WHERE id = ? AND orgId = ?")
      .bind(manualSupplierId, getOrgId(c))
      .first<{ id: string; name: string | null }>();
    if (!sup) return c.json({ success: false, error: "Supplier not found" }, 404);
    const resolved = await resolveManualReturnLines(c.var.DB, getOrgId(c), items);
    if ("error" in resolved) return c.json({ success: false, error: resolved.error }, 400);
    items = resolved.items;
    // pi_no holds the paper document no.; purchase_invoice_id stays empty, so
    // nothing reads it as an ERP invoice.
    src = { piNo: String(b.oldDocRef ?? "").trim().slice(0, 100), supplierId: sup.id, supplierName: sup.name ?? "" };
  } else if (purchaseInvoiceId) {
    const pi = await c.var.DB.prepare("SELECT * FROM purchase_invoices WHERE id = ?")
      .bind(purchaseInvoiceId)
      .first<Record<string, unknown>>();
    if (!pi) return c.json({ success: false, error: "Purchase invoice not found" }, 404);
    src = {
      purchaseInvoiceId,
      piNo: String(pick(pi, "pi_no", "piNo") ?? ""),
      supplierId: String(pick(pi, "supplier_id", "supplierId") ?? ""),
      supplierName: String(pick(pi, "supplier_name", "supplierName") ?? ""),
    };
  } else {
    const grn = await c.var.DB.prepare("SELECT * FROM grns WHERE id = ?")
      .bind(grnId)
      .first<Record<string, unknown>>();
    if (!grn) return c.json({ success: false, error: "Goods receipt not found" }, 404);
    src = {
      grnId,
      grnNo: String(pick(grn, "grnNumber", "grn_number") ?? ""),
      supplierId: String(pick(grn, "supplier_id", "supplierId") ?? ""),
      supplierName: String(pick(grn, "supplier_name", "supplierName") ?? ""),
    };
  }
  // The invoice's status and every limit are checked with the save, in its transaction.
  const created = await createCheckedPurchaseReturn(c.var.DB, {
    ...src,
    reason: String(b.reason ?? ""),
    notes: String(b.notes ?? ""),
    resolution: b.resolution ? String(b.resolution) : "REFUND",
    createdBy: actingUserId(c),
    orgId: getOrgId(c),
    items,
  });
  if (!created.ok) return c.json({ success: false, error: created.error }, 409);
  // T-006 R6 — the return gave receivedQty back; a RECEIVED PO is open again.
  for (const poId of created.poIds) await recomputePoStatusFromReceipts(c.var.DB, poId);
  await emitAudit(c, { resource: "purchase-returns", resourceId: created.id, action: "create", after: { returnNo: created.returnNo, reason: String(b.reason ?? ""), resolution: b.resolution ? String(b.resolution) : "REFUND", lines: items.length } });
  return c.json({ success: true, data: { id: created.id, returnNo: created.returnNo } });
});

// POST /api/purchase-returns/:id/confirm — slice 2: reverse the stock (the
// goods leave inventory). FIFO-consumes the material's batches + drops
// balanceQty + emits cost_ledger OUT rows, all in one atomic batch. Idempotent:
// fires only while OPEN, flips to STOCK_OUT. The supplier Debit Note + AP is
// slice 3. Inventory-critical → owner verifies on staging before prod.
app.post("/:id/confirm", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "update");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const id = c.req.param("id");
  const result = await applyPurchaseReturnStockOut(c.var.DB, id, getOrgId(c));
  if (!result.ok) {
    const code = result.error === "not found" ? 404 : 409;
    return c.json({ success: false, error: result.error || "confirm failed" }, code);
  }
  await emitAudit(c, { resource: "purchase-returns", resourceId: id, action: "confirm", before: { status: "OPEN" }, after: { status: "STOCK_OUT", reversedItems: result.reversedItems } });
  return c.json({ success: true, data: { id, status: "STOCK_OUT", reversedItems: result.reversedItems } });
});

// POST /api/purchase-returns/:id/issue-dn — slice 3: issue the supplier Debit
// Note. Reduces our AP + posts a balanced GL journal (reversing the PI's own
// accounts), against the live invoice that billed the goods. Only from STOCK_OUT; idempotent (flips to DN_ISSUED). AP + GL →
// owner verifies on staging before prod.
app.post("/:id/issue-dn", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "update");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const id = c.req.param("id");
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  const result = await issuePurchaseReturnDebitNote(c.var.DB, id, getOrgId(c), userId);
  if (!result.ok) {
    const code = result.error === "not found" ? 404 : 409;
    return c.json({ success: false, error: result.error || "issue failed" }, code);
  }
  await emitAudit(c, { resource: "purchase-returns", resourceId: id, action: "issue-dn", before: { status: "STOCK_OUT" }, after: { status: "DN_ISSUED", noteNumber: result.noteNumber, amountSen: result.amountSen, piNo: result.piNo, ...(result.movedFromPiId ? { movedFromInvoice: result.movedFromPiId } : {}) } });
  return c.json({ success: true, data: { id, status: "DN_ISSUED", noteNumber: result.noteNumber, amountSen: result.amountSen, piNo: result.piNo } });
});

// DELETE /api/purchase-returns/:id — only while still OPEN (no ledger to unwind
// in slice 1, but the guard is here so slices 2/3 keep the same contract).
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-returns", "delete");
  if (denied) return denied;
  await ensurePurchaseReturnTables(c.var.DB);
  const id = c.req.param("id");
  const row = await c.var.DB.prepare(
    'SELECT status, return_no AS "returnNo" FROM purchase_returns WHERE id = ? AND (org_id = ? OR org_id IS NULL)',
  )
    .bind(id, getOrgId(c))
    .first<{ status?: string; returnNo?: string }>();
  if (!row) return c.json({ success: false, error: "not found" }, 404);
  if ((row.status ?? "OPEN") !== "OPEN") {
    return c.json({ success: false, error: "only OPEN returns can be deleted" }, 409);
  }
  // One batch: the PO counter comes back together with the rows going away.
  const restore = await purchaseReturnRestoreStatements(c.var.DB, id);
  await c.var.DB.batch([
    ...restore.statements,
    c.var.DB.prepare("DELETE FROM purchase_return_items WHERE purchase_return_id = ?").bind(id),
    c.var.DB.prepare("DELETE FROM purchase_returns WHERE id = ?").bind(id),
  ]);
  for (const poId of restore.poIds) await recomputePoStatusFromReceipts(c.var.DB, poId);
  await emitAudit(c, { resource: "purchase-returns", resourceId: id, action: "delete", before: { returnNo: row.returnNo, status: "OPEN" } });
  return c.json({ success: true });
});

export default app;
