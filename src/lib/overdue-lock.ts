// Overdue lock — owner rule 2026-12-04:
//   「如果是两个月账期 过了两个月 就是10月的货 2个月就是12月要给钱，如果1月7号都没给就lock」
// An invoice issued in month M on a customer with an N-month credit term
// (creditTerms, parsed by parseTermMonths: NET60 = 2, NET30 = 1, CASH = 0) is
// due by the end of month M+N, BY INVOICE MONTH (the day is irrelevant). Grace
// runs to the 7th of month M+N+1; from the 8th, any balance still owed on it
// locks the customer: no new DO until it is paid in full. No manual release.
// A part payment does not unlock. This is separate from the credit LIMIT —
// either one over blocks the DO.
import { parseTermMonths, addMonthsYm } from "./cashflow-forecast";

export const OVERDUE_GRACE_DAY = 7;

/** Last day the invoice may still be unpaid (YYYY-MM-07 of month M+N+1). */
export function overdueGraceEnd(invoiceDate: string | null | undefined, creditTerms: string | null | undefined): string | null {
  const ym = String(invoiceDate ?? "").slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return null;
  const n = parseTermMonths(creditTerms ?? "NET30").months;
  return `${addMonthsYm(ym, n + 1)}-${String(OVERDUE_GRACE_DAY).padStart(2, "0")}`;
}

export type OverdueInvoice = { invoiceNo: string; invoiceDate: string; dueDate: string; balanceSen: number; graceEnd: string };

/** The due date of an invoice: last day of month M+N. Null when it has no date. */
export function termDueDate(invoiceDate: string | null | undefined, creditTerms: string | null | undefined): string | null {
  const graceEnd = overdueGraceEnd(invoiceDate, creditTerms);
  return graceEnd && dueFromGrace(graceEnd);
}

/** A credit term in print: "NET60" is "NET 60"; none is "NET 30". */
export function termsLabel(creditTerms: string | null | undefined): string {
  return String(creditTerms ?? "").trim().toUpperCase().replace(/^NET\s*(\d+)$/, "NET $1") || "NET 30";
}

/**
 * The term printed on an invoice: the customer's, when the due date on it follows
 * from it. An older invoice keeps "NET 30", the term it was sent out with.
 */
export function printedTerms(
  invoiceDate: string | null | undefined, dueDate: string | null | undefined, creditTerms: string | null | undefined,
): string {
  const due = String(dueDate ?? "").slice(0, 10);
  return due && termDueDate(invoiceDate, creditTerms) === due ? termsLabel(creditTerms) : "NET 30";
}

/** Due date = last day of month M+N (the day before the grace month starts). */
function dueFromGrace(graceEnd: string): string {
  const [y, m] = graceEnd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
}

/** Invoices that lock the customer today (today is YYYY-MM-DD, Malaysia). */
export function overdueLockingInvoices(
  invoices: { invoiceNo: string; invoiceDate: string | null; totalSen: number; paidAmount: number; status: string }[],
  creditTerms: string | null | undefined,
  today: string,
): OverdueInvoice[] {
  const out: OverdueInvoice[] = [];
  for (const i of invoices) {
    if (["DRAFT", "CANCELLED", "PAID"].includes(String(i.status ?? "").toUpperCase())) continue;
    const balanceSen = (Number(i.totalSen) || 0) - (Number(i.paidAmount) || 0);
    if (balanceSen <= 0) continue;
    const graceEnd = overdueGraceEnd(i.invoiceDate, creditTerms);
    if (!graceEnd || today <= graceEnd) continue;
    out.push({ invoiceNo: i.invoiceNo, invoiceDate: String(i.invoiceDate ?? "").slice(0, 10), dueDate: dueFromGrace(graceEnd), balanceSen, graceEnd });
  }
  return out.sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate));
}
