// Customer overdue sets: per sales order, sets ordered (less cancelled
// production orders) minus sets dispatched, for
// orders past the customer's delivery date. Dispatched = on a DO past Pending
// Dispatch (not DRAFT, not CANCELLED), joined through production_orders (same path as
// on-time-delivery.ts; delivery_orders.sales_order_id is only half filled).
import { mytYmd, type DbLike } from "./on-time-delivery";

export interface OverdueSetsOrderRow {
  soId: string;
  soNo: string | null;
  customerPo: string | null;
  customerState: string | null;
  customerId: string | null;
  customerName: string | null;
  customerDeliveryDate: string | null;
  orderedSets: number | string | null;
  cancelledSets?: number | string | null;
  dispatchedSets: number | string | null;
  productionOrders?: number | string | null;
  unfinishedProductionOrders?: number | string | null;
  /** Where the not-yet-dispatched sets are now (attached after the main query). */
  stages?: OverdueSetsStage[];
}

/** A department code (job card departmentCode), "DONE" (production finished,
 *  not dispatched yet) or "NOT_STARTED" — with the sets sitting there. */
export interface OverdueSetsStage {
  stage: string;
  sets: number;
}

export interface OverdueSetsOrder {
  soId: string;
  soNo: string | null;
  customerPo: string | null;
  customerState: string | null;
  dueDate: string;
  daysLate: number;
  orderedSets: number;
  remainingSets: number;
  isProductionComplete: boolean;
  /** Owner 2026-11-12: every order shows its current stage on the row. */
  stages: OverdueSetsStage[];
}

export interface CustomerOverdueSets {
  customerId: string | null;
  customerName: string;
  overdueSets: number;
  oldestDueDate: string;
  orders: OverdueSetsOrder[];
}

export interface OverdueSetsSummary {
  asOf: string;
  totalSets: number;
  totalOrders: number;
  ordersWithoutCustomerDate: number;
  customers: CustomerOverdueSets[];
}

/** HK-0180: orders due today and the next UPCOMING_DAYS - 1 days, grouped by date (21-day window, owner 2026-12-03). */
export interface UpcomingDueOrder extends OverdueSetsOrder {
  customerName: string;
}

export interface UpcomingDueDate {
  date: string;
  totalOrders: number;
  totalSets: number;
  orders: UpcomingDueOrder[];
}

export interface UpcomingDueSummary {
  asOf: string;
  days: number;
  totalSets: number;
  totalOrders: number;
  dates: UpcomingDueDate[];
}

const DAY_MILLISECONDS = 86_400_000;
// Owner 2026-12-03: widened from 7 (today + 6) to 21 days (today + 20).
export const UPCOMING_DAYS = 21;

export function todayInMalaysia(now: Date = new Date()): string {
  return mytYmd(now.toISOString());
}

function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MILLISECONDS).toISOString().slice(0, 10);
}

export async function collectOverdueSetsRows(
  db: DbLike,
  orgId: string,
  todayYmd: string,
): Promise<OverdueSetsOrderRow[]> {
  const result = await db
    .prepare(
      `WITH ordered AS (
         SELECT soi.sales_order_id AS so_id, SUM(soi.quantity) AS ordered_sets
           FROM sales_order_items soi
          GROUP BY soi.sales_order_id
       ), cancelled AS (
         SELECT po.sales_order_id AS so_id, SUM(po.quantity) AS cancelled_sets
           FROM production_orders po
          WHERE po.status = 'CANCELLED'
            AND NULLIF(po.sales_order_id, '') IS NOT NULL
          GROUP BY po.sales_order_id
       ), production AS (
         SELECT po.sales_order_id AS so_id,
                COUNT(*) AS production_orders,
                SUM(CASE WHEN po.status IN ('COMPLETED', 'TRANSFERRED') THEN 0 ELSE 1 END) AS unfinished_production_orders
           FROM production_orders po
          WHERE po.status <> 'CANCELLED'
            AND NULLIF(po.sales_order_id, '') IS NOT NULL
          GROUP BY po.sales_order_id
       ), dispatched AS (
         SELECT po.sales_order_id AS so_id, SUM(di.quantity) AS dispatched_sets
           FROM delivery_orders d
           JOIN delivery_order_items di ON di.delivery_order_id = d.id
           JOIN production_orders po ON po.id = di.production_order_id
          WHERE d.status NOT IN ('DRAFT', 'CANCELLED')
            AND NULLIF(po.sales_order_id, '') IS NOT NULL
          GROUP BY po.sales_order_id
       )
       SELECT so.id AS "soId",
              COALESCE(so.company_so_id, so.company_so) AS "soNo",
              COALESCE(NULLIF(so.customer_po_id, ''), NULLIF(so.customer_po, '')) AS "customerPo",
              NULLIF(so.customer_state, '') AS "customerState",
              so.customer_id AS "customerId",
              so.customer_name AS "customerName",
              NULLIF(substr(so.customer_delivery_date::text, 1, 10), '') AS "customerDeliveryDate",
              COALESCE(o.ordered_sets, 0) AS "orderedSets",
              COALESCE(cx.cancelled_sets, 0) AS "cancelledSets",
              COALESCE(dl.dispatched_sets, 0) AS "dispatchedSets",
              COALESCE(pr.production_orders, 0) AS "productionOrders",
              COALESCE(pr.unfinished_production_orders, 0) AS "unfinishedProductionOrders"
         FROM sales_orders so
         LEFT JOIN ordered o ON o.so_id = so.id
         LEFT JOIN cancelled cx ON cx.so_id = so.id
         LEFT JOIN production pr ON pr.so_id = so.id
         LEFT JOIN dispatched dl ON dl.so_id = so.id
        WHERE so.org_id = ?
          AND so.status NOT IN ('CANCELLED', 'DRAFT')
          AND NOT COALESCE(so.is_service_order, FALSE)
          AND (NULLIF(substr(so.customer_delivery_date::text, 1, 10), '') IS NULL
               OR substr(so.customer_delivery_date::text, 1, 10) < ?)`,
    )
    // Overdue rows plus the next UPCOMING_DAYS days (HK-0180); each summary filters its own dates.
    .bind(orgId, addDays(todayYmd, UPCOMING_DAYS))
    .all<OverdueSetsOrderRow>();
  const rows = result.results ?? [];
  // Current stage of each order's production orders that are not on a
  // dispatched DO yet (same "dispatched" rule as above), in sets.
  const stageResult = await db
    .prepare(
      `SELECT po.sales_order_id AS "soId",
              CASE WHEN po.status IN ('COMPLETED', 'TRANSFERRED') THEN 'DONE'
                   ELSE COALESCE(NULLIF(po.current_department, ''), 'NOT_STARTED') END AS "stage",
              SUM(po.quantity) AS "sets"
         FROM production_orders po
        WHERE po.org_id = ?
          AND po.status <> 'CANCELLED'
          AND NULLIF(po.sales_order_id, '') IS NOT NULL
          AND NOT EXISTS (
                SELECT 1
                  FROM delivery_order_items di
                  JOIN delivery_orders d ON d.id = di.delivery_order_id
                 WHERE di.production_order_id = po.id
                   AND d.status NOT IN ('DRAFT', 'CANCELLED'))
        GROUP BY po.sales_order_id,
                 CASE WHEN po.status IN ('COMPLETED', 'TRANSFERRED') THEN 'DONE'
                      ELSE COALESCE(NULLIF(po.current_department, ''), 'NOT_STARTED') END`,
    )
    .bind(orgId)
    .all<{ soId: string; stage: string; sets: number | string | null }>();
  const stagesBySo = new Map<string, OverdueSetsStage[]>();
  for (const r of stageResult.results ?? []) {
    const sets = Number(r.sets) || 0;
    if (sets <= 0) continue;
    const list = stagesBySo.get(r.soId) ?? [];
    list.push({ stage: r.stage, sets });
    stagesBySo.set(r.soId, list);
  }
  for (const row of rows) row.stages = stagesBySo.get(row.soId) ?? [];
  return rows;
}

function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MILLISECONDS);
}

/** The order with sets still to dispatch, or null when every set has gone. daysLate is negative for a future date. */
function toOrder(row: OverdueSetsOrderRow, dueDate: string, todayYmd: string): OverdueSetsOrder | null {
  const orderedSets = Math.max(0, (Number(row.orderedSets) || 0) - (Number(row.cancelledSets) || 0));
  const remainingSets = Math.max(0, orderedSets - (Number(row.dispatchedSets) || 0));
  if (remainingSets === 0) return null;
  const isProductionComplete = (Number(row.productionOrders) || 0) > 0 && (Number(row.unfinishedProductionOrders) || 0) === 0;
  return { soId: row.soId, soNo: row.soNo, customerPo: row.customerPo, customerState: row.customerState, dueDate, daysLate: daysBetween(dueDate, todayYmd), orderedSets, remainingSets, isProductionComplete, stages: row.stages ?? [] };
}

function groupByCustomer(entries: { row: OverdueSetsOrderRow; order: OverdueSetsOrder }[]): CustomerOverdueSets[] {
  const customers = new Map<string, CustomerOverdueSets>();
  for (const { row, order } of entries) {
    const customerName = row.customerName?.trim() || "(no customer)";
    const key = row.customerId || customerName;
    const customer = customers.get(key) ?? { customerId: row.customerId, customerName, overdueSets: 0, oldestDueDate: order.dueDate, orders: [] };
    customer.overdueSets += order.remainingSets;
    if (order.dueDate < customer.oldestDueDate) customer.oldestDueDate = order.dueDate;
    customer.orders.push(order);
    customers.set(key, customer);
  }
  for (const customer of customers.values()) customer.orders.sort((first, second) => (first.dueDate < second.dueDate ? -1 : 1));
  return [...customers.values()].sort(
    (first, second) => second.overdueSets - first.overdueSets || (first.oldestDueDate < second.oldestDueDate ? -1 : 1),
  );
}

export function summarizeOverdueSets(rows: OverdueSetsOrderRow[], todayYmd: string): OverdueSetsSummary {
  const entries: { row: OverdueSetsOrderRow; order: OverdueSetsOrder }[] = [];
  let ordersWithoutCustomerDate = 0;
  for (const row of rows) {
    const dueDate = (row.customerDeliveryDate ?? "").slice(0, 10).trim();
    if (!dueDate) {
      ordersWithoutCustomerDate++;
      continue;
    }
    if (dueDate >= todayYmd) continue;
    const order = toOrder(row, dueDate, todayYmd);
    if (order) entries.push({ row, order });
  }
  const customers = groupByCustomer(entries);
  return {
    asOf: todayYmd,
    totalSets: customers.reduce((sum, customer) => sum + customer.overdueSets, 0),
    totalOrders: entries.length,
    ordersWithoutCustomerDate,
    customers,
  };
}

/** HK-0180: orders with sets still to dispatch, due from today through the next UPCOMING_DAYS - 1 days, one group per date. */
export function summarizeUpcomingDue(rows: OverdueSetsOrderRow[], todayYmd: string): UpcomingDueSummary {
  const endYmd = addDays(todayYmd, UPCOMING_DAYS);
  const byDate = new Map<string, UpcomingDueDate>();
  for (const row of rows) {
    const dueDate = (row.customerDeliveryDate ?? "").slice(0, 10).trim();
    if (!dueDate || dueDate < todayYmd || dueDate >= endYmd) continue;
    const order = toOrder(row, dueDate, todayYmd);
    if (!order) continue;
    const group = byDate.get(dueDate) ?? { date: dueDate, totalOrders: 0, totalSets: 0, orders: [] };
    group.orders.push({ ...order, customerName: row.customerName?.trim() || "(no customer)" });
    group.totalOrders++;
    group.totalSets += order.remainingSets;
    byDate.set(dueDate, group);
  }
  const dates = [...byDate.values()].sort((first, second) => (first.date < second.date ? -1 : 1));
  for (const group of dates) group.orders.sort((first, second) => first.customerName.localeCompare(second.customerName) || (first.soNo ?? "").localeCompare(second.soNo ?? ""));
  return {
    asOf: todayYmd,
    days: UPCOMING_DAYS,
    totalSets: dates.reduce((sum, group) => sum + group.totalSets, 0),
    totalOrders: dates.reduce((sum, group) => sum + group.totalOrders, 0),
    dates,
  };
}

export const PRODUCTION_FILTERS = ["all", "inProduction", "productionComplete"] as const;
export type ProductionFilter = (typeof PRODUCTION_FILTERS)[number];

function matchesProductionFilter(order: OverdueSetsOrder, filter: ProductionFilter): boolean {
  if (filter === "all") return true;
  return order.isProductionComplete === (filter === "productionComplete");
}

export function filterCustomersByProduction(customers: CustomerOverdueSets[], filter: ProductionFilter): CustomerOverdueSets[] {
  if (filter === "all") return customers;
  return customers
    .map((customer) => {
      const orders = customer.orders.filter((order) => matchesProductionFilter(order, filter));
      return {
        ...customer,
        orders,
        overdueSets: orders.reduce((sum, order) => sum + order.remainingSets, 0),
        oldestDueDate: orders[0]?.dueDate ?? customer.oldestDueDate,
      };
    })
    .filter((customer) => customer.orders.length > 0)
    .sort((first, second) => second.overdueSets - first.overdueSets || (first.oldestDueDate < second.oldestDueDate ? -1 : 1));
}

/** Owner 2026-12-03: the "Customer overdue sets" production chips also filter
 *  "Upcoming due orders" — same rule per order, date groups and totals recounted. */
export function filterUpcomingByProduction(summary: UpcomingDueSummary, filter: ProductionFilter): UpcomingDueSummary {
  if (filter === "all") return summary;
  const dates = summary.dates
    .map((group) => {
      const orders = group.orders.filter((order) => matchesProductionFilter(order, filter));
      return { ...group, orders, totalOrders: orders.length, totalSets: orders.reduce((sum, order) => sum + order.remainingSets, 0) };
    })
    .filter((group) => group.orders.length > 0);
  return {
    ...summary,
    dates,
    totalSets: dates.reduce((sum, group) => sum + group.totalSets, 0),
    totalOrders: dates.reduce((sum, group) => sum + group.totalOrders, 0),
  };
}
