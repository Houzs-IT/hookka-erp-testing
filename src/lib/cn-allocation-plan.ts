// One credit note, several invoices (owner 2026-12-07 「一张cn 可能knock off多张」).
//
// A note's total is split across invoices of ONE customer. Each part is
// checked like a single-invoice note: the invoice must be issued (not a
// draft, not cancelled) and the part may not exceed what is still
// uncollected on it. The parts must add up to the note's total exactly.

export interface CnAllocInput {
  invoiceId: string;
  amountSen: number;
}

export interface CnAllocInvoice {
  id: string;
  invoiceNo: string;
  customerId: string;
  status: string;
  totalSen: number;
  paidAmount: number;
}

export interface CnPart {
  invoiceId: string;
  invoiceNo: string;
  amountSen: number;
}

/** Parse the request's `allocations` (null when it sent none). */
export function parseCnAllocations(raw: unknown): CnAllocInput[] | { error: string } | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return { error: "allocations must be a list of { invoiceId, amountSen }." };
  const out: CnAllocInput[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    const invoiceId = String(r?.invoiceId ?? "").trim();
    const amountSen = Number(r?.amountSen);
    if (!invoiceId) return { error: "Choose which invoice each amount is for." };
    if (!Number.isInteger(amountSen) || amountSen <= 0) {
      return { error: `Allocation amount must be a positive whole number of sen (got ${r?.amountSen}).` };
    }
    out.push({ invoiceId, amountSen });
  }
  return out;
}

/** Check the split against the invoices and the note total. */
export function planCnAllocations(
  allocs: readonly CnAllocInput[],
  invoices: readonly CnAllocInvoice[],
  totalSen: number,
  opts: { checkIssued: boolean },
): { parts: CnPart[] } | { error: string } {
  if (!allocs.length) return { error: "Pick at least one invoice." };
  const seen = new Set<string>();
  const byId = new Map(invoices.map((i) => [i.id, i]));
  const parts: CnPart[] = [];
  let customerId: string | null = null;
  let sum = 0;
  for (const a of allocs) {
    if (seen.has(a.invoiceId)) return { error: "The same invoice is picked twice." };
    seen.add(a.invoiceId);
    const inv = byId.get(a.invoiceId);
    if (!inv) return { error: "Invoice not found" };
    if (customerId === null) customerId = inv.customerId;
    else if (inv.customerId !== customerId) return { error: "All invoices on one credit note must belong to the same customer." };
    if (opts.checkIssued) {
      if (inv.status === "DRAFT") return { error: `Invoice ${inv.invoiceNo} is still a draft — post the invoice first.` };
      if (inv.status === "CANCELLED") return { error: `Invoice ${inv.invoiceNo} is cancelled.` };
    }
    const uncollected = Math.max(0, (Number(inv.totalSen) || 0) - (Number(inv.paidAmount) || 0));
    if (a.amountSen > uncollected) {
      return {
        error: `Credit note amount (${a.amountSen} sen) exceeds the invoice's uncollected balance (${uncollected} sen) on ${inv.invoiceNo}. Reduce the CN amount or issue a refund instead.`,
      };
    }
    sum += a.amountSen;
    parts.push({ invoiceId: inv.id, invoiceNo: inv.invoiceNo, amountSen: a.amountSen });
  }
  if (sum !== totalSen) {
    return {
      error: `The invoice amounts add up to RM ${(sum / 100).toFixed(2)}, but the credit note total is RM ${(totalSen / 100).toFixed(2)}. They must match.`,
    };
  }
  return { parts };
}

/** The invoice numbers a note shows (header column), in pick order. */
export function cnInvoiceLabel(parts: readonly { invoiceNo: string }[]): string {
  return parts.map((p) => p.invoiceNo).join(", ");
}

// Knock-off first, details optional (owner 2026-12-07 「照PI payment那样」):
// a note saved without its own lines gets one line per invoice it credits.
export const CN_REASON_LABEL: Record<string, string> = {
  RETURN: "Return",
  PRICE_ADJUSTMENT: "Price Adjustment",
  DAMAGE: "Damage",
  OVERCHARGE: "Overcharge",
  OTHER: "Other",
};

export interface CnLine {
  description: string;
  quantity: number;
  unitPriceSen: number;
}

/** One line per credited invoice: "Return — INV-2612-016", qty 1, its amount. */
export function autoCnLines(reason: string, parts: readonly { invoiceNo: string; amountSen: number }[]): CnLine[] {
  const label = CN_REASON_LABEL[reason] ?? "Credit";
  return parts.map((p) => ({ description: `${label} — ${p.invoiceNo}`, quantity: 1, unitPriceSen: p.amountSen }));
}

/** Are these a note's auto lines (so Edit shows the details as blank)? */
export function isAutoCnLines(
  reason: string,
  parts: readonly { invoiceNo: string; amountSen: number }[],
  items: readonly { description?: string; quantity?: number; unitPriceSen?: number }[],
): boolean {
  const auto = autoCnLines(reason, parts);
  return (
    items.length > 0 &&
    items.length === auto.length &&
    items.every((it, i) => it.description === auto[i].description && Number(it.quantity) === 1 && Number(it.unitPriceSen) === auto[i].unitPriceSen)
  );
}
