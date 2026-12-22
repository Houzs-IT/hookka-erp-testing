// Server-side match for the Production search box (HK-0225). Replaces the
// client-side haystack for the overview: the browser no longer needs every
// order fetched first. The nine fields are the ones the desktop haystack
// matched. Customer PO and reference also come from the linked sales order or
// consignment order (attachCustomerSO), so those are checked through a subquery.
// Shortcut: LIKE with an escaped term, not full-text search; upgrade if the
// org's order count makes a sequential scan slow.

export const PO_SEARCH_MIN_LENGTH = 2;

// Escape the LIKE wildcards and the escape character itself, so a term such as
// "50%" matches the literal text rather than everything.
export function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (m) => `\\${m}`);
}

// Builds the WHERE fragment and its binds. Each `?` gets one bind, in order.
export function buildPoSearchClause(rawTerm: string): { sql: string; binds: string[] } {
  const term = rawTerm.trim().toLowerCase();
  if (term.length < PO_SEARCH_MIN_LENGTH) {
    throw new Error(`search needs at least ${PO_SEARCH_MIN_LENGTH} characters`);
  }
  const pattern = `%${escapeLikeTerm(term)}%`;
  const like = (col: string) => `LOWER(${col}) LIKE ? ESCAPE '\\'`;
  const sql = [
    like("poNo"),
    like("companySOId"),
    like("customerPOId"),
    like("customerReference"),
    like("customerName"),
    like("productCode"),
    like("productName"),
    like("fabricCode"),
    like("sizeLabel"),
    `salesOrderId IN (SELECT id FROM sales_orders WHERE ${like("customerPOId")} OR ${like("reference")})`,
    `consignmentOrderId IN (SELECT id FROM consignment_orders WHERE ${like("customerCOId")})`,
  ].join(" OR ");
  // Binds: 9 direct fields, 2 sales-order columns, 1 consignment-order column.
  return { sql: `(${sql})`, binds: Array.from({ length: 12 }, () => pattern) };
}
