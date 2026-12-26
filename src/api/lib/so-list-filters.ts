// ---------------------------------------------------------------------------
// so-list-filters.ts — the Sales page's own filters, as SQL.
//
// The page filters in the browser, so any filter made it download every order
// with every line. GET /api/sales-orders?page= and /api/sales-orders/stats take
// the same choices here and must keep exactly the rows the page keeps
// (src/pages/sales/index.tsx, filteredOrdersForKpi and the two after it).
//
//   search | q        order numbers, customer, reference, or a line's product code
//   status            comma list. As on the page, OUTSTANDING and CONFIRMED are
//                     GROUPS (src/lib/so-status.ts), not the stored status.
//   scope=open        every order not delivered, closed or cancelled. INVOICED
//                     follows INVOICED_COUNTS_AS_OPEN in src/lib/so-status.ts.
//   tab               DRAFT = drafts only, CONFIRMED = everything else
//   customerId
//   from, to          order date (companySODate), YYYY-MM-DD, inclusive
//   ddFrom, ddTo      customer delivery date; an order without one is left out
//   company           sales_org_code; a blank one reads as the default company
//   category          the order's ONE primary category (getPrimarySoCategory)
//   filter=late-to-customer & period=YYYY-MM   the KPI card's late orders
//
// Filters combine with AND. A value that cannot be read is an error, never
// ignored: ignoring it would answer with the whole list.
// ---------------------------------------------------------------------------
import { DEFAULT_COMPANY_CODE } from "../../lib/company-dimension";
import { validPeriod } from "../../lib/kpi-drill";
import { CONFIRMED_STATUSES, NOT_OPEN_STATUSES, OUTSTANDING_STATUSES } from "../../lib/so-status";

export type SoListFilter =
  | { ok: true; active: boolean; clause: string; binds: string[] }
  | { ok: false; error: string };

const STATUS_GROUPS: Record<string, ReadonlySet<string>> = {
  OUTSTANDING: OUTSTANDING_STATUSES,
  CONFIRMED: CONFIRMED_STATUSES,
};
const KNOWN_STATUSES = new Set(["DRAFT", "ON_HOLD", "CANCELLED", ...CONFIRMED_STATUSES]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const holes = (n: number) => Array(n).fill("?").join(",");

/**
 * `itemsSource` is the table (or hot + archive union) the order lines come from;
 * `lateOrderIds` answers the KPI drill-down and is asked only when it is used.
 * `clause` is empty or starts with " AND ".
 */
export async function soListFilter(
  query: (key: string) => string | undefined,
  itemsSource: string,
  lateOrderIds: (period: string) => Promise<string[]>,
): Promise<SoListFilter> {
  const get = (key: string) => (query(key) ?? "").trim();
  const parts: string[] = [];
  const binds: string[] = [];
  const add = (sql: string, ...values: string[]) => {
    parts.push(sql);
    binds.push(...values);
  };

  const search = get("search") || get("q");
  if (search) {
    add(
      `(company_so_id ILIKE ? OR customer_so_id ILIKE ? OR customer_po_id ILIKE ? OR customer_name ILIKE ? OR COALESCE(reference,'') ILIKE ?
        OR id IN (SELECT sales_order_id FROM ${itemsSource} WHERE product_code ILIKE ?))`,
      ...Array<string>(6).fill(`%${search}%`),
    );
  }

  const asked = get("status").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  // "No orders" is a wrong answer to a misspelt status, so say which are known.
  if (asked.some((s) => !STATUS_GROUPS[s] && !KNOWN_STATUSES.has(s))) {
    return { ok: false, error: `status must be OUTSTANDING or one of ${[...KNOWN_STATUSES].join(", ")}` };
  }
  if (asked.length > 0) {
    const statuses = [...new Set(asked.flatMap((s) => [...(STATUS_GROUPS[s] ?? [s])]))];
    add(`status IN (${holes(statuses.length)})`, ...statuses);
  }

  const scope = get("scope");
  if (scope === "open") {
    add(`status NOT IN (${holes(NOT_OPEN_STATUSES.size)})`, ...NOT_OPEN_STATUSES);
  } else if (scope) {
    return { ok: false, error: "scope must be open" };
  }

  const tab = get("tab");
  if (tab === "DRAFT") add("status = 'DRAFT'");
  else if (tab === "CONFIRMED") add("status <> 'DRAFT'");
  else if (tab) return { ok: false, error: "tab must be DRAFT or CONFIRMED" };

  const customerId = get("customerId");
  if (customerId) add("customer_id = ?", customerId);

  const [from, to, ddFrom, ddTo] = ["from", "to", "ddFrom", "ddTo"].map(get);
  for (const [key, value] of Object.entries({ from, to, ddFrom, ddTo })) {
    if (value && !DATE.test(value)) return { ok: false, error: `${key} must be YYYY-MM-DD` };
  }
  // As on the page, an order with no order date fails `from` and passes `to`.
  const ordered = "SUBSTR(COALESCE(CAST(company_so_date AS TEXT),''),1,10)";
  if (from) add(`${ordered} >= ?`, from);
  if (to) add(`${ordered} <= ?`, to);
  const due = "SUBSTR(COALESCE(CAST(customer_delivery_date AS TEXT),''),1,10)";
  if (ddFrom || ddTo) add(`${due} <> ''`);
  if (ddFrom) add(`${due} >= ?`, ddFrom);
  if (ddTo) add(`${due} <= ?`, ddTo);

  const company = get("company").toUpperCase();
  if (company) add(`COALESCE(NULLIF(UPPER(TRIM(sales_org_code)),''),'${DEFAULT_COMPANY_CODE}') = ?`, company);

  const category = get("category").toUpperCase();
  // A line with no category reaches the page as BEDFRAME (rowToItem).
  const hasLine = (cats: string) =>
    `IN (SELECT sales_order_id FROM ${itemsSource} WHERE UPPER(COALESCE(item_category,'BEDFRAME')) IN (${cats}))`;
  if (category === "SOFA") add(`id ${hasLine("'SOFA'")}`);
  else if (category === "BEDFRAME") add(`id ${hasLine("'BEDFRAME'")} AND id NOT ${hasLine("'SOFA'")}`);
  else if (category === "ACCESSORY") add(`id NOT ${hasLine("'SOFA','BEDFRAME'")}`);
  else if (category) return { ok: false, error: "category must be SOFA, BEDFRAME or ACCESSORY" };

  const drill = get("filter");
  if (drill === "late-to-customer") {
    const period = validPeriod(get("period"));
    if (!period) return { ok: false, error: "period must be YYYY-MM" };
    const ids = await lateOrderIds(period);
    // Nothing late that month is a real answer: no rows, not every row.
    if (ids.length === 0) add("1 = 0");
    else add(`id IN (${holes(ids.length)})`, ...ids);
  } else if (drill) {
    return { ok: false, error: "filter must be late-to-customer" };
  }

  return {
    ok: true,
    active: parts.length > 0,
    clause: parts.map((p) => ` AND ${p}`).join(""),
    binds,
  };
}
