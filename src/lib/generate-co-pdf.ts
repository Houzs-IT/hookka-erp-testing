// Consignment Order PDF — rendered by the SHARED unified generator (pdf-lib),
// identical layout to the Sales Order / Invoice / DO: itemised Price column
// (Base + Divan + Leg + T.Height + Special = unit) and the DO ref standard
// (Our CO / PO / CO / REF). Previously wrapped the jsPDF generate-order-pdf.ts.
import type { Customer } from "@/lib/mock-data";
import type { ConsignmentOrder } from "@/types";
import {
  downloadUnifiedConsignmentOrderPdf,
  downloadCombinedUnifiedConsignmentOrderPdf,
} from "./unified-doc-download";

type LooseOrder = Parameters<typeof downloadUnifiedConsignmentOrderPdf>[0];
const addrOf = (c?: Customer | null): string | undefined =>
  (c as { companyAddress?: string } | null | undefined)?.companyAddress;
const withTerms = (order: ConsignmentOrder, c?: Customer | null): LooseOrder =>
  ({ ...order, customerTerms: (c as { creditTerms?: string } | null | undefined)?.creditTerms }) as unknown as LooseOrder;

export async function generateCOPdf(
  order: ConsignmentOrder,
  customer?: Customer | null,
  // "view" opens the in-app preview instead of saving (review D1).
  mode: "download" | "view" = "download",
): Promise<void> {
  await downloadUnifiedConsignmentOrderPdf(withTerms(order, customer), addrOf(customer), mode);
}

export async function generateCombinedCOPdf(
  items: { order: ConsignmentOrder; customer?: Customer | null }[],
  filename = "ConsignmentOrders.pdf",
): Promise<void> {
  if (items.length === 0) return;
  await downloadCombinedUnifiedConsignmentOrderPdf(
    items.map((i) => ({ order: withTerms(i.order, i.customer), billAddress: addrOf(i.customer) })),
    filename,
  );
}
