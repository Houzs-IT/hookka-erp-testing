type Card = { poNo: string; isStock: boolean; salesOrderId: string; consignmentOrderId: string };

/** The orders behind a production order's pieces: "SO-2611-011-02" -> "SO-2611-011".
 *  The page is opened by id: the sales order actions do not take a number. */
export function orderSources(lines: { cards: Card[] }[]): { no: string; label: string; href: string | null }[] {
  const out = new Map<string, { no: string; label: string; href: string | null }>();
  for (const c of lines.flatMap((l) => l.cards)) {
    if (c.isStock) continue;
    const no = c.poNo.replace(/^([A-Z]+-\d+-\d+)-\d+$/, "$1");
    const href = c.salesOrderId ? `/sales/${c.salesOrderId}` : c.consignmentOrderId ? `/consignment/${c.consignmentOrderId}` : null;
    out.set(no, { no, label: !c.salesOrderId && c.consignmentOrderId ? "Consignment Order" : "Sales Order", href });
  }
  return [...out.values()].sort((a, b) => a.no.localeCompare(b.no));
}
