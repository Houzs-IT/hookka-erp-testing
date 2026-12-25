// ---------------------------------------------------------------------------
// Record Payment write path (Phase 7). Kept apart from invoice-actions.ts so the
// forms chunk loads it only when a payment is actually saved (dynamic import in
// forms.ts) and the invoice screens do not carry verified-save. Rules: see the
// header of invoice-actions.ts.
// ---------------------------------------------------------------------------
import { verifiedSave, formatMismatchError } from "../../../lib/verified-save";
import { invoiceMoney, planPayment } from "./invoice-actions";
import { humanizeError, isUnclearSave, paymentRefusalText, UNCLEAR_SAVE } from "../../../lib/humanize-error";

/** GET /api/invoices/:id bypassing every cache; null on any failure. */
export async function readInvoiceFresh(id: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`/api/invoices/${encodeURIComponent(id)}?_v=${Date.now()}`, { credentials: "include", cache: "no-store" });
    if (!r.ok) return null;
    const j = (await r.json()) as { success?: boolean; data?: unknown };
    return j && j.success !== false && j.data && typeof j.data === "object" ? (j.data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type PaymentOutcome = { ok: true; touched: true } | { ok: false; error: string; touched: boolean };

/**
 * Record Payment: fresh read → plan → PUT (absolute paidAmount, same body fields
 * as before) → read-back. `touched` = the invoice may have changed on the server,
 * so the caller must drop its cached copies.
 */
export async function recordInvoicePayment(a: {
  id: string;
  opened: { totalSen: number; paidSen: number };
  amountSen: number;
  method: string;
  date?: string;
  reference: string;
}): Promise<PaymentOutcome> {
  if (!(a.amountSen > 0)) return { ok: false, error: "Enter a payment amount.", touched: false };
  const latest = await readInvoiceFresh(a.id);
  if (!latest) {
    return { ok: false, error: "Couldn’t read the latest invoice, so nothing was saved. Check your connection and try again.", touched: false };
  }
  const plan = planPayment(invoiceMoney(latest), a.opened, a.amountSen);
  if (!plan.ok) return { ok: false, error: plan.error, touched: true }; // the screen behind the form is stale
  const result = await verifiedSave<Record<string, unknown>>({
    endpoint: `/api/invoices/${encodeURIComponent(a.id)}`,
    method: "PUT",
    body: { paidAmount: plan.paidAmount, paymentMethod: a.method, paymentDate: a.date, paymentReference: a.reference },
    readback: () => readInvoiceFresh(a.id),
    expect: { paidAmount: plan.paidAmount },
  });
  if (result.ok) return { ok: true, touched: true };
  if (result.reason === "http") {
    let msg = "";
    try { msg = (JSON.parse(result.body) as { error?: string }).error ?? ""; } catch { /* not readable */ }
    const unclear = isUnclearSave(result.status, msg !== "");
    return { ok: false, error: unclear ? UNCLEAR_SAVE : msg ? paymentRefusalText(msg) : humanizeError({ status: result.status }), touched: unclear };
  }
  // The write may have landed in every other outcome.
  if (result.reason === "unverified") return { ok: true, touched: true };
  if (result.reason === "mismatch") return { ok: false, error: formatMismatchError(result.diffs), touched: true };
  return { ok: false, error: "The connection dropped, so the payment may or may not have been saved. Reopen the invoice and check its payments before trying again.", touched: true };
}
