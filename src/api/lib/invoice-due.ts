// ---------------------------------------------------------------------------
// The due date of a sales invoice follows the customer's credit term, by month
// (owner 2026-12-27; the rule is termDueDate in src/lib/overdue-lock.ts, the same
// one that locks a customer): NET60, invoiced in May = due on 31 July.
//
// It used to be the invoice date plus 30 days for everybody, so the Overdue card,
// the list and the aging showed customers with a term of two months as late.
//
// The date is stored on the invoice. It can also be typed, and a typed one stays:
// only a date the system made itself is moved here.
// ---------------------------------------------------------------------------
import { termDueDate } from "../../lib/overdue-lock";
import { nextMonthDueDate } from "../../lib/terms";
import { UNCACHED } from "./db-reads";

const DEFAULT_TERMS = "NET30";
const AT_ONCE = 100;
/**
 * Until the credit term counted, the system wrote "plus 30 days" or the end of the
 * next month for everybody. Only an invoice made before this day can carry such a
 * date; on a later one the same date was typed, and stays.
 */
const TERM_COUNTS_SINCE = "2026-12-31";

export async function dueDateForCustomer(
  db: D1Database, customerId: string | null | undefined, invoiceDate: string,
): Promise<string> {
  const row = customerId
    ? await db.prepare(`SELECT creditTerms FROM customers WHERE id = ? AND ${UNCACHED}`).bind(customerId)
        .first<{ creditTerms?: string | null; credit_terms?: string | null }>()
    : null;
  return termDueDate(invoiceDate, row?.creditTerms ?? row?.credit_terms ?? DEFAULT_TERMS) ?? nextMonthDueDate(invoiceDate);
}

function plus30Days(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + 30);
  return d.toISOString().slice(0, 10);
}

type OpenInvoice = {
  id: string; invoiceDate?: string | null; invoice_date?: string | null;
  dueDate?: string | null; due_date?: string | null; creditTerms?: string | null; credit_terms?: string | null;
  createdAt?: string | null; created_at?: string | null;
};

/**
 * Moves the due date of unpaid invoices to the term of their customer. Which ones:
 * those made before TERM_COUNTS_SINCE with a date of the old rule, and, when a
 * customer's term was just changed (`only`), those with the date of the term before.
 * A paid or cancelled invoice keeps what it was printed with. Safe to run again: it
 * finds nothing then.
 */
export async function moveDueDatesToTerm(
  db: D1Database, orgId: string, only?: { customerId: string; termsBefore: string | null | undefined },
): Promise<{ looked: number; moved: number }> {
  const res = await db
    .prepare(
      `SELECT i.id, i.invoiceDate, i.dueDate, i.created_at, cu.creditTerms
         FROM invoices i JOIN customers cu ON cu.id = i.customerId
        WHERE i.orgId = ? AND i.status NOT IN ('PAID', 'CANCELLED') AND ${UNCACHED}${only ? " AND i.customerId = ?" : ""}`,
    )
    .bind(orgId, ...(only ? [only.customerId] : []))
    .all<OpenInvoice>();
  const rows = res.results ?? [];
  const now = new Date().toISOString();
  const moves: D1PreparedStatement[] = [];
  for (const i of rows) {
    const invoiced = String(i.invoiceDate ?? i.invoice_date ?? "").slice(0, 10);
    const stored = String(i.dueDate ?? i.due_date ?? "");
    const day = stored.slice(0, 10);
    const right = termDueDate(invoiced, i.creditTerms ?? i.credit_terms ?? DEFAULT_TERMS);
    if (!right || day === right) continue;
    const oldRule = String(i.createdAt ?? i.created_at ?? "") < TERM_COUNTS_SINCE && (day === plus30Days(invoiced) || day === nextMonthDueDate(invoiced));
    const termBefore = !!only && day === termDueDate(invoiced, only.termsBefore ?? DEFAULT_TERMS);
    if (!oldRule && !termBefore) continue;
    moves.push(
      db.prepare("UPDATE invoices SET dueDate = ?, updated_at = ? WHERE id = ? AND dueDate = ? AND status NOT IN ('PAID', 'CANCELLED')")
        .bind(right, now, i.id, stored),
    );
  }
  for (let k = 0; k < moves.length; k += AT_ONCE) await db.batch(moves.slice(k, k + AT_ONCE));
  return { looked: rows.length, moved: moves.length };
}
