// The sales order behind a service case, for people who handle cases but may not
// open sales orders (QA): which order, whose, and which products. Never a price.
// Asked for with ?fields=case on the sales order list and on one order.

export const CASE_FIELDS = "case";
/** `read` on any one of these is enough for ?fields=case. */
export const CASE_ORDER_READ = ["sales-orders", "service-cases"] as const;
/** The only questions such a search may ask: a filter or a sort on the amount would tell the amount. */
const ASKED = new Set(["search", "statusIs"]);
export const caseQuery = (forCase: boolean, get: (key: string) => string | undefined) => (key: string) =>
  forCase && !ASKED.has(key) ? undefined : get(key);

// customerId stays: the reply filter for accounts bound to their own customers reads it.
const ORDER_KEYS = [
  "id", "customerId", "customerName", "status", "companySOId",
  "customerPOId", "customerPO", "customerSOId", "customerSO", "reference",
] as const;
const LINE_KEYS = [
  "id", "productId", "productCode", "productName", "quantity",
  "sizeLabel", "sizeCode", "fabricCode", "gapInches", "divanHeightInches", "legHeightInches",
] as const;

const pick = (row: object, keys: readonly string[]) =>
  Object.fromEntries(keys.map((k) => [k, (row as Record<string, unknown>)[k] ?? null]));

export const caseOrder = (order: object) => pick(order, ORDER_KEYS);
export const caseOrderWithLines = (order: object & { items?: object[] }) => ({
  ...caseOrder(order),
  items: (order.items ?? []).map((line) => pick(line, LINE_KEYS)),
});
