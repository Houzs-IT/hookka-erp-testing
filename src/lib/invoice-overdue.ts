// ---------------------------------------------------------------------------
// When an invoice is overdue: ONE rule for the Overdue card, the Overdue tab,
// the list filter (?overdue=1) and the phone.
//
// Overdue from the day AFTER its due date (Malaysia day), while it is not Paid,
// Cancelled or Draft and still has a balance above 0. No due date = not overdue.
//
// It is worked out from the date every time, never stored: no code sets the
// status OVERDUE, so reading that status always showed 0. An overdue invoice
// keeps its own status and stays counted under Sent / Partial Paid as well.
//
// The function and the SQL below say the same thing; change both together
// (tests/invoice-overdue.test.mjs runs them over the same invoices).
// ---------------------------------------------------------------------------

const NEVER_OVERDUE = ["PAID", "CANCELLED", "DRAFT"];

export type OverdueFields = {
  status?: string | null;
  dueDate?: string | null;
  totalSen?: number | null;
  paidAmount?: number | null;
};

/** `today` = the Malaysia calendar day, YYYY-MM-DD (todayYmdMY()). */
export function isInvoiceOverdue(inv: OverdueFields, today: string): boolean {
  if (NEVER_OVERDUE.includes((inv.status ?? "").toUpperCase())) return false;
  if (Number(inv.totalSen ?? 0) - Number(inv.paidAmount ?? 0) <= 0) return false;
  const due = (inv.dueDate ?? "").slice(0, 10);
  return due !== "" && due < today;
}

/** The same rule as a WHERE condition on `invoices`. One bind: today (Malaysia day). */
export const INVOICE_OVERDUE_SQL =
  `(UPPER(COALESCE(status, '')) NOT IN (${NEVER_OVERDUE.map((s) => `'${s}'`).join(",")})` +
  ` AND (COALESCE(totalSen, 0) - COALESCE(paidAmount, 0)) > 0` +
  ` AND COALESCE(dueDate, '') <> '' AND SUBSTR(dueDate, 1, 10) < ?)`;
