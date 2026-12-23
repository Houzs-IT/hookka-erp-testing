// Where a link to a production order should land: the order that owns it
// (there is no PO detail page). Pure, so tests/production-po-redirect.test.mjs can import it.
export type PoLinks = { salesOrderId?: string | null; consignmentOrderId?: string | null };

export function poOwnerPath(po: PoLinks | null | undefined): string {
  if (po?.salesOrderId) return `/sales/${encodeURIComponent(po.salesOrderId)}`;
  if (po?.consignmentOrderId) return `/consignment/${encodeURIComponent(po.consignmentOrderId)}`;
  return "/production";
}
