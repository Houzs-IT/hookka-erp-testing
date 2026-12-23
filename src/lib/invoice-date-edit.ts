// Sales-invoice date rules (owner 2026-12-07).
//
// 1. Finance may change the date of an issued invoice while nothing has been
//    collected on it: the P&L, aging and statements all read invoice_date, so
//    a re-dated invoice moves to its month with no ledger re-post. A paid,
//    part-paid, credit/debit-noted, cancelled or e-invoiced invoice keeps its
//    date (a credit note is the way to change those).
// 2. An invoice re-issued after its predecessor on the same delivery order was
//    cancelled keeps the ORIGINAL invoice's date. Re-dispatching the DO to
//    re-issue it stamps a new dispatch date, which used to move the sale into
//    the month of the correction (INV-2611-100 / INV-2611-092, Dec 2026).

export const YMD_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** A real calendar day in YYYY-MM-DD, or null. */
export function normInvoiceDate(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!YMD_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

export interface InvoiceDateEditState {
  status: string;
  paidAmountSen: number;
  hasIssuedNotes: boolean;
  hasEInvoice: boolean;
}

/** Why this invoice's date cannot be changed (null = it can). */
export function invoiceDateEditBlock(s: InvoiceDateEditState): string | null {
  const st = String(s.status || "").toUpperCase();
  if (st === "CANCELLED") return "A cancelled invoice keeps its date.";
  if (st === "PAID" || st === "PARTIAL_PAID" || (s.paidAmountSen ?? 0) > 0) {
    return "A payment has been recorded on this invoice, so its date cannot change. Issue a credit note instead.";
  }
  if (s.hasIssuedNotes) return "A credit or debit note has been issued on this invoice, so its date cannot change.";
  if (s.hasEInvoice) return "This invoice has been submitted as an e-invoice, so its date cannot change.";
  return null;
}

/** The date a re-issued invoice takes: the earliest date among the cancelled
 *  invoices of the same delivery order (the first issue's date), or null when
 *  none is usable (a first issue keeps the dispatch-date rule). */
export function reissueInvoiceDate(cancelledDates: readonly (string | null | undefined)[]): string | null {
  const ok = cancelledDates
    .map((d) => normInvoiceDate(String(d ?? "").slice(0, 10)))
    .filter((d): d is string => !!d)
    .sort();
  return ok[0] ?? null;
}
