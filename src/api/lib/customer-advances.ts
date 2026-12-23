// Unapplied customer advances — receipts whose allocations don't add up to the
// receipt amount, i.e. money held on account. Shared by the Debtor Aging /
// AR control (accounting.ts), which nets them off as negative rows, and the
// Customers list (customers.ts), whose Outstanding / Available must match the
// Aging "By debtor" figure (owner 2026-12-04).
import type { Env } from "../worker";

export async function loadUnappliedCustomerAdvancesUntimed(
  db: Env["Variables"]["DB"],
  orgId: string,
): Promise<Map<string, { customerName: string; sen: number; items: { receiptNumber: string; date: string; sen: number }[] }>> {
  const out = new Map<string, { customerName: string; sen: number; items: { receiptNumber: string; date: string; sen: number }[] }>();
  try {
    const res = await db
      .prepare(
        `SELECT p.id AS id, p.customerId AS customerId, p.customerName AS customerName,
                p.amount AS amount, p.allocations AS allocations,
                p.receiptNumber AS receiptNumber, p.date AS date
           FROM payment_records p
          WHERE NOT EXISTS (
              SELECT 1 FROM document_lifecycle dl
               WHERE dl.source_type = 'payment'
                 AND dl.source_id = p.id
                 AND dl.state <> 'ACTIVE'
            )`,
      )
      .all<{ id: string; customerId?: string; customerName?: string; amount?: number; allocations?: string | null; receiptNumber?: string; date?: string }>();
    for (const r of res.results ?? []) {
      const custId = String(r.customerId ?? "");
      if (!custId) continue;
      let allocated = 0;
      try {
        const parsed = JSON.parse(String(r.allocations ?? "[]")) as { amount?: number }[];
        if (Array.isArray(parsed)) for (const a of parsed) allocated += Math.round(Number(a?.amount) || 0);
      } catch { /* malformed JSON → treat as unallocated, which the card shows */ }
      const sen = Math.round(Number(r.amount) || 0) - allocated;
      if (sen <= 0) continue;
      const item = { receiptNumber: String(r.receiptNumber ?? ""), date: String(r.date ?? "").slice(0, 10), sen };
      const cur = out.get(custId);
      if (cur) { cur.sen += sen; cur.items.push(item); }
      else out.set(custId, { customerName: String(r.customerName ?? ""), sen, items: [item] });
    }
  } catch {
    /* payment_records unavailable → no advance rows */
  }
  void orgId; // payment_records is not org-scoped; kept for signature symmetry
  return out;
}

// Net outstanding for a credit check — the same figure the Customers page and
// the Debtor Aging "By debtor" show (owner 2026-12-04: 「DO 的信用额度检查也改成
// 一样的算法」). Stored counter MINUS money the customer has paid on account.
// orgId is unused by the loader (payment_records is not org-scoped), so the
// delivery agent's DB-only shim can call this too.
export async function netOutstandingSen(
  db: Env["Variables"]["DB"],
  customerId: string,
  counterSen: number,
): Promise<number> {
  const adv = await loadUnappliedCustomerAdvancesUntimed(db, "");
  return (Number(counterSen) || 0) - (adv.get(customerId)?.sen ?? 0);
}
