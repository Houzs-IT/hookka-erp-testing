// ---------------------------------------------------------------------------
// Mobile invoice write rules (Phase 7) — pure, so they can be tested without a
// browser. Nothing here changes an accounting figure: it only decides WHEN a
// button is offered and WHAT the Record Payment PUT carries, following the
// rules the server already enforces (src/api/routes/invoices.ts PUT /:id).
//
// Edit (line replacement) — the server refuses it unless BOTH hold:
//   • the invoice is DRAFT ("Line items can only be replaced while the invoice
//     is a DRAFT", 409), and
//   • checkInvoiceLocked is clear: no payment recorded and no issued credit /
//     debit note (src/api/lib/lock-helpers.ts, 403). The detail GET returns that
//     same message as `lockReason`, which the phone shows verbatim.
//
// Record Payment — the PUT carries an ABSOLUTE paidAmount (the server derives
// the delta from it). The old form built that figure from the cached document,
// so a stale cache or a second device could overwrite a payment. The figure is
// now built from a fresh read, and the save is read back (verifiedSave).
// REMAINING RISK (not closed here, needs a server change — owner approval): the
// read and the PUT are two requests, so a payment recorded by someone else in
// that gap is still overwritten. The server has no version check or increment.
// ---------------------------------------------------------------------------

/** Statuses a payment can be recorded on from the phone (owner D2: includes OVERDUE). */
export const PAYABLE = new Set(["SENT", "PARTIAL_PAID", "OVERDUE"]);

const num = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const pick = (r: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null) return r[k];
  return undefined;
};

/** The three figures a payment is computed from, read dual-keyed (camelCase / snake_case). */
export function invoiceMoney(doc: Record<string, unknown>): { status: string; totalSen: number; paidSen: number } {
  return {
    status: String(pick(doc, "status") ?? "").toUpperCase(),
    totalSen: num(pick(doc, "totalSen", "total_sen")),
    paidSen: num(pick(doc, "paidAmount", "paid_amount")),
  };
}

const fmt = (sen: number): string => `RM ${(sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Why Edit is not offered — or null when it is. `null` is also returned for a
 * viewer without invoices:update (nothing to explain: they never see the action).
 */
export function editBlockedReason(a: { status: string; lockReason?: string | null; canUpdate: boolean }): string | null {
  if (!a.canUpdate) return null;
  if (a.lockReason) return a.lockReason;
  if (String(a.status).toUpperCase() !== "DRAFT") {
    return "Line items can only be edited while the invoice is a Draft. Use the desktop’s per-line price edit on a sent invoice.";
  }
  return null;
}

export type PaymentPlan = { ok: true; paidAmount: number } | { ok: false; error: string };

/**
 * The absolute `paidAmount` to PUT, built from the LATEST invoice. Refuses when
 * the invoice is no longer payable, or when it changed since the form opened
 * (the default amount — the old balance — would otherwise be applied to a new
 * balance without the operator seeing it).
 */
export function planPayment(
  fresh: { status: string; totalSen: number; paidSen: number },
  opened: { totalSen: number; paidSen: number },
  amountSen: number,
): PaymentPlan {
  if (!(amountSen > 0)) return { ok: false, error: "Enter a payment amount." };
  if (!PAYABLE.has(fresh.status)) {
    return { ok: false, error: `This invoice is now ${fresh.status.replace(/_/g, " ").toLowerCase() || "unknown"}. Payments can only be recorded on Sent, Partial Paid or Overdue invoices.` };
  }
  if (fresh.paidSen !== opened.paidSen || fresh.totalSen !== opened.totalSen) {
    return {
      ok: false,
      error: `This invoice changed since you opened it: ${fmt(fresh.paidSen)} paid of ${fmt(fresh.totalSen)}. Nothing was saved. Close this form, check the latest balance and try again.`,
    };
  }
  return { ok: true, paidAmount: fresh.paidSen + amountSen };
}
