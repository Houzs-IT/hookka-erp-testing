// ---------------------------------------------------------------------------
// dept-revenue.ts — /dashboard "Department Revenue" + the Revenue chart's
// Bedframe / Sofa split (owner 2026-10-15).
//
// DEPARTMENT REVENUE uses the Production Revenue rule (production-revenue.ts,
// which is the UPHOLSTERY rule) with the department swapped in: department X
// books a production order's FULL value (PRODUCTION_ORDER_UNIT_PRICE_SQL × qty)
// on the day the LAST of that order's department-X job cards
// completes, and only once every one of them is COMPLETED/TRANSFERRED with a
// completedDate. Every department books the full value, so a RM 2,000 sofa
// through 9 departments shows RM 18,000 across the departments; equal rows
// mean balanced output. An order with no card in a department books nothing
// there — unless a COMBINED card of the same order and category covers it (the
// sofa fabric-cutting card names every module; see order_dept in
// loadDeptRevenue). The same rule holds for every department. The UPHOLSTERY
// row therefore equals the chart's Production line.
//
// This is NOT the Labor Cost tab's "category revenue" (working-hour-entries.ts),
// which splits one order's value across departments by minutes so the slices
// sum to the order value. Both exist on purpose.
//
// CATEGORY SPLIT of the Revenue chart's three lines:
//   Production   — po.itemCategory, exact.
//   Sales Orders — each SO's totalSen allocated over its lines' item_category
//                  in proportion to line_total_sen (last bucket absorbs the
//                  rounding), so Bedframe + Sofa + Accessory + Unclassified
//                  equals the existing All line to the sen.
//   Invoices     — same allocation of totalSen, a line's category read from
//                  products.category by product code (the invoice posting in
//                  routes/invoices.ts splits sales accounts the same way).
//   A document whose lines carry no category / no positive total books under
//   `unclassified`: it counts in All only, never guessed into Bedframe.
// ---------------------------------------------------------------------------
import type { Env } from "../worker";
import { ensureProductionOrderPriceColumns, PRODUCTION_ORDER_PRICE_JOINS_SQL, PRODUCTION_ORDER_UNIT_PRICE_SQL } from "./production-revenue";
import { REVENUE_STATUS_SQL } from "./invoice-status-sets";

type Db = Env["Variables"]["DB"];

export type RevCategory = "BEDFRAME" | "SOFA" | "ACCESSORY";
export type CatSplit = { bedframe: number; sofa: number; accessory: number; unclassified: number; total: number };

export const emptyCatSplit = (): CatSplit => ({ bedframe: 0, sofa: 0, accessory: 0, unclassified: 0, total: 0 });

/** Production departments in flow order, with the labels the app shows. */
export const DEPT_REVENUE_ORDER: { code: string; label: string }[] = [
  { code: "FAB_CUT", label: "Fabric Cutting" },
  { code: "FAB_SEW", label: "Fabric Sewing" },
  { code: "WOOD_CUT", label: "Wood Cutting" },
  { code: "FOAM_CUTTING", label: "Foam Cutting" },
  { code: "FOAM", label: "Foam Bonding" },
  { code: "FIBRE", label: "Fibre" },
  { code: "FRAMING", label: "Framing" },
  { code: "WEBBING", label: "Webbing" },
  { code: "UPHOLSTERY", label: "Upholstery" },
  { code: "PACKING", label: "Packing" },
];

function addTo(split: CatSplit, cat: string | null | undefined, sen: number): void {
  if (cat === "BEDFRAME") split.bedframe += sen;
  else if (cat === "SOFA") split.sofa += sen;
  else if (cat === "ACCESSORY") split.accessory += sen;
  else split.unclassified += sen;
  split.total += sen;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** YYYY-MM-DD of a date/timestamp value, or null. */
export function isoDay(v: unknown): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v ?? ""));
  return m ? m[1] : null;
}

/** Monday (YYYY-MM-DD) of the ISO week containing `day` — Postgres date_trunc('week'). */
export function weekMonday(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const dow = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Department revenue
// ---------------------------------------------------------------------------

/**
 * What a BEDFRAME production order makes, read from ALL its job cards'
 * wipType (HK-0148): both HEADBOARD and DIVAN = full sets; one of them only
 * = loose pieces (a "Headboard Only" line drops its DIVAN cards in
 * production-builder.ts; a DIVAN-* SKU has no HEADBOARD); neither = UNKNOWN.
 */
export type BedPiece = "SET" | "HB" | "DIVAN" | "UNKNOWN";

export type DeptRevenueRow = {
  deptCode: string;
  date: string;
  category: RevCategory;
  totalSen: number;
  /** production_orders.quantity. */
  qty?: number;
  /** The sales / consignment order the PO belongs to (sofa: 1 order = 1 set). */
  orderKey?: string;
  bedPiece?: BedPiece;
};

/**
 * Sets (HK-0148, Violet 2026-11-12): bedframe 1 set = 1 headboard + 1 divan,
 * sofa 1 set = 1 order. Only what that rule answers is counted: a full
 * bedframe PO is `qty` sets; headboard-only / divan-only / unknown pieces are
 * NOT counted as sets, they are reported beside the count. A sofa order counts
 * once however many lines or pieces it has. Accessory makes no sets.
 */
export type SetCount = { bedframe: number; sofa: number; total: number; hbOnly: number; divanOnly: number; unknown: number };

export function countSets(rows: DeptRevenueRow[]): SetCount {
  const out: SetCount = { bedframe: 0, sofa: 0, total: 0, hbOnly: 0, divanOnly: 0, unknown: 0 };
  const sofaOrders = new Set<string>();
  for (const r of rows) {
    const qty = r.qty ?? 0;
    if (r.category === "BEDFRAME") {
      // Owner 2026-11-20 「床架就是1个sku算一个」: every bedframe SKU counts,
      // × quantity — no headboard + divan pairing (HK-0148's rule retired).
      out.bedframe += qty;
    } else if (r.category === "SOFA" && r.orderKey) sofaOrders.add(r.orderKey);
  }
  out.sofa = sofaOrders.size;
  out.total = out.bedframe + out.sofa;
  return out;
}

/**
 * The department-done rows, ONE RULE shared by Department Revenue and Floor
 * Live's Completed counts (dept-completed.ts): `dept_done` = one row per
 * (production order, department) whose cards in that department are all
 * done, with the day the last one finished, including the POs a COMBINED
 * card covers (see below). Floor Live used to count without the combined
 * cards, so a bedframe whose Wood Cutting / Framing / Webbing card sat on its
 * sibling PO never counted there (owner 2026-11-20, item 6).
 *
 * "Not all done" is a NULL done_at filtered later, never a HAVING: Postgres
 * guesses 1 row out of these HAVINGs and then compares every production order
 * with every combined card, 58 s on staging (BUG-2026-12-24-906).
 */
const doneCtes = (ownOrders: string) => `
       per_po_dept AS (
         SELECT productionOrderId,
                departmentCode,
                CASE WHEN MIN(CASE WHEN status IN ('COMPLETED','TRANSFERRED')
                                        AND completedDate IS NOT NULL
                                   THEN 1 ELSE 0 END) > 0
                     THEN MAX(completedDate) END AS done_at
           FROM job_cards
          WHERE departmentCode IS NOT NULL${ownOrders && `
            AND productionOrderId IN (SELECT id FROM ${ownOrders})`}
          GROUP BY productionOrderId, departmentCode
       ),
       -- ONE RULE FOR EVERY DEPARTMENT: a COMBINED card covers its sibling
       -- modules. Some cards are made once for several production orders of the
       -- same order and category — the sofa fabric-cutting card sits on the -01
       -- PO and names every module ("5568-2A(LHF)+L(RHF)", qty 2). A combined
       -- card = its label joins pieces with '+', or its qty is above its own
       -- PO's quantity. When an order + category has one in department X, its
       -- POs with no X card of their own book X once ALL that order +
       -- category's X cards are done, on the last one's day.
       -- Measured on prod 2026-11-17 (all production orders): sofa FAB_CUT
       -- 883 POs covered this way (Nov: Fabric Cutting sofa RM 83,914 vs Fabric
       -- Sewing RM 195,170 before), bedframe WOOD_CUT / FRAMING / WEBBING 8
       -- each, sofa FIBRE 11, sofa FOAM_CUTTING 6, accessory PACKING 5. A PO
       -- that lacks a department because its item does not go there (a pillow
       -- has no Framing) has no combined sibling card and books nothing, as before.
       order_dept AS (
         SELECT COALESCE(cpo.salesOrderId, cpo.consignmentOrderId) AS order_id,
                cpo.itemCategory AS category,
                cj.departmentCode AS dept,
                CASE WHEN SUM(CASE WHEN cj.wipLabel LIKE '%+%' OR cj.wipQty > cpo.quantity THEN 1 ELSE 0 END) > 0
                      AND MIN(CASE WHEN cj.status IN ('COMPLETED','TRANSFERRED')
                                        AND cj.completedDate IS NOT NULL
                                   THEN 1 ELSE 0 END) > 0
                     THEN MAX(cj.completedDate) END AS done_at
           FROM job_cards cj
           JOIN production_orders cpo ON cpo.id = cj.productionOrderId
          WHERE cj.departmentCode IS NOT NULL
            AND COALESCE(cpo.salesOrderId, cpo.consignmentOrderId) IS NOT NULL${ownOrders && `
            AND cpo.id IN (SELECT id FROM ${ownOrders})`}
          GROUP BY COALESCE(cpo.salesOrderId, cpo.consignmentOrderId), cpo.itemCategory, cj.departmentCode
       ),
       dept_done AS (
         SELECT productionOrderId, departmentCode, done_at FROM per_po_dept WHERE done_at IS NOT NULL
         UNION ALL
         SELECT spo.id AS productionOrderId, od.dept AS departmentCode, od.done_at
           FROM production_orders spo
           JOIN order_dept od ON od.order_id = COALESCE(spo.salesOrderId, spo.consignmentOrderId)
                             AND od.category = spo.itemCategory
          WHERE od.done_at IS NOT NULL
            AND spo.status <> 'CANCELLED'${ownOrders && `
            AND spo.id IN (SELECT id FROM ${ownOrders})`}
            AND NOT EXISTS (SELECT 1 FROM job_cards sj
                             WHERE sj.productionOrderId = spo.id AND sj.departmentCode = od.dept)
       )`;
export const DEPT_DONE_CTES = doneCtes("");

/**
 * The production orders of every order that had a card finished since `?`
 * (YYYY-MM-DD). A department, or a sofa set, is done on the day one of the
 * order's own cards was, so a count of the days since then needs no other order.
 * The whole order is in it: its other cards decide whether it is done.
 */
export const ORDERS_SINCE_CTE = `
       orders_since AS (
         SELECT p.id
           FROM production_orders p
          WHERE COALESCE(p.salesOrderId, p.consignmentOrderId, p.id) IN (
                  SELECT COALESCE(rp.salesOrderId, rp.consignmentOrderId, rp.id)
                    FROM job_cards rj
                    JOIN production_orders rp ON rp.id = rj.productionOrderId
                   WHERE rj.completedDate >= ?)
       )`;
export const ORDERS_SINCE = "orders_since";
/** DEPT_DONE_CTES for the days since `?` only, without reading every job card ever
 *  made. That day is bound first; the caller still filters done_at. */
export const DEPT_DONE_SINCE_CTES = `${ORDERS_SINCE_CTE},${doneCtes(ORDERS_SINCE)}`;

/**
 * One row per (production order, department) whose department cards ALL
 * completed, with the last completion inside [from, to] (YYYY-MM-DD,
 * inclusive). The per-PO gate is production-revenue.ts's, grouped by
 * department as well.
 */
export async function loadDeptRevenue(db: Db, orgId: string, from: string, to: string): Promise<DeptRevenueRow[]> {
  await ensureProductionOrderPriceColumns(db);
  const res = await db
    .prepare(
      // An order is priced once, not once for every department it went through.
      `WITH ${DEPT_DONE_SINCE_CTES},
       days AS MATERIALIZED (
         SELECT productionOrderId AS po_id, departmentCode AS dept, substr(done_at::text, 1, 10) AS day
           FROM dept_done
          WHERE done_at IS NOT NULL
            AND substr(done_at::text, 1, 10) >= ?
            AND substr(done_at::text, 1, 10) <= ?
       ),
       priced AS MATERIALIZED (
       SELECT po.id AS po_id,
              po.itemCategory AS category,
              ${PRODUCTION_ORDER_UNIT_PRICE_SQL} * po.quantity AS total_sen,
              po.quantity AS qty,
              COALESCE(po.salesOrderId, po.consignmentOrderId, po.id) AS order_key,
              CASE WHEN w.has_hb = 1 AND w.has_divan = 1 THEN 'SET'
                   WHEN w.has_hb = 1 THEN 'HB'
                   WHEN w.has_divan = 1 THEN 'DIVAN'
                   ELSE 'UNKNOWN' END AS bed_piece
         FROM production_orders po
         LEFT JOIN LATERAL (
           SELECT MAX(CASE WHEN UPPER(wj.wipType) = 'HEADBOARD' THEN 1 ELSE 0 END) AS has_hb,
                  MAX(CASE WHEN UPPER(wj.wipType) = 'DIVAN' THEN 1 ELSE 0 END) AS has_divan
             FROM job_cards wj
            WHERE wj.productionOrderId = po.id
         ) w ON TRUE
         ${PRODUCTION_ORDER_PRICE_JOINS_SQL}
        WHERE po.orgId = ?
          AND po.itemCategory IN ('SOFA','BEDFRAME','ACCESSORY')
          AND po.id IN (SELECT po_id FROM days)
       )
       SELECT d.dept AS "deptCode", d.day AS "day", p.category AS "category", p.total_sen AS "totalSen",
              p.qty AS "qty", p.order_key AS "orderKey", p.bed_piece AS "bedPiece"
         FROM days d
         JOIN priced p ON p.po_id = d.po_id`,
    )
    .bind(from, from, to, orgId)
    .all<{
      deptCode: string | null;
      day: string | null;
      category: string | null;
      totalSen: number | string | null;
      qty: number | string | null;
      orderKey: string | null;
      bedPiece: BedPiece | null;
    }>();
  const out: DeptRevenueRow[] = [];
  for (const r of res.results ?? []) {
    const date = isoDay(r.day);
    if (!date || !r.deptCode) continue;
    if (r.category !== "SOFA" && r.category !== "BEDFRAME" && r.category !== "ACCESSORY") continue;
    out.push({
      deptCode: r.deptCode,
      date,
      category: r.category,
      totalSen: Math.round(num(r.totalSen)),
      qty: num(r.qty),
      orderKey: r.orderKey ?? undefined,
      bedPiece: r.bedPiece ?? "UNKNOWN",
    });
  }
  return out;
}

export type DeptRevenueSummary = {
  code: string;
  label: string;
  period: CatSplit;
  /** Same order as `buckets`. */
  byBucket: CatSplit[];
  /** Sets over the same rows as `period` / `byBucket` (HK-0148). */
  sets: SetCount;
  setsByBucket: SetCount[];
};

/**
 * Group department rows into the dashboard's buckets. `bucketOf` maps a day
 * to its bucket key (the day itself for a month, the week's Monday for
 * all-time); a day outside every bucket still counts in `period`. Departments
 * in DEPT_REVENUE_ORDER always appear (a zero row is information); any other
 * department code that booked revenue is appended after them.
 */
export function summarizeDeptRevenue(
  rows: DeptRevenueRow[],
  buckets: string[],
  bucketOf: (day: string) => string,
): DeptRevenueSummary[] {
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const byDept = new Map<string, DeptRevenueSummary>();
  const rowsOf = new Map<string, { all: DeptRevenueRow[]; byBucket: DeptRevenueRow[][] }>();
  const ensure = (code: string, label: string) => {
    let s = byDept.get(code);
    if (!s) {
      s = { code, label, period: emptyCatSplit(), byBucket: buckets.map(() => emptyCatSplit()), sets: countSets([]), setsByBucket: [] };
      byDept.set(code, s);
      rowsOf.set(code, { all: [], byBucket: buckets.map(() => []) });
    }
    return s;
  };
  for (const d of DEPT_REVENUE_ORDER) ensure(d.code, d.label);
  for (const r of rows) {
    const s = ensure(r.deptCode, r.deptCode);
    const rs = rowsOf.get(r.deptCode)!;
    addTo(s.period, r.category, r.totalSen);
    rs.all.push(r);
    const i = idx.get(bucketOf(r.date));
    if (i !== undefined) {
      addTo(s.byBucket[i], r.category, r.totalSen);
      rs.byBucket[i].push(r);
    }
  }
  for (const s of byDept.values()) {
    const rs = rowsOf.get(s.code)!;
    s.sets = countSets(rs.all);
    s.setsByBucket = rs.byBucket.map(countSets);
  }
  return [...byDept.values()];
}

// ---------------------------------------------------------------------------
// Sales Orders / Invoices split by category
// ---------------------------------------------------------------------------

export type DocLine = { docId: string; day: string; docTotalSen: number; category: string | null; lineSen: number };

/**
 * Allocate each document's total over its lines' categories in proportion to
 * the line amounts; the last category absorbs the rounding so the parts sum
 * to the document total exactly. No usable line → all of it is unclassified.
 * Returns one split per bucket (same order as `buckets`).
 */
export function allocateDocsByCategory(
  lines: DocLine[],
  buckets: string[],
  bucketOf: (day: string) => string,
): CatSplit[] {
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const out = buckets.map(() => emptyCatSplit());
  const docs = new Map<string, { day: string; total: number; byCat: Map<string, number> }>();
  for (const l of lines) {
    let d = docs.get(l.docId);
    if (!d) {
      d = { day: l.day, total: l.docTotalSen, byCat: new Map() };
      docs.set(l.docId, d);
    }
    const cat = l.category === "BEDFRAME" || l.category === "SOFA" || l.category === "ACCESSORY" ? l.category : "";
    if (l.lineSen > 0) d.byCat.set(cat, (d.byCat.get(cat) ?? 0) + l.lineSen);
  }
  for (const d of docs.values()) {
    const i = idx.get(bucketOf(d.day));
    if (i === undefined) continue;
    const parts = [...d.byCat.entries()];
    const base = parts.reduce((s, [, v]) => s + v, 0);
    if (base <= 0) {
      addTo(out[i], null, d.total);
      continue;
    }
    let allocated = 0;
    parts.forEach(([cat, v], k) => {
      const amt = k === parts.length - 1 ? d.total - allocated : Math.round((v / base) * d.total);
      allocated += amt;
      addTo(out[i], cat || null, amt);
    });
  }
  return out;
}

/** Sales-order lines for SOs dated in [from, to] — the Revenue chart's SO filter. */
export async function loadSoLines(db: Db, orgId: string, from: string, to: string): Promise<DocLine[]> {
  const res = await db
    .prepare(
      `SELECT so.id AS "docId",
              substr(so.companySODate::text, 1, 10) AS "day",
              so.totalSen AS "docTotalSen",
              si.itemCategory AS "category",
              si.lineTotalSen AS "lineSen"
         FROM sales_orders so
         LEFT JOIN sales_order_items si ON si.salesOrderId = so.id
        WHERE so.orgId = ? AND so.status NOT IN ('DRAFT','CANCELLED','ON_HOLD')
          AND so.companySODate IS NOT NULL
          AND substr(so.companySODate::text, 1, 10) >= ?
          AND substr(so.companySODate::text, 1, 10) <= ?`,
    )
    .bind(orgId, from, to)
    .all<{ docId: string; day: string | null; docTotalSen: unknown; category: string | null; lineSen: unknown }>();
  return toLines(res.results ?? []);
}

/** Invoice lines for invoices dated in [from, to], billed only (no draft or cancelled) — the Revenue chart's Invoices filter. */
export async function loadInvoiceLines(db: Db, orgId: string, from: string, to: string): Promise<DocLine[]> {
  const res = await db
    .prepare(
      `SELECT inv.id AS "docId",
              substr(inv.invoiceDate::text, 1, 10) AS "day",
              inv.totalSen AS "docTotalSen",
              (SELECT p.category FROM products p WHERE p.code = ii.productCode ORDER BY p.id LIMIT 1) AS "category",
              ii.totalSen AS "lineSen"
         FROM invoices inv
         LEFT JOIN invoice_items ii ON ii.invoiceId = inv.id
        WHERE inv.orgId = ? AND inv.status IN (${REVENUE_STATUS_SQL}) AND inv.invoiceDate IS NOT NULL
          AND substr(inv.invoiceDate::text, 1, 10) >= ?
          AND substr(inv.invoiceDate::text, 1, 10) <= ?`,
    )
    .bind(orgId, from, to)
    .all<{ docId: string; day: string | null; docTotalSen: unknown; category: string | null; lineSen: unknown }>();
  return toLines(res.results ?? []);
}

function toLines(
  rows: { docId: string; day: string | null; docTotalSen: unknown; category: string | null; lineSen: unknown }[],
): DocLine[] {
  const out: DocLine[] = [];
  for (const r of rows) {
    const day = isoDay(r.day);
    if (!day || !r.docId) continue;
    out.push({
      docId: r.docId,
      day,
      docTotalSen: Math.round(num(r.docTotalSen)),
      category: r.category,
      lineSen: Math.round(num(r.lineSen)),
    });
  }
  return out;
}

/** Production line by category: the UPHOLSTERY department's rows, bucketed. */
export function productionByCategory(
  rows: DeptRevenueRow[],
  buckets: string[],
  bucketOf: (day: string) => string,
): CatSplit[] {
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const out = buckets.map(() => emptyCatSplit());
  for (const r of rows) {
    if (r.deptCode !== "UPHOLSTERY") continue;
    const i = idx.get(bucketOf(r.date));
    if (i !== undefined) addTo(out[i], r.category, r.totalSen);
  }
  return out;
}

/**
 * The Revenue chart's buckets, exactly as dashboard-overview.ts builds them:
 * a month → every day from the 1st to `end` (today for the running month);
 * all-time → the 12 ISO-week Mondays ending this week.
 */
export function revenueBuckets(
  period: string,
  todayISO: string,
): { from: string; to: string; buckets: string[]; bucketOf: (day: string) => string } {
  if (/^\d{4}-\d{2}$/.test(period)) {
    const yr = Number(period.slice(0, 4));
    const mo = Number(period.slice(5, 7));
    const first = `${period}-01`;
    const lastDay = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);
    const end = todayISO >= first && todayISO < lastDay ? todayISO : lastDay;
    const buckets: string[] = [];
    const cur = new Date(`${first}T00:00:00Z`);
    for (let g = 0; g < 40 && cur.toISOString().slice(0, 10) <= end; g++) {
      buckets.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return { from: first, to: end, buckets, bucketOf: (d) => d };
  }
  // Quarter (YYYY-Qn): Monday-anchored weeks inside the quarter. Year (YYYY):
  // one bucket per month, keyed YYYY-MM-01. Both stop at today.
  const q = period.match(/^(\d{4})-Q([1-4])$/);
  const yr = period.match(/^(\d{4})$/);
  if (q || yr) {
    const y = Number((q ?? yr)![1]);
    const m1 = q ? (Number(q[2]) - 1) * 3 + 1 : 1;
    const months = q ? 3 : 12;
    const first = `${y}-${String(m1).padStart(2, "0")}-01`;
    const lastDay = new Date(Date.UTC(y, m1 - 1 + months, 0)).toISOString().slice(0, 10);
    const end = todayISO >= first && todayISO < lastDay ? todayISO : lastDay;
    const buckets: string[] = [];
    if (yr) {
      for (let i = 0; i < 12; i++) {
        const b = `${y}-${String(i + 1).padStart(2, "0")}-01`;
        if (b <= end) buckets.push(b);
      }
      return { from: first, to: end, buckets, bucketOf: (d) => `${d.slice(0, 7)}-01` };
    }
    const cur = new Date(`${weekMonday(first)}T00:00:00Z`);
    for (let g = 0; g < 20 && cur.toISOString().slice(0, 10) <= end; g++) {
      buckets.push(cur.toISOString().slice(0, 10));
      cur.setUTCDate(cur.getUTCDate() + 7);
    }
    return { from: first, to: end, buckets, bucketOf: weekMonday };
  }
  const mon = weekMonday(todayISO);
  const buckets: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(`${mon}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i * 7);
    buckets.push(d.toISOString().slice(0, 10));
  }
  const sunday = new Date(`${mon}T00:00:00Z`);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  return { from: buckets[0], to: sunday.toISOString().slice(0, 10), buckets, bucketOf: weekMonday };
}
