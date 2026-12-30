// A draft invoice holds quantity on its order and receipt lines until it is deleted, so a refusal it causes names it.

/** A sentence to add to the refusal, or "" when no draft is in the way. */
export async function draftHold(
  db: D1Database,
  on: { grnItemIds: string[] } | { poId: string; code: string },
  excludePiId: string | null,
): Promise<string> {
  const [where, args] =
    "grnItemIds" in on
      ? [`pii.grn_item_id IN (${on.grnItemIds.map(() => "?").join(", ")})`, on.grnItemIds]
      : ["COALESCE(pii.po_id, pi.purchaseOrderId) = ? AND (? = '' OR pii.material_code = ?)", [on.poId, on.code, on.code]];
  if (args.length === 0) return "";
  const res = await db
    .prepare(
      `SELECT DISTINCT pi.piNo AS "no" FROM purchase_invoices pi JOIN purchase_invoice_items pii ON pii.pi_id = pi.id
        WHERE pi.status = 'DRAFT' AND pi.id <> ? AND ${where} ORDER BY 1`,
    )
    .bind(excludePiId ?? "", ...args)
    .all<{ no: string }>();
  const nos = (res.results ?? []).map((r) => r.no);
  if (nos.length === 0) return "";
  return nos.length === 1
    ? ` Draft invoice ${nos[0]} holds some of this quantity: delete it if it is a leftover.`
    : ` Draft invoices ${nos.join(", ")} hold some of this quantity: delete any that are leftovers.`;
}
