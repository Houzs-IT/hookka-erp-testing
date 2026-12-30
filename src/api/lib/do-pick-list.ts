// ---------------------------------------------------------------------------
// do-pick-list — the short rows behind every "choose a delivery order" list
// (GET /api/delivery-orders?fields=pick).
//
// Those dialogs show a number and a customer, and used to download every
// delivery order ever made with all its lines to do it.
//
//   for=invoice       what POST /api/invoices accepts (isInvoiceableDo)
//   for=return        goods the customer has: DELIVERED or INVOICED
//   for=search        the phone's Search All: every one, with the text it matches
//   salesOrderId=<id> every delivery order that carries this order's goods, in
//                     any status, so the page can say which step is missing
//
// The caller checks delivery-orders:read and passes its customer scope in.
// ---------------------------------------------------------------------------
import { INVOICEABLE_DO_STATUS, isInvoiceableDo } from "../../lib/invoiceable-do";
import { markNothingToInvoice } from "./do-all-returned";

type Row = Record<string, unknown>;
type Scope = { clause: string; binds: string[] };
export type DoPickFor = "invoice" | "return" | "search";

const STATUSES: Record<DoPickFor, string[]> = {
  invoice: [INVOICEABLE_DO_STATUS],
  return: ["DELIVERED", "INVOICED"],
  search: [],
};
export const isDoPickFor = (v: string | undefined): v is DoPickFor =>
  v !== undefined && Object.hasOwn(STATUSES, v);

const BASE = "id, doNo, customerId, customerName, status, delivery_incomplete";
const SEARCH_TEXT = [
  "companySO", "companySOId", "customerPOId", "customerSO", "customerSOId", "reference",
  "customerState", "hubName", "vehicleNo", "driverName",
  "dispatchedAt", "deliveredAt", "deliveryDate", "hookkaExpectedDD",
];

// customerId stays on the row: the customer lock on the answer reads it.
const pickRow = (r: Row) => ({
  id: String(r.id ?? ""),
  doNo: String(r.doNo ?? r.do_no ?? ""),
  customerId: String(r.customerId ?? r.customer_id ?? ""),
  customerName: String(r.customerName ?? r.customer_name ?? ""),
  status: String(r.status ?? ""),
  deliveryIncomplete: !!Number(r.deliveryIncomplete ?? r.delivery_incomplete ?? 0),
});

export async function loadDoPickList(
  db: D1Database,
  orgId: string,
  scope: Scope,
  pickFor: DoPickFor,
) {
  const statuses = STATUSES[pickFor];
  const res = await db
    .prepare(
      `SELECT ${BASE}${pickFor === "search" ? `, ${SEARCH_TEXT.join(", ")}` : ""}
         FROM delivery_orders
        WHERE orgId = ?${statuses.length ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : ""}${
          scope.clause ? ` AND ${scope.clause}` : ""
        }
        ORDER BY created_at DESC, id DESC`,
    )
    .bind(orgId, ...statuses, ...scope.binds)
    .all<Row>();
  const rows = res.results ?? [];
  if (pickFor === "search") {
    return rows.map((r) => ({
      ...pickRow(r),
      // Blanks are left out: most of these are empty on most rows.
      ...Object.fromEntries(SEARCH_TEXT.filter((k) => r[k]).map((k) => [k, r[k]])),
    }));
  }
  const picked = rows.map(pickRow);
  if (pickFor !== "invoice") return picked;
  await markNothingToInvoice(db, picked);
  return picked.filter(isInvoiceableDo);
}

/**
 * Every delivery order that carries this sales order's goods. A delivery order
 * shared by several orders has no salesOrderId of its own, so its lines are
 * read too: by production order, and by the order number on the line.
 */
export async function loadDoPickListForSo(
  db: D1Database,
  orgId: string,
  scope: Scope,
  salesOrderId: string,
) {
  const so = await db
    .prepare("SELECT companySOId FROM sales_orders WHERE id = ? AND orgId = ?")
    .bind(salesOrderId, orgId)
    .first<Row>();
  if (!so) return [];
  // null matches nothing; "" would match every line without an order number.
  const soNo = String(so.companySOId ?? so.company_so_id ?? "") || null;
  const res = await db
    .prepare(
      `SELECT ${BASE}
         FROM delivery_orders
        WHERE orgId = ?
          AND (salesOrderId = ?
            OR id IN (SELECT di.deliveryOrderId
                        FROM delivery_order_items di
                        JOIN production_orders po ON po.id = di.productionOrderId
                       WHERE po.salesOrderId = ?)
            OR id IN (SELECT di.deliveryOrderId
                        FROM delivery_order_items di
                       WHERE di.salesOrderNo = ?))${scope.clause ? ` AND ${scope.clause}` : ""}
        ORDER BY created_at DESC, id DESC`,
    )
    .bind(orgId, salesOrderId, salesOrderId, soNo, ...scope.binds)
    .all<Row>();
  const picked = (res.results ?? []).map(pickRow);
  if (picked.length === 0) return [];
  await markNothingToInvoice(db, picked);

  const lines = await db
    .prepare(
      `SELECT deliveryOrderId, salesOrderNo
         FROM delivery_order_items
        WHERE orgId = ? AND deliveryOrderId IN (${picked.map(() => "?").join(", ")})`,
    )
    .bind(orgId, ...picked.map((d) => d.id))
    .all<Row>();
  return picked.map((d) => {
    const mine = (lines.results ?? []).filter(
      (l) => (l.deliveryOrderId ?? l.delivery_order_id) === d.id,
    );
    const orders = mine.map((l) => String(l.salesOrderNo ?? l.sales_order_no ?? ""));
    return {
      ...d,
      lineCount: mine.length,
      salesOrderNos: [...new Set(orders)].filter(Boolean).sort(),
    };
  });
}
