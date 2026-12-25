// Which invoices count, written once: the dashboard and the assistant must read
// the same set. Statuses are INV_VALID_TRANSITIONS in routes/invoices.ts.
import { monthsOverdue } from "../../lib/terms";

/** Never billed money: not sent yet, or cancelled. */
export const EXCLUDED_STATUSES = ["DRAFT", "CANCELLED"] as const;
/** Counted as billed (revenue). */
export const REVENUE_STATUSES = ["SENT", "PARTIAL_PAID", "OVERDUE", "PAID"] as const;
/** Can still be owed (receivables). */
export const AR_OPEN_STATUSES = ["SENT", "PARTIAL_PAID", "OVERDUE"] as const;

const sqlList = (s: readonly string[]) => s.map((x) => `'${x}'`).join(",");
export const REVENUE_STATUS_SQL = sqlList(REVENUE_STATUSES);
export const AR_OPEN_STATUS_SQL = sqlList(AR_OPEN_STATUSES);

export const AR_AGING_BUCKETS = ["current", "1-month", "2-month", "3-month", "over-3-months"] as const;

/** Accounting › Debtor Aging's rule: calendar months since the invoice date, not days past due. */
export function arAgingBucket(invoiceDate: string | null, dueDate: string | null, now?: Date) {
  return AR_AGING_BUCKETS[Math.min(4, Math.max(0, monthsOverdue(invoiceDate ?? dueDate, now)))];
}
