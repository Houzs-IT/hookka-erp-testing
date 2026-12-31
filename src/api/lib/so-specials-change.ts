// HK-0234: change the special order of one line while other lines of the order are in
// production. The Edit page rebuilds every production order, so it closes with the first
// started job card of the whole order. Here only the line's own cards count and nothing is
// rebuilt, so "Headboard Only", which changes the pieces made, is refused.
import type { D1Database } from "@cloudflare/workers-types";
import { changeSpecials, offeredSpecials, parseSavedSpecials } from "../../lib/specials-change";
import { isHeadboardOnlySpecial } from "../routes/fg-units";
import { parseCustomSpecials, type SalesOrderRow } from "../routes/sales-orders/_helpers";
import { isPieceMoved } from "./order-pieces";
import { partGone } from "./order-pieces-out";
import { deliveryNos, loadDeliveryHolds } from "./order-stock";
import { assignSourceLines, ensureProductionOrderStockLine, piecesOfLine, type OrderLineItem } from "./production-order-line";
import { soPriceEditBlock } from "./so-price-edit";
import { loadBaseModels } from "./scan-bulk";
import { coveringFabCut, isMergedFabCut } from "./sequence-lock-scope";
import { LIVE_INVOICE_SQL, liveInvoiceBinds, soHasLiveInvoice, soRepriceStatements } from "./so-price-writeback";
import { runSofaComboPass, type ComboPassItem } from "./sofa-combo-pass";
import { loadSpecialsConfig } from "./specials-config";
import { abortIf, col, num, onProductionOrder, openOrdersHolding, str, type Row } from "./work-order-tables";
import { marks } from "./sql-values";
import { freshReads } from "./worker-perf";

export interface SpecialsRequest {
  itemId: string;
  specials: string[];
  /** The new unit price the dialog showed; the save is refused if the server works out another. */
  unitPriceSen: number;
}

export function parseSpecialsRequest(body: unknown): SpecialsRequest | null {
  if (!body || typeof body !== "object") return null;
  const { itemId, specials, unitPriceSen } = body as Record<string, unknown>;
  if (typeof itemId !== "string" || !itemId || !Array.isArray(specials)) return null;
  if (!specials.every((s): s is string => typeof s === "string" && s.trim() !== "")) return null;
  if (typeof unitPriceSen !== "number" || !Number.isInteger(unitPriceSen)) return null;
  return { itemId, specials: [...new Set(specials.map((s) => s.trim()))], unitPriceSen };
}

export type SpecialsOutcome =
  | { ok: true; before: SpecialsFacts; after: SpecialsFacts; productionOrders: number }
  | { ok: false; status: 400 | 409; body: { success: false; error: string } };

export interface SpecialsFacts {
  specialOrder: string;
  unitPriceSen: number;
  totalSen: number;
}

const refuse = (status: 400 | 409, error: string): SpecialsOutcome => ({ ok: false, status, body: { success: false, error } });

/** The production orders made for one line of the order. */
function ordersOfLine(items: Row[], orders: Row[], line: OrderLineItem): Row[] {
  // One answer per production order, in the same order.
  const byNumber = assignSourceLines(
    items.map(asOrderLine),
    orders.map((o) => ({ id: str(o.id), lineNo: num(col(o, "line_no")), productCode: str(col(o, "product_code")) })),
  );
  return orders.filter((o, i) =>
    str(col(o, "product_code")) === line.productCode &&
    (num(col(o, "stock_line_no")) || num(col(o, "source_line_no")) || byNumber[i].sourceLineNo) === line.lineNo);
}

const asOrderLine = (i: Row): OrderLineItem => ({
  lineNo: num(col(i, "line_no")), productCode: str(col(i, "product_code")), quantity: num(i.quantity), itemCategory: str(col(i, "item_category")),
});

interface LineCard { id: string; poId: string; departmentCode: string; departmentName: string; status: string; wipKey: string }

const asLineCard = (c: Row): LineCard => ({
  id: str(c.id), poId: str(col(c, "production_order_id")), departmentCode: str(col(c, "department_code")),
  departmentName: str(col(c, "department_name")), status: str(c.status), wipKey: str(col(c, "wip_key")),
});

/** The job cards that make a line: its own, and the cutting card a sofa set shares. */
async function cardsOfLine(db: D1Database, so: SalesOrderRow, line: Row, poIds: string[], allCards: LineCard[]): Promise<LineCard[]> {
  const own = allCards.filter((c) => poIds.includes(c.poId));
  // Added to the order later: it was given a cutting card of its own.
  if (own.some((c) => isMergedFabCut(c) && poIds.includes(c.wipKey.split("::")[0]))) return own;
  const productCode = str(col(line, "product_code"));
  const shared = new Set(coveringFabCut(
    {
      id: poIds[0], companySOId: so.companySOId, salesOrderId: so.id, productCode,
      fabricCode: str(col(line, "fabric_code")), baseModel: (await loadBaseModels(db, poIds)).get(productCode),
    },
    allCards,
  ));
  return allCards.filter((c) => own.includes(c) || shared.has(c));
}

/** True when a combo rule prices this line as part of a set. The rule only lowers prices, so they are read as very high. */
async function soldAsSet(db: D1Database, so: SalesOrderRow, items: Row[], itemId: string): Promise<boolean> {
  const HIGH = 1e9;
  const lines: ComboPassItem[] = items.map((i) => ({
    id: str(i.id), productId: str(col(i, "product_id")), productCode: str(col(i, "product_code")), itemCategory: str(col(i, "item_category")),
    sizeCode: str(col(i, "size_code")), sizeLabel: str(col(i, "size_label")), fabricCode: str(col(i, "fabric_code")), quantity: num(i.quantity),
    basePriceSen: HIGH, divanPriceSen: 0, legPriceSen: 0, specialOrderPriceSen: 0, unitPriceSen: HIGH, lineTotalSen: HIGH,
  }));
  await runSofaComboPass(db, so.customerId, lines, [], so.companySODate ?? undefined, true);
  return lines.some((l) => l.id === itemId && l.basePriceSen !== HIGH);
}

const CHANGED_MEANWHILE = "This order was changed a moment ago. Nothing was saved. Reload and try again.";

export async function changeLineSpecials(
  db: D1Database,
  so: SalesOrderRow,
  req: SpecialsRequest,
  actor: string,
): Promise<SpecialsOutcome> {
  if (so.status !== "CONFIRMED" && so.status !== "IN_PRODUCTION") {
    return refuse(409, `This order is ${so.status}. The special order can only change here while the order is confirmed or in production.`);
  }
  if (await partGone(db, so.id, so.status)) return refuse(409, "Part of this order has already left, so the special order can't change.");
  const priceBlock = soPriceEditBlock(so.status, await soHasLiveInvoice(db, so));
  if (priceBlock) return refuse(409, priceBlock);

  await ensureProductionOrderStockLine(db);
  const fresh = freshReads(db);
  const read = async (sql: string) => (await fresh.prepare(sql).bind(so.id).all<Row>()).results ?? [];
  const items = await read("SELECT * FROM sales_order_items WHERE salesOrderId = ? ORDER BY lineNo ASC");
  const lineIndex = items.findIndex((i) => str(i.id) === req.itemId);
  if (lineIndex < 0) return refuse(400, "That line is not on this order. Reload and try again.");
  const line = items[lineIndex];

  const cfg = await loadSpecialsConfig(db, str(col(line, "item_category")) === "SOFA" ? "sofaSpecials" : "specials", so.customerId);
  const oldText = str(col(line, "special_order"));
  const offered = new Set(offeredSpecials(cfg, parseSavedSpecials(oldText, cfg).options).map((o) => o.value));
  const unknown = req.specials.find((s) => !offered.has(s));
  if (unknown) return refuse(400, `"${unknown}" is not a special order option for this line.`);

  const isServiceOrder = so.isServiceOrder === true;
  const oldSpecialSen = num(col(line, "special_order_price_sen"));
  const oldUnitSen = num(col(line, "unit_price_sen"));
  const next = changeSpecials(
    {
      specialOrder: oldText, specialOrderPriceSen: oldSpecialSen, customSpecials: parseCustomSpecials(str(col(line, "custom_specials"))),
      unitPriceSen: oldUnitSen, quantity: num(line.quantity), discountSen: num(col(line, "discount_sen")),
    },
    req.specials, cfg, isServiceOrder,
  );
  if (!next.changed) return refuse(400, "The special order is the same as before.");
  if (next.unitPriceSen !== req.unitPriceSen) return refuse(409, "The price of this line changed a moment ago. Nothing was saved. Reload and try again.");
  if (next.unitPriceSen !== oldUnitSen && (await soldAsSet(db, so, items, req.itemId))) {
    return refuse(409, "This line is part of a sofa set sold at one agreed price, so an option that changes the price can't change here.");
  }
  // It decides which pieces are made, so it needs new job cards.
  if (isHeadboardOnlySpecial(oldText) !== isHeadboardOnlySpecial(next.specialOrder)) {
    return refuse(409, "\"Headboard Only\" changes which pieces are made, so it can't change once the order is in production.");
  }

  const orders = await read("SELECT * FROM production_orders WHERE salesOrderId = ? AND status <> 'CANCELLED'");
  const wanted = asOrderLine(line);
  const own = ordersOfLine(items, orders, wanted);
  if (own.length !== piecesOfLine(wanted)) {
    return refuse(409, "The production orders of this line could not be matched to it. Please contact the system admin.");
  }
  const poIds = own.map((o) => str(o.id));
  if (own.some((o) => str(o.status) === "COMPLETED")) return refuse(409, "This line is already made, so its special order can't change.");

  const allCards = (await read(
    "SELECT jc.* FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId WHERE po.salesOrderId = ? AND po.status <> 'CANCELLED'",
  )).map(asLineCard);
  const cards = await cardsOfLine(db, so, line, poIds, allCards);
  const started = cards.find((c) => !["WAITING", "CANCELLED"].includes(c.status));
  if (started) {
    const dept = started.departmentName || started.departmentCode || "A department";
    return refuse(409, `${dept} has already started on this line, so its special order can't change.`);
  }
  if (cards.length === 0) return refuse(409, "This line has no job cards. Please contact the system admin.");
  const cardIds = cards.map((c) => c.id);
  const held = await openOrdersHolding(db, { jobCardIds: cardIds });
  if (held.length > 0) return { ok: false, status: 409, body: onProductionOrder(held) };

  const onDelivery = await loadDeliveryHolds(fresh, poIds);
  if (onDelivery.size > 0) return refuse(409, `This line is already on delivery order ${deliveryNos(onDelivery)}, so its special order can't change.`);

  const now = new Date().toISOString();
  const linesSen = items.reduce((sum, i) => sum + num(col(i, "line_total_sen")), 0);
  const totalSen = linesSen - num(col(line, "line_total_sen")) + next.lineTotalSen;
  const repriced = next.unitPriceSen === oldUnitSen ? [] : [{
    id: req.itemId, lineIndex, basePriceSen: num(col(line, "base_price_sen")),
    unitPriceSen: next.unitPriceSen, lineTotalSen: next.lineTotalSen, oldUnitPriceSen: oldUnitSen,
  }];
  const changedMeanwhile: [condition: string, binds: unknown[]][] = [
    ["NOT EXISTS (SELECT 1 FROM sales_orders WHERE id = ? AND status = ?)", [so.id, so.status]],
    [
      "NOT EXISTS (SELECT 1 FROM sales_order_items WHERE id = ? AND COALESCE(special_order, '') = ? AND COALESCE(special_order_price_sen, 0) = ? AND unit_price_sen = ?)",
      [req.itemId, oldText, oldSpecialSen, oldUnitSen],
    ],
    ["(SELECT COALESCE(SUM(line_total_sen), 0) FROM sales_order_items WHERE sales_order_id = ?) <> ?", [so.id, linesSen]],
    [`(SELECT COUNT(*) FROM job_cards WHERE id IN (${marks(cardIds)}) AND status IN ('WAITING', 'CANCELLED')) <> ?`, [...cardIds, cardIds.length]],
    [
      `EXISTS (SELECT 1 FROM delivery_order_items i JOIN delivery_orders d ON d.id = i.delivery_order_id
                WHERE d.status <> 'CANCELLED' AND i.production_order_id IN (${marks(poIds)}))`,
      poIds,
    ],
    [`EXISTS (${LIVE_INVOICE_SQL})`, liveInvoiceBinds(so)],
    [
      `EXISTS (SELECT 1 FROM work_order_cards w JOIN work_orders o ON o.id = w.work_order_id
                WHERE w.active = 1 AND o.cancelled_at IS NULL AND w.job_card_id IN (${marks(cardIds)}))`,
      cardIds,
    ],
  ];
  try {
    await db.batch([
      // Lock the order and its cards first, so the checks below see any save or scan that got in before.
      db.prepare("UPDATE sales_orders SET updated_at = ? WHERE id = ?").bind(now, so.id),
      db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${marks(cardIds)})`).bind(...cardIds),
      // One statement: each one more keeps the cards locked for longer.
      abortIf(db, changedMeanwhile.map(([condition]) => `(${condition})`).join(" OR "), changedMeanwhile.flatMap(([, binds]) => binds)),
      db.prepare("UPDATE sales_order_items SET special_order = ?, special_order_price_sen = ? WHERE id = ?")
        .bind(next.specialOrder, next.specialOrderPriceSen, req.itemId),
      ...soRepriceStatements(db, so, repriced, totalSen, "Special order changed after production start", actor, now),
      db.prepare(`UPDATE production_orders SET special_order = ?, updated_at = ? WHERE id IN (${marks(poIds)})`).bind(next.specialOrder, now, ...poIds),
    ]);
  } catch (e) {
    if (isPieceMoved(e)) return refuse(409, CHANGED_MEANWHILE);
    throw e;
  }
  return {
    ok: true,
    before: { specialOrder: oldText, unitPriceSen: oldUnitSen, totalSen: num(so.totalSen) },
    after: { specialOrder: next.specialOrder, unitPriceSen: next.unitPriceSen, totalSen },
    productionOrders: poIds.length,
  };
}
