// ---------------------------------------------------------------------------
// production-revenue.ts — "Production Revenue": a production order's selling
// value, booked the day its LAST upholstery piece completes.
//
// One loader for the two screens that print it — Employees › Labor Cost vs
// Revenue (GET /api/working-hour-entries/production-revenue, "Total Revenue")
// and the finance dashboard's Cost Structure + salary cards (owner 2026-10-12
// 「把这个 total revenue 放在 revenue 下面，显示 production revenue」) — so the
// two can never print different figures for the same month.
//
// Recognition is per PRODUCTION ORDER, not per job card: a PO can spawn several
// upholstery pieces (HB, Divan, Cushion, …), each its own UPHOLSTERY job card.
// The PO books once, on the date its last piece finished, and only when every
// one of its upholstery cards is COMPLETED or TRANSFERRED with a completedDate.
//
// Bucketing one wide window by recognition month equals asking month by month
// (a PO's recognition date is unique): measured on production 2026-10-12, May–
// October 2026 agree to the sen both ways.
// ---------------------------------------------------------------------------
import type { Env } from "../worker";
import { timedFn } from "./step-timing";
import { ensureInvoicePoLinkColumn } from "./invoice-po-link";
import { ensureInvoiceSoItemLinkColumn } from "./invoice-so-item-link";
import { ensureProductionOrderSourceLine, PRODUCTION_ORDER_LINE_SQL } from "./production-order-line";
import { selfApplyForRead } from "./self-apply";

// ONE RULE (owner 2026-11-20 「帮我统一全套系统的 这类型算法」): this is
// Department Revenue's rule (dept-revenue.ts loadDeptRevenue) for UPHOLSTERY,
// including its COMBINED-card step — a PO with no Upholstery card of its own is
// finished when the combined Upholstery card(s) of the same order + category
// are all done (label joins pieces with '+', or the card's qty is above its own
// PO's). Before, this CTE skipped that step, so the chart's "All" line, Labour
// Cost, Finance, Board Report and Lim's daily page could read below the
// Department Revenue Upholstery row. No HAVING here either: see DEPT_DONE_CTES.
const finishedCte = (since: boolean) => `per_po AS (
         SELECT own.productionOrderId, own.unit_completed_at
           FROM (
             SELECT productionOrderId,
                    CASE WHEN SUM(CASE WHEN status IN ('COMPLETED','TRANSFERRED')
                                            AND completedDate IS NOT NULL
                                       THEN 1 ELSE 0 END) = COUNT(*)
                         THEN MAX(completedDate) END AS unit_completed_at
               FROM ${since ? "upholstery_since" : `job_cards
              WHERE departmentCode = 'UPHOLSTERY'`}
              GROUP BY productionOrderId
           ) own
          WHERE own.unit_completed_at IS NOT NULL
         UNION ALL
         SELECT spo.id AS productionOrderId, od.done_at AS unit_completed_at
           FROM production_orders spo
           JOIN (
             SELECT COALESCE(cpo.salesOrderId, cpo.consignmentOrderId) AS order_id,
                    cpo.itemCategory AS category,
                    CASE WHEN SUM(CASE WHEN cj.wipLabel LIKE '%+%' OR cj.wipQty > cpo.quantity THEN 1 ELSE 0 END) > 0
                          AND SUM(CASE WHEN cj.status IN ('COMPLETED','TRANSFERRED')
                                            AND cj.completedDate IS NOT NULL
                                       THEN 1 ELSE 0 END) = COUNT(*)
                         THEN MAX(cj.completedDate) END AS done_at
               FROM ${since ? "upholstery_since" : "job_cards"} cj
               JOIN production_orders cpo ON cpo.id = cj.productionOrderId
              WHERE ${since ? "" : `cj.departmentCode = 'UPHOLSTERY'
                AND `}COALESCE(cpo.salesOrderId, cpo.consignmentOrderId) IS NOT NULL
              GROUP BY COALESCE(cpo.salesOrderId, cpo.consignmentOrderId), cpo.itemCategory
           ) od ON od.order_id = COALESCE(spo.salesOrderId, spo.consignmentOrderId)
               AND od.category = spo.itemCategory
          WHERE od.done_at IS NOT NULL
            AND spo.status <> 'CANCELLED'
            AND NOT EXISTS (SELECT 1 FROM job_cards sj
                             WHERE sj.productionOrderId = spo.id AND sj.departmentCode = 'UPHOLSTERY')
       )`;
export const FINISHED_PRODUCTION_ORDERS_CTE = finishedCte(false);

/**
 * The same rows for the days since `?` (YYYY-MM-DD, bound first), from the orders
 * worked on since then. An order finishes on the day of one of its own Upholstery
 * cards, or of a combined card of the same sales / consignment order, so only an
 * order with such a card since that day can be in it. ALL Upholstery cards of those
 * orders are read, as every one of them decides. The caller still filters
 * unit_completed_at.
 *
 * MATERIALIZED: folded together, Postgres expects a hundredth of the cards and may
 * pick a plan that re-reads a price table for every order.
 */
export const FINISHED_PRODUCTION_ORDERS_SINCE_CTE = `finished_since AS MATERIALIZED (
         SELECT p.id
           FROM production_orders p
          WHERE COALESCE(p.salesOrderId, p.consignmentOrderId, p.id) IN (
                  SELECT COALESCE(rp.salesOrderId, rp.consignmentOrderId, rp.id)
                    FROM job_cards rj
                    JOIN production_orders rp ON rp.id = rj.productionOrderId
                   WHERE rj.departmentCode = 'UPHOLSTERY'
                     AND rj.completedDate >= ?)
       ),
       upholstery_since AS MATERIALIZED (
         SELECT uj.productionOrderId, uj.status, uj.completedDate, uj.wipLabel, uj.wipQty
           FROM finished_since fs
           JOIN job_cards uj ON uj.productionOrderId = fs.id AND uj.departmentCode = 'UPHOLSTERY'
       ),
       ${finishedCte(true)}`;

// HK-0222 (Violet 2026-12-15): a billed order books its invoice price. A 0-sen
// invoice line is a price-lookup miss (do-value.ts priceForItem ?? 0), not a
// sale at 0, so it falls through to the SO line.
export const PRODUCTION_ORDER_UNIT_PRICE_SQL = `COALESCE(
                NULLIF(sip.si_unit_sen, 0),
                NULLIF(sis.si_unit_sen, 0),
                soi.unitPriceSen,
                coi.unitPriceSen,
                (SELECT COALESCE(p.basePriceSen, p.price1Sen)
                   FROM products p
                  WHERE p.code = po.productCode
                  ORDER BY p.basePriceSen DESC NULLS LAST, p.id
                  LIMIT 1),
                0
              )`;

export const PRODUCTION_ORDER_PRICE_JOINS_SQL = `LEFT JOIN sales_order_items soi
                ON soi.salesOrderId = po.salesOrderId
               AND soi.lineNo = ${PRODUCTION_ORDER_LINE_SQL}
         LEFT JOIN consignment_order_items coi
                ON coi.consignmentOrderId = po.consignmentOrderId
               AND coi.lineNo = ${PRODUCTION_ORDER_LINE_SQL}
         LEFT JOIN LATERAL (${newestLiveInvoicePrice("ii.production_order_id = po.id")}) sip ON TRUE
         LEFT JOIN LATERAL (${newestLiveInvoicePrice("ii.so_item_id = soi.id AND COALESCE(ii.production_order_id, '') = ''")}) sis ON TRUE`;

// sis only takes lines with no PO link: a line billing PO-1 also carries its SO
// line, and must not price PO-2 of the same line before PO-2 is billed.
//
// One index lookup per order. As a joined list, Postgres expected about one
// order and re-read the whole list for each (BUG-2026-12-25-895).
function newestLiveInvoicePrice(link: string): string {
  return `SELECT ii.unitPriceSen AS si_unit_sen
                  FROM invoice_items ii
                  JOIN invoices inv ON inv.id = ii.invoiceId
                 WHERE ${link} AND inv.status NOT IN ('CANCELLED', 'DRAFT')
                 ORDER BY inv.created_at DESC NULLS LAST, inv.invoiceDate DESC NULLS LAST, inv.id DESC, ii.id DESC
                 LIMIT 1`;
}

// The price joins read three self-applied columns; every reader awaits this.
export async function ensureProductionOrderPriceColumns(db: D1Database): Promise<void> {
  // Readers only: a round that lost a lock race must not 500 a dashboard.
  await selfApplyForRead("production-order-price-columns", async () => {
    await Promise.all([
      ensureProductionOrderSourceLine(db),
      ensureInvoicePoLinkColumn(db),
      ensureInvoiceSoItemLinkColumn(db),
    ]);
  });
}

export type ProductionCategory = "SOFA" | "BEDFRAME" | "ACCESSORY";

export type RecognizedProductionOrder = {
  poId: string;
  /** Recognition date (YYYY-MM-DD): when the PO's last upholstery piece completed. */
  date: string;
  productCode: string;
  productName: string;
  customerName: string;
  soNo: string;
  category: ProductionCategory;
  qty: number;
  unitPriceSen: number;
  totalPriceSen: number;
};

// Newest first, so the Labor Cost tab's raw-data table needs no sort.
async function loadProductionRevenueUntimed(
  db: Env["Variables"]["DB"],
  from: string,
  to: string,
  /** Tenant filter, like every other production-revenue read (owner 2026-11-20). */
  orgId?: string,
): Promise<RecognizedProductionOrder[]> {
  // Single SQL: per_po CTE collapses UPHOLSTERY job_cards to one row per PO
  // (recognition date = MAX completedDate of done JCs), then we join out to
  // PO/SO/SO line/product for qty/price/category/display.
  //
  // Bug fix 2026-04-28: revenue was being recognized when *any* upholstery
  // JC completed for a PO, not when ALL of them did. A bedframe with HB
  // and Divan would book full revenue the moment Divan upholstery
  // finished, even with HB still WAITING - so SO-2604-325 booked RM 520
  // when only the Divan was done.
  //
  // Fix: GROUP BY across the PO's full upholstery JC set (no status
  // filter in WHERE), then HAVING requires done JCs = all JCs - i.e.
  // every upholstery JC must be COMPLETED or TRANSFERRED with a non-null
  // completedDate. Recognition date is the MAX completedDate of the
  // done JCs (which equals MAX overall once they are all done).
  await ensureProductionOrderPriceColumns(db);
  const rowsRes = await db
    .prepare(
      `WITH ${FINISHED_PRODUCTION_ORDERS_SINCE_CTE}
       SELECT po.id                AS poId,
              per_po.unit_completed_at AS completedAt,
              po.productCode       AS productCode,
              po.productName       AS productName,
              po.customerName      AS customerName,
              COALESCE(po.salesOrderNo, po.companyCOId) AS soNo,
              po.quantity          AS qty,
              po.itemCategory      AS category,
              ${PRODUCTION_ORDER_UNIT_PRICE_SQL} AS unitPriceSen
         FROM per_po
         JOIN production_orders po ON po.id = per_po.productionOrderId
         ${PRODUCTION_ORDER_PRICE_JOINS_SQL}
        WHERE po.itemCategory IN ('SOFA','BEDFRAME','ACCESSORY')
          ${orgId ? "AND po.orgId = ?" : ""}
          AND per_po.unit_completed_at >= ?
          AND per_po.unit_completed_at <= ?
        ORDER BY per_po.unit_completed_at DESC`,
    )
    // No untyped-null tenant test — Postgres cannot type an untyped null parameter and the
    // whole query fails (BUG-2026-11-20: Labour Cost / Finance 500 after #1490).
    .bind(from, ...(orgId ? [orgId] : []), from, to)
    .all<{
      poId: string;
      completedAt: string;
      productCode: string | null;
      productName: string | null;
      customerName: string | null;
      soNo: string | null;
      qty: number | string | null;
      category: ProductionCategory;
      unitPriceSen: number | string | null;
    }>();

  const out: RecognizedProductionOrder[] = [];
  for (const r of rowsRes.results ?? []) {
    if (r.category !== "SOFA" && r.category !== "BEDFRAME" && r.category !== "ACCESSORY") continue;
    const unitPriceSen = Math.round(typeof r.unitPriceSen === "number" ? r.unitPriceSen : Number(r.unitPriceSen) || 0);
    // One row per PO: qty = production_orders.quantity, total = unit × qty.
    // Quantity as stored — a 0-quantity order books 0, as Department Revenue
    // does (it used to be floored to 1, booking one unit's price).
    const qty = Math.max(0, Math.round(typeof r.qty === "number" ? r.qty : Number(r.qty) || 0));
    out.push({
      poId: r.poId,
      // completedAt may include time-of-day; the date is all anyone reads.
      date: (r.completedAt ?? "").slice(0, 10),
      productCode: r.productCode ?? "",
      productName: r.productName ?? "",
      customerName: r.customerName ?? "",
      soNo: r.soNo ?? "",
      category: r.category,
      qty,
      unitPriceSen,
      totalPriceSen: unitPriceSen * qty,
    });
  }
  return out;
}
export const loadProductionRevenue = timedFn("production-revenue", loadProductionRevenueUntimed);

export type ProductionRevenueSplit = { bedframe: number; sofa: number; accessory: number; total: number };

const emptySplit = (): ProductionRevenueSplit => ({ bedframe: 0, sofa: 0, accessory: 0, total: 0 });

// Recognised orders → per month (YYYY-MM), per category. An order with no
// recognition date books nowhere.
export function productionRevenueByMonth(
  orders: Pick<RecognizedProductionOrder, "date" | "category" | "totalPriceSen">[],
): Map<string, ProductionRevenueSplit> {
  const out = new Map<string, ProductionRevenueSplit>();
  for (const o of orders) {
    const ym = String(o.date ?? "").slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    const cur = out.get(ym) ?? emptySplit();
    if (o.category === "BEDFRAME") cur.bedframe += o.totalPriceSen;
    else if (o.category === "SOFA") cur.sofa += o.totalPriceSen;
    else if (o.category === "ACCESSORY") cur.accessory += o.totalPriceSen;
    else continue;
    cur.total += o.totalPriceSen;
    out.set(ym, cur);
  }
  return out;
}

// One dashboard period (a month, or a quarter's months). A period wholly after
// `nowYm` has not happened yet → null ("-" on screen), never a zero that reads
// as "nothing was produced"; a past month with nothing recognised is a real 0.
export function sumProductionRevenue(
  byMonth: Map<string, ProductionRevenueSplit>,
  months: string[],
  nowYm: string,
): ProductionRevenueSplit | null {
  if (!months.some((ym) => ym <= nowYm)) return null;
  const acc = emptySplit();
  for (const ym of months) {
    const s = byMonth.get(ym);
    if (!s) continue;
    acc.bedframe += s.bedframe;
    acc.sofa += s.sofa;
    acc.accessory += s.accessory;
    acc.total += s.total;
  }
  return acc;
}
