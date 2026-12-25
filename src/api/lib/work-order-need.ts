// ---------------------------------------------------------------------------
// work-order-need — what each department still has to make for the orders:
//
//   need  -  stock that fits  -  already on a production order  =  to make
//
// Everything is read off the open job cards. Stock and extra pieces on order
// are given out in due-date order by the SAME rule the system uses when it
// really gives them (allocateSpareToOrder): a part somebody has started, sent
// or put on a production order takes no stock. So "to make" is what nobody is
// making and nothing will cover, even where the plain subtraction says less.
// ---------------------------------------------------------------------------
import { HARD_DEPTS, STOCK_DEPTS } from "../../lib/work-order-code";
import type { WorkOrderNeedRow } from "../../lib/work-order-types";
import { freshReads } from "./db-reads";
import { orderPartOf, loadProductModels } from "./order-part";
import {
  cardsCoveredBy, isSoloBedModel, normalizeSpecial, partFromWipKey, spareFits,
  type CardPart, type SpareSpec,
} from "./spare-wip";
import { fabCutFor, loadSpareRows } from "./spare-wip-store";
import { filterJcsForCompletionGate } from "./wip-expected";
import { isOldStockOrder } from "./work-order-stock";
import { col, ensureWorkOrderTables, loadPartStockOrderIds, num, str, type Row } from "./work-order-tables";

export type NeedCard = {
  id: string; poId: string; departmentCode: string; sequence: number; status: string;
  wipKey: string; wipLabel: string; wipType: string; branchKey: string; qty: number; sent: boolean;
};
export type NeedOrder = {
  id: string; row: Row; poNo: string; customer: string; due: string; soId: string;
  model: string; category: string; fabric: string;
  /** An extra piece of a production order: served after the customers. */
  isExtra: boolean;
  /** Stock is never used on service, repair and consignment orders. */
  takesStock: boolean;
};
export type LineKind = {
  key: string; wipCode: string; category: string; model: string; partName: string;
  sizeLabel: string; fabricCode: string; special: string;
};
export type OpenCard = { card: NeedCard; order: NeedOrder; covered: boolean };
export type NeedGroup = { row: WorkOrderNeedRow; kind: LineKind; open: OpenCard[]; sample: { card: NeedCard; order: NeedOrder } };

/** Upholstery, Packing and the fabric steps belong to their order, so their
 *  lines are told apart by fabric even when the piece's code is the same. */
const isTied = (dept: string): boolean =>
  !(STOCK_DEPTS as readonly string[]).includes(dept) || (HARD_DEPTS as readonly string[]).includes(dept);

/** What kind of piece this is: two cards with one key are the same work. */
export function lineKind(p: {
  dept: string; label: string; category: string; model: string; part: CardPart | null; wipType: string;
  special: string; fabric: string; sizeLabel: string; productCode: string;
}): LineKind {
  const tied = isTied(p.dept);
  // A divan's code names no model: the same divan is made for every model.
  const shared = !tied && p.part?.wipType === "DIVAN" && !isSoloBedModel(p.model);
  const special = normalizeSpecial(p.special);
  const wipCode = p.label || p.productCode;
  // A sofa arm is the same for every seat size; only sized codes name one.
  const showsSize = p.category !== "SOFA" || tied || wipCode.split(/\s+/).includes(p.sizeLabel);
  const showsFabric = tied || (p.fabric !== "" && wipCode.includes(p.fabric));
  return {
    key: [
      p.dept, p.category, shared ? "*" : p.model, p.part?.wipType ?? p.wipType, p.part?.partName ?? "",
      wipCode, special, tied ? `${p.fabric}|${p.sizeLabel}` : "",
    ].join("|"),
    wipCode,
    category: p.category,
    model: shared ? "" : p.model,
    partName: p.part?.partName ?? "",
    sizeLabel: showsSize ? p.sizeLabel : "",
    fabricCode: showsFabric ? p.fabric : "",
    special,
  };
}

export const kindOfCard = (card: NeedCard, order: NeedOrder): LineKind =>
  lineKind({
    dept: card.departmentCode, label: card.wipLabel, category: order.category, model: order.model,
    part: partFromWipKey(card.wipKey, order.model), wipType: card.wipType,
    special: str(col(order.row, "special_order")), fabric: order.fabric,
    sizeLabel: str(col(order.row, "size_label")), productCode: str(col(order.row, "product_code")),
  });

export function toNeedOrder(po: Row, models: Map<string, string>, isExtra: boolean, isService: boolean): NeedOrder {
  const code = str(col(po, "product_code"));
  return {
    id: str(po.id), row: po, poNo: str(col(po, "po_no")), customer: str(col(po, "customer_name")),
    due: str(col(po, "target_end_date")).slice(0, 10), soId: str(col(po, "sales_order_id")),
    model: models.get(code) ?? code, category: str(col(po, "item_category")).toUpperCase(),
    fabric: str(col(po, "fabric_code")), isExtra,
    takesStock: !isService && !str(col(po, "consignment_order_id")) && !str(po.repairScope ?? po.repairscope),
  };
}

export const NEED_CARD_COLUMNS = `jc.id, jc.production_order_id, jc.department_code, jc.sequence, jc.status,
  jc.wip_key, jc.wip_label, jc.wip_type, jc.wip_qty, jc.branch_key, jc.distributed_at`;
export const toNeedCard = (r: Row, poQuantity: unknown): NeedCard => ({
  id: str(r.id), poId: str(col(r, "production_order_id")), departmentCode: str(col(r, "department_code")).toUpperCase(),
  sequence: num(r.sequence), status: str(r.status).toUpperCase(), wipKey: str(col(r, "wip_key")),
  wipLabel: str(col(r, "wip_label")).trim(), wipType: str(col(r, "wip_type")).toUpperCase(),
  branchKey: str(col(r, "branch_key")), sent: str(col(r, "distributed_at")) !== "",
  qty: num(col(r, "wip_qty")) || num(poQuantity) || 1,
});

/** Earliest delivery first; no date last; customers before extra pieces. */
export const byDue = (a: NeedOrder, b: NeedOrder): number =>
  Number(a.isExtra) - Number(b.isExtra) ||
  (a.due || "9999").localeCompare(b.due || "9999") ||
  a.poNo.localeCompare(b.poNo);

const DONE = new Set(["COMPLETED", "TRANSFERRED"]);
const GONE = new Set([...DONE, "CANCELLED"]);

export async function loadNeed(rawDb: D1Database, orgId: string): Promise<Map<string, NeedGroup>> {
  const db = freshReads(rawDb);
  await ensureWorkOrderTables(db);
  const [poRes, cardRes, soRes, onRes, models, partStock, spares] = await Promise.all([
    db.prepare("SELECT * FROM production_orders WHERE status IN ('PENDING', 'IN_PROGRESS')").all<Row>(),
    db
      .prepare(
        `SELECT ${NEED_CARD_COLUMNS} FROM job_cards jc
           JOIN production_orders po ON po.id = jc.production_order_id
          WHERE po.status IN ('PENDING', 'IN_PROGRESS')`,
      )
      .all<Row>(),
    db
      .prepare(
        `SELECT so.id, so.status, so.is_service_order, so.customer_delivery_date FROM sales_orders so
          WHERE so.id IN (SELECT po.sales_order_id FROM production_orders po WHERE po.status IN ('PENDING', 'IN_PROGRESS'))`,
      )
      .all<Row>(),
    db
      .prepare(
        `SELECT w.job_card_id, w.is_stock, w.qty, l.spec_json, jc.status AS card_status, po.status AS po_status
           FROM work_order_cards w
           JOIN work_order_lines l ON l.work_order_id = w.work_order_id AND l.line_no = w.line_no
           JOIN job_cards jc ON jc.id = w.job_card_id
           JOIN production_orders po ON po.id = w.production_order_id
          WHERE w.active = 1`,
      )
      .all<Row>(),
    loadProductModels(db, orgId),
    loadPartStockOrderIds(db),
    loadSpareRows(db, orgId, { withStockOnly: true }),
  ]);

  const sos = new Map((soRes.results ?? []).map((r) => [str(r.id), r]));
  const orders = new Map<string, NeedOrder>();
  for (const po of poRes.results ?? []) {
    const extra = partStock.has(str(po.id));
    if (isOldStockOrder(po, extra)) continue;
    const so = sos.get(str(col(po, "sales_order_id")));
    if (so && ["CANCELLED", "ON_HOLD"].includes(str(so.status))) continue;
    const service = so ? col(so, "is_service_order") : null;
    orders.set(str(po.id), toNeedOrder(po, models, extra, service === true || num(service) === 1));
  }
  const cardsOf = new Map<string, NeedCard[]>();
  for (const r of cardRes.results ?? []) {
    const order = orders.get(str(col(r, "production_order_id")));
    if (!order) continue;
    const list = cardsOf.get(order.id);
    const card = toNeedCard(r, order.row.quantity);
    if (list) list.push(card);
    else cardsOf.set(order.id, [card]);
  }
  // The divan of a headboard-only order is never made.
  for (const [id, list] of cardsOf) {
    const { row, category } = orders.get(id)!;
    cardsOf.set(id, filterJcsForCompletionGate({ itemCategory: category, specialOrder: str(col(row, "special_order")) }, list));
  }

  const held = new Set<string>();
  const extraCards = new Set<string>();
  type Supply = { spec: SpareSpec; qty: number; kind: "stock" | "order" };
  const supplies: Supply[] = spares.map((s) => ({ spec: s, qty: s.qty, kind: "stock" }));
  for (const r of onRes.results ?? []) {
    const id = str(col(r, "job_card_id"));
    held.add(id);
    if (num(col(r, "is_stock")) !== 1) continue;
    extraCards.add(id);
    if (GONE.has(str(col(r, "card_status"))) || !["PENDING", "IN_PROGRESS"].includes(str(col(r, "po_status")))) continue;
    supplies.push({ spec: JSON.parse(str(col(r, "spec_json"))) as SpareSpec, qty: num(r.qty), kind: "order" });
  }

  // --- who would get which piece ----------------------------------------------
  const sorted = [...orders.values()].sort(byDue);
  const coveredBy = new Map<string, "stock" | "order">();
  const onFloor = (c: NeedCard) => c.sent || held.has(c.id);
  const usable = supplies.filter((s) => s.spec.autoMatch);
  if (usable.length > 0) {
    const bySo = new Map<string, NeedOrder[]>();
    for (const o of sorted) bySo.set(o.soId, [...(bySo.get(o.soId) ?? []), o]);
    for (const order of sorted) {
      if (!order.takesStock) continue;
      const own = cardsOf.get(order.id) ?? [];
      const set = order.category !== "SOFA" ? own
        : (bySo.get(order.soId) ?? []).filter((o) => o.fabric === order.fabric).flatMap((o) => cardsOf.get(o.id) ?? []);
      for (const wipKey of new Set(own.map((c) => c.wipKey))) {
        const part = partFromWipKey(wipKey, order.model);
        const cards = own.filter((c) => c.wipKey === wipKey);
        if (!part || cards.some((c) => c.status !== "WAITING")) continue;
        const targets = cards
          .map((card) => ({ card, covered: cardsCoveredBy(card, cards) }))
          .sort((a, b) => b.covered.length - a.covered.length || b.card.sequence - a.card.sequence);
        for (const { card, covered } of targets) {
          if (covered.some((c) => coveredBy.has(c.id))) continue;
          const want = orderPartOf(order.row, part, order.model, card.departmentCode);
          const from = usable.find((s) => s.qty >= card.qty && spareFits(s.spec, want));
          if (!from) continue;
          const cut = fabCutFor(covered, own, set);
          if (cut === "SHARED") continue;
          const finish = cut ? [...covered, cut] : covered;
          if (finish.some((c) => onFloor(c) || c.status !== "WAITING")) continue;
          from.qty -= card.qty;
          for (const c of finish) coveredBy.set(c.id, from.kind);
        }
      }
    }
  }

  // --- the rows ----------------------------------------------------------------
  const groups = new Map<string, NeedGroup>();
  for (const order of sorted) {
    for (const card of cardsOf.get(order.id) ?? []) {
      if (GONE.has(card.status) || extraCards.has(card.id)) continue;
      const kind = kindOfCard(card, order);
      let g = groups.get(kind.key);
      if (!g) {
        g = {
          kind, open: [], sample: { card, order },
          row: {
            key: kind.key, wipCode: kind.wipCode, category: kind.category, model: kind.model, partName: kind.partName,
            sizeLabel: kind.sizeLabel, fabricCode: kind.fabricCode, special: kind.special, needQty: 0, stockQty: 0, onOrderQty: 0,
            toMakeQty: 0, firstDue: null, firstDelivery: null, orders: [],
          },
        };
        groups.set(kind.key, g);
      }
      const { row } = g;
      const state = held.has(card.id) ? "ON_ORDER" : card.sent || card.status !== "WAITING" ? "SENT" : "OPEN";
      const cover = state === "OPEN" ? coveredBy.get(card.id) : undefined;
      row.needQty += card.qty;
      if (state !== "OPEN" || cover === "order") row.onOrderQty += card.qty;
      else if (cover === "stock") row.stockQty += card.qty;
      else row.toMakeQty += card.qty;
      if (order.due && (!row.firstDue || order.due < row.firstDue)) row.firstDue = order.due;
      const wanted = str(col(sos.get(order.soId) ?? {}, "customer_delivery_date")).slice(0, 10);
      if (wanted && (!row.firstDelivery || wanted < row.firstDelivery)) row.firstDelivery = wanted;
      row.orders.push({
        jobCardId: card.id, poNo: order.poNo, customer: order.customer, due: order.due || null, qty: card.qty, status: state, covered: !!cover,
      });
      if (state === "OPEN") g.open.push({ card, order, covered: !!cover });
    }
  }
  // Cards nothing will cover come first when pieces are ordered.
  for (const g of groups.values()) g.open.sort((a, b) => Number(a.covered) - Number(b.covered) || byDue(a.order, b.order));

  // What is left over still shows on the first line it fits.
  const list = [...groups.values()];
  for (const s of usable) {
    if (s.qty <= 0) continue;
    const g = list.find(({ sample: { card, order } }) => {
      if (card.departmentCode !== s.spec.deptCode) return false;
      const part = partFromWipKey(card.wipKey, order.model);
      return !!part && !!spareFits(s.spec, orderPartOf(order.row, part, order.model, card.departmentCode));
    });
    if (g) g.row[s.kind === "stock" ? "stockQty" : "onOrderQty"] += s.qty;
  }
  return groups;
}
