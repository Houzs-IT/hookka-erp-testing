// A sofa with its accessories, and the pillows of an order without a sofa, go on a delivery order
// only when every piece is ready (owner 2026-12-29). The Delivery page does not let an incomplete
// set through; this is the same rule for every other way in: Add Items, the phone, the delivery
// agent, an import, the AI connector.
import { isPillow, setFigures, type PipelineJobCard, type PipelinePO } from "../../lib/delivery-pipeline";
import { marks } from "./sql-values";

type Row = Record<string, unknown>;
type Piece = PipelinePO & { poNo: string; orderNo: string };

const col = (r: Row, camel: string, snake: string) => r[camel] ?? r[snake];
const text = (v: unknown) => (v == null ? "" : String(v));

/** Why these production orders may not go on a DO yet, or null. `doId`: the DO being edited or
 *  brought back; what it already carries was let on before and is not asked about again. */
export async function refuseIncompleteSets(db: D1Database, poIds: string[], doId: string | null): Promise<string | null> {
  const old = doId
    ? await db.prepare("SELECT productionOrderId FROM delivery_order_items WHERE deliveryOrderId = ?").bind(doId).all<Row>()
    : null;
  const already = new Set((old?.results ?? []).map((r) => text(col(r, "productionOrderId", "production_order_id"))));
  const added = poIds.filter((id) => !already.has(id));
  if (added.length === 0) return null;

  const res = await db
    .prepare(
      `SELECT po.* FROM production_orders po
        WHERE po.salesOrderId IN (SELECT salesOrderId FROM production_orders WHERE id IN (${marks(added)}) AND salesOrderId <> '')`,
    )
    .bind(...added)
    .all<Row>();
  const pieces = (res.results ?? []).map((r): Piece => ({
    id: text(r.id),
    poNo: text(col(r, "poNo", "po_no")),
    orderNo: text(col(r, "companySOId", "company_so_id") ?? col(r, "salesOrderNo", "sales_order_no")),
    status: text(r.status),
    consignmentOrderId: text(col(r, "consignmentOrderId", "consignment_order_id")),
    isStock: Boolean(col(r, "isStock", "is_stock")),
    stockOriginSoId: text(col(r, "stockOriginSoId", "stock_origin_so_id")) || null,
    salesOrderId: text(col(r, "salesOrderId", "sales_order_id")),
    itemCategory: text(col(r, "itemCategory", "item_category")),
    productCode: text(col(r, "productCode", "product_code")),
    productName: text(col(r, "productName", "product_name")),
    specialOrder: text(col(r, "specialOrder", "special_order")),
    repairScope: text(col(r, "repairScope", "repair_scope")) || null,
    jobCards: [],
  }));
  const addedIds = new Set(added);
  const inSet = (p: Piece) => ["SOFA", "ACCESSORY"].includes(p.itemCategory!.toUpperCase()) || isPillow(p);
  if (!pieces.some((p) => addedIds.has(p.id) && inSet(p))) return null; // beds ship one by one

  const byId = new Map(pieces.map((p) => [p.id, p]));
  const ids = [...byId.keys()];
  const [cards, others] = await Promise.all([
    db
      .prepare(`SELECT productionOrderId, departmentCode, status, wipType FROM job_cards WHERE productionOrderId IN (${marks(ids)})`)
      .bind(...ids)
      .all<Row>(),
    db
      .prepare(
        `SELECT di.productionOrderId FROM delivery_order_items di JOIN delivery_orders d ON d.id = di.deliveryOrderId
          WHERE di.productionOrderId IN (${marks(ids)}) AND d.status <> 'CANCELLED' AND d.id <> ?`,
      )
      .bind(...ids, doId ?? "")
      .all<Row>(),
  ]);
  for (const c of cards.results ?? []) {
    byId.get(text(col(c, "productionOrderId", "production_order_id")))?.jobCards!.push({
      departmentCode: text(col(c, "departmentCode", "department_code")),
      status: text(c.status),
      wipType: text(col(c, "wipType", "wip_type")),
    } satisfies PipelineJobCard);
  }
  const elsewhere = new Set((others.results ?? []).map((r) => text(col(r, "productionOrderId", "production_order_id"))));
  const figure = setFigures(pieces, elsewhere);
  const waiting = new Map<string, string>();
  for (const id of added) {
    const p = byId.get(id);
    if (!p) continue;
    const f = figure(p);
    if (f.waits && f.ready < f.total) {
      waiting.set(p.salesOrderId!, `${p.orderNo || p.poNo} is ${f.ready}/${f.total} ready, still in production: ${f.pending.join("; ")}`);
    }
  }
  if (waiting.size === 0) return null;
  return `A set goes on a delivery order only when every piece is ready. ${[...waiting.values()].join(". ")}.`;
}
