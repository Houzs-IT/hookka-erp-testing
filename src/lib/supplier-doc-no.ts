// ---------------------------------------------------------------------------
// supplier-doc-no.ts — a supplier's own document number (invoice no, delivery
// order no) as the duplicate checks compare it. Used by the server (purchase
// invoice, goods receipt) and by the receipt screens.
// ---------------------------------------------------------------------------

/** Capitals and spaces do not count: "INV 001" = "inv001". */
export const normSupplierDocNo = (v: string | null | undefined) =>
  (v ?? "").toUpperCase().replace(/\s+/g, "");

/** A goods receipt's delivery order number: leading and trailing marks do not count either ("#DO-7." = "do-7"). */
export const supplierDoKey = (v: string | null | undefined) =>
  normSupplierDocNo(v).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/**
 * POST /api/grn and PUT /api/grn/:id answer 409 with `duplicateSupplierDo` when
 * the number is already on a receipt of that supplier. Returns the sentence to
 * ask the person with, or null for any other reply. Sending the same request
 * with `receiveAnyway: true` saves it.
 */
export function supplierDoWarningOf(body: unknown): string | null {
  const b = body as { duplicateSupplierDo?: unknown; warning?: unknown } | null;
  return b?.duplicateSupplierDo === true && typeof b.warning === "string" ? b.warning : null;
}

export const SUPPLIER_DO_DIALOG_TITLE = "Supplier DO No. already received";
