import { HEADER_ORDER_STANDS_SQL } from "./do-header-order";
import { CN_PER_INVOICE_SQL, ensureCnAllocations } from "./cn-allocations";
import { ensureDeadStockTable } from "./dead-stock-marks";
import { deliveryNos, loadDeliveryHolds } from "./order-stock";
// ---------------------------------------------------------------------------
// Cascade lock helpers — prevent upstream document edits when a downstream
// document already exists.
//
// User's model (per audit 2026-04-28):
//
//   Invoice exists                → lock DO
//   DO exists (any status)         → lock PO
//   ANY PO has status='COMPLETED'  → lock SO
//
// Editing an upstream entity therefore requires REVERSE-unlocking — first
// delete/cancel the downstream document(s), then the upstream becomes
// editable again.
//
// The same cascade applies on the consignment side (parallel pipeline):
//   Invoice exists                 → lock CN (Consignment Note)
//   CN exists                      → lock PO  [shared production_orders table;
//                                              CN references PO via SO/CO id]
//   ANY PO has status='COMPLETED'  → lock CO
//
// Why query-based and not a `locked_at` column:
//   * No schema migration needed — purely derived from existing FKs/status.
//   * Self-healing: delete the downstream doc, the lock goes away.
//   * No "lock got stamped at the wrong time" foot-guns.
//
// Each helper returns a string error message if the entity is locked, or
// null if it is editable. Routes use the message in their 403 response so
// the frontend can render a clear "delete the invoice first" hint.
// ---------------------------------------------------------------------------

/**
 * Check whether a Sales Order is locked because any of its production
 * orders have reached COMPLETED status.
 *
 * Returns null if the SO is still editable, or an error string if locked.
 */
export async function checkSalesOrderLocked(
  db: D1Database,
  salesOrderId: string,
): Promise<string | null> {
  await ensureDeadStockTable(db);
  // A finished dead stock piece was not made for this order. An edit sends it
  // back and matches again, so it does not lock anything until it is on a
  // delivery order.
  const done = await db
    .prepare(
      `SELECT po.id, po.poNo, CASE WHEN ds.po_id IS NULL THEN 0 ELSE 1 END AS "fromDead"
         FROM production_orders po
         LEFT JOIN dead_stock_orders ds ON ds.po_id = po.id
        WHERE po.salesOrderId = ? AND po.status = 'COMPLETED'`,
    )
    .bind(salesOrderId)
    .all<{ id: string; poNo: string; fromDead: number }>();
  const rows = done.results ?? [];
  const holds = await loadDeliveryHolds(db, rows.filter((r) => Number(r.fromDead) === 1).map((r) => r.id));
  if (holds.size > 0) {
    return `Cannot edit Sales Order: its dead stock piece is already on delivery order ${deliveryNos(holds)}. Cancel that delivery order first to unlock the SO.`;
  }
  const row = rows.find((r) => Number(r.fromDead) !== 1);
  if (row) {
    return `Cannot edit Sales Order — Production Order ${row.poNo} is already COMPLETED. Cancel the production order first to unlock the SO.`;
  }
  return null;
}

/**
 * Consignment Order lock — TWO triggers:
 *   1. Any of its production orders has reached COMPLETED.
 *   2. A Consignment Note has been created against THIS CO
 *      (parallel to "DO created → SO locks" on the SO side; CN is the
 *      shipment doc for CO).
 *
 * The CN check keys on consignment_notes.consignmentOrderId (mig 0066).
 * It used to key on customerId, from before that column existed, so one CN
 * for Houzs Century locked every later Houzs Century CO (HK-0123:
 * CO-2610-022 refused because of CGN-2610-001, which belongs to
 * CO-2610-002).
 */
export async function checkConsignmentOrderLocked(
  db: D1Database,
  consignmentOrderId: string,
): Promise<string | null> {
  // 1. PO COMPLETED check
  const poRow = await db
    .prepare(
      `SELECT poNo FROM production_orders
         WHERE consignmentOrderId = ? AND status = 'COMPLETED' LIMIT 1`,
    )
    .bind(consignmentOrderId)
    .first<{ poNo: string }>();
  if (poRow) {
    return `Cannot edit Consignment Order — Production Order ${poRow.poNo} is already COMPLETED. Cancel the production order first to unlock the CO.`;
  }

  // 2. CN exists check.
  const cnRow = await db
    .prepare(
      `SELECT noteNumber FROM consignment_notes WHERE consignmentOrderId = ? LIMIT 1`,
    )
    .bind(consignmentOrderId)
    .first<{ noteNumber: string }>();
  if (cnRow) {
    return `Cannot edit Consignment Order — Consignment Note ${cnRow.noteNumber} already exists. Delete the CN first to unlock the CO.`;
  }
  return null;
}

/**
 * Check whether a Production Order is locked because at least one delivery
 * order references its parent SO (or CO). Once goods are scheduled to ship,
 * the PO's identity (quantity, product code, due date) must not change.
 *
 * The current schema links DO → SO (delivery_orders.salesOrderId). If your
 * shipment side later supports DO → multiple POs, swap this check to a
 * delivery_order_items lookup.
 */
export async function checkProductionOrderLocked(
  db: D1Database,
  productionOrderId: string,
): Promise<string | null> {
  // Resolve the source order (SO or CO) that owns this PO.
  const po = await db
    .prepare(
      `SELECT salesOrderId, consignmentOrderId FROM production_orders
         WHERE id = ?`,
    )
    .bind(productionOrderId)
    .first<{ salesOrderId: string | null; consignmentOrderId: string | null }>();
  if (!po) return null;

  // Check delivery_orders for the SO side.
  if (po.salesOrderId) {
    const doRow = await db
      .prepare(
        // A cancelled DO holds nothing, nor one that carries only other orders' goods.
        `SELECT d.doNo FROM delivery_orders d
          WHERE d.salesOrderId = ? AND d.status <> 'CANCELLED' AND ${HEADER_ORDER_STANDS_SQL} LIMIT 1`,
      )
      .bind(po.salesOrderId)
      .first<{ doNo: string }>();
    if (doRow) {
      return `Cannot edit Production Order — Delivery Order ${doRow.doNo} already exists for the parent Sales Order. Delete or cancel the DO first to unlock the PO.`;
    }
  }
  // Check consignment_notes for the CO side.
  if (po.consignmentOrderId) {
    const cnRow = await db
      .prepare(
        `SELECT noteNumber FROM consignment_notes WHERE consignmentOrderId = ? LIMIT 1`,
      )
      .bind(po.consignmentOrderId)
      .first<{ noteNumber: string }>();
    if (cnRow) {
      return `Cannot edit Production Order — Consignment Note ${cnRow.noteNumber} already exists for the parent Consignment Order. Delete the CN first to unlock the PO.`;
    }
  }
  return null;
}

/**
 * Check whether a Delivery Order is locked because a LIVE Invoice references
 * it. Once the invoice is issued the DO line items / quantities must not
 * change — they're already on the customer's bill.
 *
 * `status <> 'CANCELLED'` (2026-08-07). The lock used to count CANCELLED
 * invoices too, which directly contradicted the void path: voiding an invoice
 * reverses the GL + A/R and explicitly hands the DO back for re-invoicing
 * (buildInvoiceDeathReleaseStatements), yet the dead invoice kept the DO
 * read-only forever — so the delivery could be re-billed but never corrected
 * first. The message even told the operator to "void the invoice", which did
 * nothing. A cancelled invoice is not on anybody's bill; only a live one locks.
 */
export async function checkDeliveryOrderLocked(
  db: D1Database,
  deliveryOrderId: string,
): Promise<string | null> {
  const inv = await db
    .prepare(
      `SELECT invoiceNo FROM invoices
        WHERE deliveryOrderId = ? AND status <> 'CANCELLED' LIMIT 1`,
    )
    .bind(deliveryOrderId)
    .first<{ invoiceNo: string }>();
  if (inv) {
    return `Cannot edit Delivery Order — Invoice ${inv.invoiceNo} has been issued against it. Delete or void the invoice first to unlock the DO.`;
  }
  return null;
}

/**
 * Check whether an Invoice is locked because a payment has been recorded
 * against it. Paid invoices have GL entries — edits would orphan the
 * accounting trail. Reversals must go through credit notes, not edits.
 */
export async function checkInvoiceLocked(
  db: D1Database,
  invoiceId: string,
): Promise<string | null> {
  // Column is `paid_amount` in the schema (see migration 0001 + the
  // invoices.id query at routes/invoices.ts:285). Pre-2026-04-29 this
  // helper aliased it as `paidAmountSen`, which D1Compat translated
  // to `paid_amount_sen` — a non-existent column, so the SELECT
  // threw and bubbled out of GET /api/invoices/:id as HTTP 500.
  // The bug was masked because the helper is only called from the
  // detail GET handler (DO-origin invoices were rarely opened
  // directly; CN-converted invoices surfaced it once the convert-to-
  // invoice flow shipped 2026-04-29).
  const inv = await db
    .prepare(
      `SELECT invoiceNo, status, paidAmount FROM invoices WHERE id = ?`,
    )
    .bind(invoiceId)
    .first<{ invoiceNo: string; status: string; paidAmount: number }>();
  if (!inv) return null;
  if (inv.status === "PAID" || (inv.paidAmount ?? 0) > 0) {
    return `Cannot edit Invoice ${inv.invoiceNo} — a payment has been recorded. Issue a credit note instead.`;
  }
  const notes = await issuedNotesOnInvoice(db, invoiceId);
  if (notes.length) return issuedNotesLockMessage("edit", inv.invoiceNo, notes);
  return null;
}

/**
 * The credit notes (APPROVED / POSTED) and debit notes (POSTED) issued
 * against an invoice, by number (owner 2026-10-17: notes can be posted). An
 * issued note has already moved the invoice's total, so editing, re-pricing
 * or cancelling the invoice under it would post the invoice again at the
 * moved total and the note would count twice. Back to Draft the note first.
 */
export async function issuedNotesOnInvoice(
  db: D1Database,
  invoiceId: string,
): Promise<string[]> {
  type R = { noteNumber?: string | null; note_number?: string | null };
  // A note may credit several invoices (credit_note_allocations, 2026-12-07).
  await ensureCnAllocations(db);
  const [cn, dn] = await Promise.all([
    db
      .prepare(`SELECT noteNumber FROM ${CN_PER_INVOICE_SQL} credit_notes WHERE invoiceId = ? AND status IN ('APPROVED','POSTED')`)
      .bind(invoiceId)
      .all<R>(),
    db
      .prepare("SELECT noteNumber FROM debit_notes WHERE invoiceId = ? AND status = 'POSTED'")
      .bind(invoiceId)
      .all<R>(),
  ]);
  return [...(cn.results ?? []), ...(dn.results ?? [])]
    .map((r) => String(r.noteNumber ?? r.note_number ?? ""))
    .filter(Boolean);
}

export function issuedNotesLockMessage(
  verb: "edit" | "cancel",
  invoiceNo: string,
  notes: string[],
): string {
  const one = notes.length === 1;
  return `Cannot ${verb} Invoice ${invoiceNo} — ${notes.join(", ")} ${one ? "has" : "have"} been issued against it. Put ${one ? "the note" : "the notes"} back to draft first.`;
}

/**
 * Customer delete guard — blocks the delete if the customer is referenced
 * by any non-cancelled order/note/invoice. Counts across SO, CO, DO, CN,
 * and Invoice in a single round trip. Returns null if the customer is
 * safe to delete.
 */
export async function checkCustomerDeleteLocked(
  db: D1Database,
  customerId: string,
): Promise<string | null> {
  const refs = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM sales_orders WHERE customerId = ? AND status NOT IN ('CANCELLED','CLOSED')) AS so,
         (SELECT COUNT(*) FROM consignment_orders WHERE customerId = ? AND status NOT IN ('CANCELLED','CLOSED')) AS co,
         (SELECT COUNT(*) FROM delivery_orders WHERE customerId = ? AND status NOT IN ('CANCELLED')) AS do_,
         (SELECT COUNT(*) FROM invoices WHERE customerId = ? AND status NOT IN ('CANCELLED')) AS inv,
         (SELECT COUNT(*) FROM consignment_notes WHERE customerId = ?) AS cn`,
    )
    .bind(customerId, customerId, customerId, customerId, customerId)
    .first<{ so: number; co: number; do_: number; inv: number; cn: number }>();
  const counts = refs ?? { so: 0, co: 0, do_: 0, inv: 0, cn: 0 };
  const parts: string[] = [];
  if (counts.so) parts.push(`${counts.so} sales order(s)`);
  if (counts.co) parts.push(`${counts.co} consignment order(s)`);
  if (counts.do_) parts.push(`${counts.do_} delivery order(s)`);
  if (counts.cn) parts.push(`${counts.cn} consignment note(s)`);
  if (counts.inv) parts.push(`${counts.inv} invoice(s)`);
  if (parts.length === 0) return null;
  return `Cannot delete customer — still referenced by ${parts.join(", ")}. Cancel or close those documents first.`;
}

/**
 * Product delete guard — blocks the soft-delete (status=INACTIVE flip) if
 * the product is currently referenced by any non-cancelled SO/CO line, any
 * active production order, or any active BOM template. Soft-delete is
 * already non-destructive (the row stays), but operators want to know
 * BEFORE the flip whether the product is in use.
 */
export async function checkProductDeleteLocked(
  db: D1Database,
  productId: string,
  productCode: string,
): Promise<string | null> {
  const refs = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM sales_order_items soi
            JOIN sales_orders so ON so.id = soi.salesOrderId
            WHERE soi.productId = ? AND so.status NOT IN ('CANCELLED','CLOSED')) AS so,
         (SELECT COUNT(*) FROM consignment_order_items coi
            JOIN consignment_orders co ON co.id = coi.consignmentOrderId
            WHERE coi.productId = ? AND co.status NOT IN ('CANCELLED','CLOSED')) AS co,
         (SELECT COUNT(*) FROM production_orders WHERE productId = ?
            AND status NOT IN ('CANCELLED','COMPLETED')) AS po,
         (SELECT COUNT(*) FROM bom_templates WHERE productCode = ?
            AND versionStatus = 'ACTIVE') AS bom`,
    )
    .bind(productId, productId, productId, productCode)
    .first<{ so: number; co: number; po: number; bom: number }>();
  const counts = refs ?? { so: 0, co: 0, po: 0, bom: 0 };
  const parts: string[] = [];
  if (counts.so) parts.push(`${counts.so} active SO line(s)`);
  if (counts.co) parts.push(`${counts.co} active CO line(s)`);
  if (counts.po) parts.push(`${counts.po} active production order(s)`);
  if (counts.bom) parts.push(`${counts.bom} active BOM template(s)`);
  if (parts.length === 0) return null;
  return `Cannot delete product ${productCode} — still referenced by ${parts.join(", ")}. Resolve those references first.`;
}

/**
 * Raw Material delete guard — blocks the delete if the material is
 * referenced by any active BOM component or any pending purchase order.
 * Fabrics also check sales_order_items.fabricCode (the existing fabric
 * guard, kept inline in raw-materials.ts; this helper covers the
 * non-fabric case + structural BOM/PO refs).
 */
export async function checkRawMaterialDeleteLocked(
  db: D1Database,
  itemCode: string,
): Promise<string | null> {
  // 2026-05-09: original query referenced 3 non-existent columns and 500'd
  // every DELETE since commit 0408e01:
  //   - bom_components.bomTemplateId / .materialCode — neither exists
  //     (schema: id, productId, materialCategory, materialName, qtyPerUnit,
  //     unit, wastePct)
  //   - purchase_order_items.materialCode — doesn't exist (schema has
  //     materialName + supplierSKU; no clean itemCode link)
  //   - rm_batches.itemCode — doesn't exist (schema has rmId FK to
  //     raw_materials.id)
  // BOM + PO checks dropped (no working column to match itemCode). Stock
  // guard rewritten to JOIN rm_batches via rmId so it actually runs.
  // Fabrics: sales_order_items.fabricCode guard is kept inline in
  // raw-materials.ts. Surface a proper BOM-reference guard separately if
  // needed (would require JSON search over bom_templates.wipComponents).
  const refs = await db
    .prepare(
      `SELECT COUNT(*) AS batches
         FROM rm_batches rb
         JOIN raw_materials rm ON rm.id = rb.rmId
        WHERE rm.itemCode = ? AND rb.remainingQty > 0`,
    )
    .bind(itemCode)
    .first<{ batches: number }>();
  const counts = refs ?? { batches: 0 };
  const parts: string[] = [];
  if (counts.batches)
    parts.push(`${counts.batches} batch(es) on hand (delete those first)`);
  if (parts.length === 0) return null;
  return `Cannot delete raw material ${itemCode} — still referenced by ${parts.join(", ")}. Remove those references first.`;
}

/**
 * Raw Material UOM-change guard (DEV-20). Every quantity on a material —
 * balanceQty, rm_batches, open PO lines, BOM qtyPerUnit — is a bare number
 * read in its baseUOM, and nothing converts on a change: MTR → ROLL would turn
 * 50 metres into "50 rolls". So the unit may only change while none of those
 * quantities exist. PO lines match on material_code, falling back to the
 * "CODE - name" prefix of materialName for older lines (same key as mrp.ts).
 */
export async function checkRawMaterialUomLocked(
  db: D1Database,
  rm: { id: string; itemCode: string; balanceQty: number | null; orgId: string },
): Promise<string | null> {
  const parts: string[] = [];
  const bal = Number(rm.balanceQty) || 0;
  if (bal !== 0) parts.push(`stock balance ${bal}`);
  const refs = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM rm_batches WHERE rmId = ? AND remainingQty > 0) AS batches,
         (SELECT COUNT(*) FROM purchase_order_items poi
            JOIN purchase_orders po ON po.id = poi.purchaseOrderId
           WHERE po.orgId = ? AND po.status NOT IN ('RECEIVED', 'CLOSED', 'CANCELLED')
             AND COALESCE(NULLIF(TRIM(poi.material_code), ''),
                          TRIM(SPLIT_PART(poi.materialName, ' - ', 1))) = ?) AS pos`,
    )
    .bind(rm.id, rm.orgId, rm.itemCode)
    // Lowercase single-word aliases: Postgres folds unquoted aliases, and
    // COUNT(*) can arrive as a string (bigint).
    .first<{ batches: number | string; pos: number | string }>();
  const batches = Number(refs?.batches) || 0;
  const poLines = Number(refs?.pos) || 0;
  if (batches) parts.push(`${batches} batch(es) on hand`);
  if (poLines) parts.push(`${poLines} open purchase order line(s)`);
  if (parts.length === 0) return null;
  return `Cannot change the UOM of ${rm.itemCode}: it has ${parts.join(", ")}, all counted in the current unit. Clear those first.`;
}

/**
 * How a raw material's unit change is gated. A plain change runs the stock lock
 * above (quantities are counted in the current unit). A relabel says the
 * quantities are already in the new unit — the unit label was wrong, as with
 * PC151-01 / 02 / 17 after a merge kept ROLL on metre stock (owner 2026-11-11
 * 「用mtr」) — so it skips the lock, but only a Super Admin may do it.
 */
export function uomChangeGate(p: { uomChanged: boolean; relabel: boolean; role: string | undefined }): "none" | "lock-check" | "relabel" | "forbidden" {
  if (!p.uomChanged) return "none";
  if (!p.relabel) return "lock-check";
  return (p.role ?? "").toUpperCase() === "SUPER_ADMIN" ? "relabel" : "forbidden";
}

/**
 * Standardised JSON response for a 403 lock denial. Each route returns this
 * with the message from one of the helpers above. Keeping the shape identical
 * to other error responses so the frontend can render the same toast / banner.
 */
export function lockedResponse(message: string): {
  success: false;
  error: string;
  locked: true;
} {
  return { success: false, error: message, locked: true };
}
