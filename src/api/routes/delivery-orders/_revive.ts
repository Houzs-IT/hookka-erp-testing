// ---------------------------------------------------------------------------
// _revive.ts — may a CANCELLED delivery order still go to the customer it is
// addressed to? POST /api/delivery-orders/:id/revive asks before the flip.
//
// While a DO lies cancelled nothing keeps it in step with its orders: changing
// a sales order's customer or branch updates DRAFT delivery orders only, and a
// stock piece released by a cancelled order can be given to another customer
// (stock-allocations.ts) under the same production order id. The auto invoice
// bills the DO's OWN customer, so a stale header would charge the wrong one.
//
// Returns the reason in plain words, or null when nothing changed. Pass a
// freshReads handle: the answer must not come from the query cache.
// ---------------------------------------------------------------------------
import { loadServiceOrderHubMeta } from "./_helpers";

export type RevivableDo = {
  id: string;
  salesOrderId: string | null;
  customerId: string | null;
  customerName: string | null;
  hubId: string | null;
  hubName: string | null;
};

type Line = { productionOrderId: string | null; poNo: string | null; salesOrderNo: string | null };
type PoRow = {
  id: string;
  poNo: string | null;
  status: string | null;
  salesOrderId: string | null;
  salesOrderNo: string | null;
  companySOId: string | null;
  consignmentOrderId: string | null;
  serviceOrderId: string | null;
};
type SoRow = {
  id: string;
  companySOId: string | null;
  status: string | null;
  customerId: string | null;
  customerName: string | null;
  hubId: string | null;
  hubName: string | null;
  isStock: boolean | number | null;
};

const NEW_DO = "Create a new delivery order instead.";
const uniq = (list: (string | null | undefined)[]): string[] => [
  ...new Set(list.filter((x): x is string => !!x)),
];

export async function findReviveRefusal(db: D1Database, doRow: RevivableDo): Promise<string | null> {
  const inList = async <T>(select: string, ids: string[]): Promise<T[]> =>
    ids.length === 0
      ? []
      : ((await db.prepare(`${select} (${ids.map(() => "?").join(",")})`).bind(...ids).all<T>()).results ?? []);

  const lines = await inList<Line>(
    "SELECT productionOrderId, poNo, salesOrderNo FROM delivery_order_items WHERE deliveryOrderId IN",
    [doRow.id],
  );
  const pos = new Map(
    (
      await inList<PoRow>(
        `SELECT id, poNo, status, salesOrderId, salesOrderNo, companySOId, consignmentOrderId, serviceOrderId
           FROM production_orders WHERE id IN`,
        uniq(lines.map((l) => l.productionOrderId)),
      )
    ).map((p) => [p.id, p]),
  );
  const sos = new Map(
    (
      await inList<SoRow>(
        `SELECT id, companySOId, status, customerId, customerName, hubId, hubName, isStock
           FROM sales_orders WHERE id IN`,
        uniq([doRow.salesOrderId, ...[...pos.values()].map((p) => p.salesOrderId)]),
      )
    ).map((s) => [s.id, s]),
  );

  for (const so of sos.values()) {
    if (so.status === "CANCELLED") {
      return `sales order ${so.companySOId || so.id} is cancelled. Bring the sales order back first, or leave this delivery order cancelled.`;
    }
  }

  for (const line of lines) {
    if (!line.productionOrderId) continue;
    const po = pos.get(line.productionOrderId);
    const poNo = po?.poNo || line.poNo || "on one of its lines";
    if (!po) return `production order ${poNo} no longer exists. ${NEW_DO}`;
    if (po.status === "CANCELLED") return `production order ${poNo} is cancelled. ${NEW_DO}`;
    if (po.consignmentOrderId) {
      return `production order ${poNo} now belongs to a consignment order, which goes out on a consignment note.`;
    }
    const so = po.salesOrderId ? sos.get(po.salesOrderId) : undefined;
    if (so?.isStock) {
      return `production order ${poNo} went back to stock and no longer belongs to a customer's order. ${NEW_DO}`;
    }
    const ownerNos = uniq([so?.companySOId, po.companySOId, po.salesOrderNo]);
    if (line.salesOrderNo && ownerNos.length > 0 && !ownerNos.includes(line.salesOrderNo)) {
      return `production order ${poNo} now belongs to sales order ${ownerNos[0]}, not ${line.salesOrderNo}. ${NEW_DO}`;
    }
  }

  const services = await loadServiceOrderHubMeta(db, uniq([...pos.values()].map((p) => p.serviceOrderId)));
  const owners = [
    ...[...sos.values()].map((so) => ({ ...so, order: `sales order ${so.companySOId || so.id}` })),
    ...[...services.values()].map((m) => ({ ...m, hubName: null, order: "its service order" })),
  ];
  for (const o of owners) {
    if (o.customerId && doRow.customerId && o.customerId !== doRow.customerId) {
      return `it is addressed to ${doRow.customerName || "another customer"}, but ${o.order} is now for ${o.customerName || "a different customer"}. ${NEW_DO}`;
    }
  }
  for (const o of owners) {
    if (o.hubId && doRow.hubId && o.hubId !== doRow.hubId) {
      return `it is addressed to the branch ${doRow.hubName || "chosen before"}, but ${o.order} now goes to ${o.hubName || "a different branch"}. ${NEW_DO}`;
    }
  }
  return null;
}
