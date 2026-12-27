// ---------------------------------------------------------------------------
// invoiceable-do.ts — which delivery orders can be invoiced (BUG-2026-11-27-591).
//
// ONE rule, shared by the server (POST /api/invoices refuses anything else)
// and the invoice page's "New Invoice" dialog (which lists only these).
//
// The rule is DELIVERED, not LOADED, on purpose:
//  * src/api/routes/invoices.ts header: "Invoice creation still requires a
//    DELIVERED deliveryOrderId".
//  * Revenue and COGS are booked on delivery: the DELIVERED cascade
//    (buildDoDeliveredSoAndInvoice in delivery-orders/_helpers.ts) runs FIFO
//    COGS and auto-creates the invoice. A LOADED DO is still on the lorry; it
//    counts as UNDELIVERED exposure in the credit check (customer-credit.ts).
//  * The DO list's "Transfer to Invoice" is disabled unless DELIVERED.
// The dialog used to list LOADED too, so picking one always answered 400.
//
// A DO delivered WITH ISSUES is held until its paperwork is resolved (the
// server refuses it too), so it is not offered either. Nor is a DO whose goods
// all came back: there is nothing to bill (owner 2026-12-27).
// ---------------------------------------------------------------------------

import { cameBackRefusal } from "./delivery-return-qty";

export const INVOICEABLE_DO_STATUS = "DELIVERED";

export type InvoiceableDoCandidate = {
  status?: string | null;
  deliveryIncomplete?: boolean | number | null;
  /** Everything on it came back. Set by the server, only when true. */
  nothingToInvoice?: boolean | null;
};

/** True when POST /api/invoices would accept this DO. */
export function isInvoiceableDo(d: InvoiceableDoCandidate): boolean {
  return d.status === INVOICEABLE_DO_STATUS && !Number(d.deliveryIncomplete ?? 0) && !d.nothingToInvoice;
}

/**
 * Where "Convert to Invoice" on a DO's page goes: the invoice page's New
 * Invoice dialog, opened with this DO picked (BUG-2026-11-27-595). The DO page
 * must never create the invoice by flipping the DO status to INVOICED.
 */
export function invoiceFromDoPath(doId: string): string {
  return `/invoices?createFromDo=${encodeURIComponent(doId)}`;
}

/** One row of GET /api/delivery-orders?fields=pick&salesOrderId=<id>. */
export type SoDeliveryOrder = InvoiceableDoCandidate & {
  id: string;
  doNo: string;
  customerName: string;
  status: string;
  lineCount: number;
  salesOrderNos: string[];
};

/** What is missing before an order can be invoiced, when no DO of it can be. */
export function missingInvoiceStep(
  orderNo: string,
  dos: Pick<SoDeliveryOrder, "doNo" | "status" | "deliveryIncomplete" | "nothingToInvoice">[],
): string {
  const say = (list: { doNo: string }[], one: string, many: string) =>
    `${list.map((d) => d.doNo).join(", ")} ${list.length > 1 ? many : one}`;
  if (dos.length === 0) return `${orderNo} has no delivery order yet: create one first.`;
  const live = dos.filter((d) => d.status !== "CANCELLED");
  if (live.length === 0) {
    return `${say(dos, "was cancelled", "were cancelled")}: create a new delivery order for ${orderNo} first.`;
  }
  const held = live.filter((d) => d.status === INVOICEABLE_DO_STATUS && !d.nothingToInvoice);
  if (held.length > 0) {
    return `${say(held, "was delivered with issues", "were delivered with issues")}: mark the documents complete on the delivery order first.`;
  }
  const open = live.filter((d) => d.status !== "INVOICED" && !d.nothingToInvoice);
  if (open.length > 0) {
    return `${say(open, "is not delivered yet", "are not delivered yet")}: mark as delivered first.`;
  }
  const back = live.filter((d) => d.nothingToInvoice);
  if (back.length > 0) return cameBackRefusal(back.map((d) => d.doNo).join(", "));
  // Not "nothing left": the rest of the order may not be on a delivery order yet.
  return `${say(live, "is already invoiced", "are already invoiced")}: ${orderNo} has no other delivery order to invoice.`;
}
