// The sheet's own Search box filters the loaded rows, and finished work is not
// loaded. An order number typed there is therefore also asked from the server,
// so an order filled from stock (finished the moment it gets its pieces) is found.
import type { ProductionOrder } from "./types";

type Numbers = Pick<ProductionOrder, "id" | "poNo"> &
  Partial<Pick<ProductionOrder, "companySOId" | "companyCOId" | "customerPOId" | "customerSO">>;

/** The term to ask the server for, or "" when it does not look like a number. */
export const orderNumberTerm = (typed: string): string => (/\d{3}/.test(typed) ? typed.trim() : "");

/** The orders whose NUMBER has the term and that are not loaded yet. A model
 *  such as 5530 must not bring back years of finished sofas. */
export function foundByNumber<T extends Numbers>(found: T[], term: string, loaded: ReadonlySet<string>): T[] {
  const q = term.toLowerCase();
  if (!q) return [];
  return found.filter((o) =>
    !loaded.has(o.id) && [o.poNo, o.companySOId, o.companyCOId, o.customerPOId, o.customerSO].some((v) => (v ?? "").toLowerCase().includes(q)));
}

/** A bed taken from stock keeps its stock number (SOH-…). On the sheet it is
 *  the customer's order. */
export const shownOrderNo = (row: { soId: string; salesOrderNo: string }): string =>
  row.soId.startsWith("SOH-") && row.salesOrderNo ? row.salesOrderNo : row.soId;

/** What the sheet's rows were worked out from: the list posted to the worker,
 *  and the department it was posted for (null when all of them). */
export type RowsSource = { input: unknown; scope: string | null };

/** True while the sheet's rows do not yet answer what is on screen. Compared
 *  while rendering: a flag set by an effect is always one paint late.
 *  `fetching` is the hook's `loading`: nothing is known yet for the present
 *  address. The former orders stay on screen meanwhile; a poll never sets it. */
export function sheetIsWaiting(s: { fetching: boolean; pending: boolean; observed: boolean; unread: boolean; orders: number; replyCount: number; input: unknown; scope: string | null; madeFrom: RowsSource | null }): boolean {
  if (s.unread) return false;
  if (s.fetching || s.pending || !s.observed) return true;
  // The reply lands a render before its rows are copied into `orders`.
  if (s.orders === 0) return s.replyCount > 0;
  return !s.madeFrom || s.madeFrom.input !== s.input || s.madeFrom.scope !== s.scope;
}

/** What the heading says in place of the number of items; null = show the number. */
export function sheetHeadingNote(s: { unread: boolean; waiting: boolean; rows: number }): string | null {
  if (s.unread) return s.rows > 0 ? "(not up to date)" : "(not loaded)";
  return s.waiting && s.rows === 0 ? "(loading…)" : null;
}

/** What an empty sheet says. "No job cards" only once the answer is in: the
 *  number is asked from the server a moment after the last key. */
export function sheetEmptyMessage(s: { dept: string; typed: string; asked: string; loading: boolean; searching: boolean; failed: boolean; unread: boolean }): string {
  if (s.unread) return `Could not load ${s.dept}. Reload the page.`;
  if (s.loading) return `Loading ${s.dept}…`;
  const term = orderNumberTerm(s.typed);
  if (term && (term !== s.asked || s.searching)) return `Searching ${term}…`;
  if (term && s.failed) return "Could not search finished orders. Type the number again.";
  return `No job cards in ${s.dept}.`;
}
