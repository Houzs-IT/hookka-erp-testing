// DB side of the overdue lock (rule in src/lib/overdue-lock.ts). Reads the
// customers' terms and open invoices; invoices dated before the books' opening
// date are skipped unless flagged opening, as the Debtor Aging does.
import type { Env } from "../worker";
import { overdueLockingInvoices, type OverdueInvoice } from "../../lib/overdue-lock";
import { rowBeforeOpening } from "../../lib/opening-floor";
import { todayYmdMY } from "../../lib/utils";

async function openingDate(db: Env["Variables"]["DB"]): Promise<string | null> {
  try {
    const row = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind("opening_date").first<{ value: string | null }>();
    const v = String(row?.value ?? "").replace(/^"|"$/g, "");
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** customerId → the invoices that lock it today (absent = not locked). */
export async function loadOverdueLocks(
  db: Env["Variables"]["DB"],
  customerIds: string[],
  today: string = todayYmdMY(),
): Promise<Map<string, OverdueInvoice[]>> {
  const out = new Map<string, OverdueInvoice[]>();
  const ids = [...new Set(customerIds.filter(Boolean))];
  if (!ids.length) return out;
  const ph = ids.map(() => "?").join(",");
  const [custRes, invRes, ob] = await Promise.all([
    db.prepare(`SELECT id, creditTerms FROM customers WHERE id IN (${ph})`).bind(...ids)
      .all<{ id: string; creditTerms?: string | null; credit_terms?: string | null }>(),
    db.prepare(
      `SELECT customerId, invoiceNo, invoiceDate, totalSen, paidAmount, status, isOpening
         FROM invoices WHERE customerId IN (${ph}) AND status NOT IN ('DRAFT','CANCELLED','PAID')`,
    ).bind(...ids)
      .all<{ customerId?: string; customer_id?: string; invoiceNo?: string; invoice_no?: string; invoiceDate?: string | null; invoice_date?: string | null; totalSen?: number; total_sen?: number; paidAmount?: number; paid_amount?: number; status: string; isOpening?: number | null; is_opening?: number | null }>(),
    openingDate(db),
  ]);
  const terms = new Map((custRes.results ?? []).map((r) => [String(r.id), r.creditTerms ?? r.credit_terms ?? "NET30"] as const));
  const byCust = new Map<string, Parameters<typeof overdueLockingInvoices>[0]>();
  for (const r of invRes.results ?? []) {
    const cid = String(r.customerId ?? r.customer_id ?? "");
    const date = (r.invoiceDate ?? r.invoice_date ?? null) as string | null;
    if (rowBeforeOpening(date, ob, r.isOpening ?? r.is_opening)) continue;
    const list = byCust.get(cid) ?? [];
    list.push({
      invoiceNo: String(r.invoiceNo ?? r.invoice_no ?? ""),
      invoiceDate: date,
      totalSen: Number(r.totalSen ?? r.total_sen) || 0,
      paidAmount: Number(r.paidAmount ?? r.paid_amount) || 0,
      status: String(r.status ?? ""),
    });
    byCust.set(cid, list);
  }
  for (const [cid, list] of byCust) {
    const locking = overdueLockingInvoices(list, terms.get(cid), today);
    if (locking.length) out.set(cid, locking);
  }
  return out;
}

/** One-line English reason for the DO screen. */
export function overdueLockMessage(customerName: string, inv: OverdueInvoice[]): string {
  const rm = (s: number) => `RM ${(s / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const total = inv.reduce((t, i) => t + i.balanceSen, 0);
  const list = inv.slice(0, 5).map((i) => `${i.invoiceNo} (${rm(i.balanceSen)}, grace ended ${i.graceEnd})`).join(", ");
  return `${customerName} is locked for overdue payment: ${inv.length} invoice(s) past the credit term + grace to the 7th, ${rm(total)} unpaid — ${list}${inv.length > 5 ? ", …" : ""}. Collect payment in full to unlock.`;
}

/** The 409 body both DO create paths answer with. `PAYMENT_OVERDUE` +
 *  details.overdue is the shape the phone's credit sheet already renders
 *  (src/pages/m/screens/delivery/credit-block.ts); no override (owner: paid in
 *  full is the only release). */
export function overdueLockBody(customerName: string, inv: OverdueInvoice[]) {
  return {
    success: false as const,
    error: overdueLockMessage(customerName, inv),
    code: "PAYMENT_OVERDUE",
    overrideAllowed: false,
    details: {
      overdue: inv.map((i) => ({ invoiceNo: i.invoiceNo, dueDate: i.dueDate, balanceSen: i.balanceSen })),
      overdueSen: inv.reduce((t, i) => t + i.balanceSen, 0),
    },
  };
}
