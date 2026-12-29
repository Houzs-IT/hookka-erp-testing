// ---------------------------------------------------------------------------
// Department completed — Floor Live (owner 2026-11-12).
//
// What each department finished, counted the way Active Jobs and Completed
// count: bedframe = units (every piece, production_orders.quantity —
// headboard / divan included), sofa = sets (1 order = 1 set, distinct order).
// A department finishes a production order when ITS last job card for that
// order closes (the per-(PO, department) gate of dept-revenue.ts).
//
// Owner rulings (2026-11-12):
//   - outsourced work IS counted, in the counts and in the value (owner first
//     said 「不算」, then 「outsource 也要算department revenue的」 / 「sofa set
//     也要include outsource」 and picked "Bedframe 和 Sofa 都算外包");
//   - a cancelled order's finished work stays counted ("做了的就不能取消了");
//   - the comparison is the department's average over the last 12 working
//     days (owner: 「我觉得你还是用12天工作天平均把 … 那个数据看起来太夸张了」 —
//     the best-day mark was too high; same 12-day window as capacity).
// Read-only.
// ---------------------------------------------------------------------------

import type { Context } from "hono";
import type { Env } from "../worker";
import { mytWallClock } from "../../lib/utils";
import { freshReads } from "./db-reads";
import { DEPT_DONE_CTES, DEPT_DONE_SINCE_CTES, ORDERS_SINCE, ORDERS_SINCE_CTE, type DeptRevenueRow } from "./dept-revenue";
import { cached } from "./kv-cache";

type Db = {
  prepare(sql: string): { bind(...args: unknown[]): { all<T = unknown>(): Promise<{ results?: T[] }> } };
};

export type DeptDayCount = { dept: string; date: string; bedframeUnits: number; sofaSets: number };
export type DeptCompleted = {
  dept: string;
  bedframeUnits: number;
  sofaSets: number;
  /** Average per working day over the last USUAL_WORKING_DAYS (1 decimal). */
  usualBedframe: number;
  usualSofa: number;
};

const DONE = `jc.status IN ('COMPLETED','TRANSFERRED') AND jc.completedDate IS NOT NULL`;
// Department-done rows: Department Revenue's own CTEs, combined cards included (one rule).
const PER_PO_DEPT = DEPT_DONE_CTES;
const ORDER_KEY = `COALESCE(po.salesOrderId, po.consignmentOrderId, po.id)`;

// A sofa SET (1 order) is done in a department on the day that department
// finishes the order's LAST sofa production order — the way Completed and
// Active Jobs count a set (owner 2026-11-12: 「肯定是这样啊」). Before, an
// order counted on every day one of its modules finished. A cancelled
// production order that never finished doesn't hold the set open.
const sofaSets = (orgFilter: string, ownOrders = "") => `
  po_dept_state AS (
    SELECT jc.productionOrderId,
           jc.departmentCode,
           MAX(CASE WHEN ${DONE} THEN jc.completedDate END) AS done_at,
           CASE WHEN SUM(CASE WHEN ${DONE} THEN 1 ELSE 0 END) = COUNT(*) THEN 1 ELSE 0 END AS all_done
      FROM job_cards jc
     WHERE jc.departmentCode IS NOT NULL${ownOrders && `
       AND jc.productionOrderId IN (SELECT id FROM ${ownOrders})`}
     GROUP BY jc.productionOrderId, jc.departmentCode
  ),
  sofa_sets AS (
    SELECT s.departmentCode,
           ${ORDER_KEY} AS order_key,
           MAX(CASE WHEN s.all_done = 1 THEN s.done_at END) AS set_at,
           MAX(po.customerName) AS customer_name
      FROM po_dept_state s
      JOIN production_orders po ON po.id = s.productionOrderId
     WHERE po.itemCategory = 'SOFA'
       AND ${orgFilter}
     GROUP BY s.departmentCode, ${ORDER_KEY}
    HAVING SUM(CASE WHEN s.all_done = 1 OR po.status = 'CANCELLED' THEN 0 ELSE 1 END) = 0
       AND SUM(s.all_done) > 0
  )`;

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Per department per day, every day on record (for the best day and the drill):
 *  one pass over every job card, about 7 seconds on live. With `since`
 *  (YYYY-MM-DD) only the days from then on, read from the orders worked on since. */
export async function loadDeptCompletedByDay(db: Db, orgId: string, since?: string): Promise<DeptDayCount[]> {
  const res = await db
    .prepare(
      `WITH ${since ? DEPT_DONE_SINCE_CTES : PER_PO_DEPT}, ${sofaSets("po.orgId = ?", since && ORDERS_SINCE)}
       SELECT x.dept AS "dept", x.day AS "day", SUM(x.bed) AS "bed", SUM(x.sofa) AS "sofa"
         FROM (
           SELECT d.departmentCode AS dept,
                  substr(d.done_at::text, 1, 10) AS day,
                  SUM(CASE WHEN po.itemCategory = 'BEDFRAME' THEN po.quantity ELSE 0 END) AS bed,
                  0 AS sofa
             FROM dept_done d
             JOIN production_orders po ON po.id = d.productionOrderId
            WHERE po.orgId = ?
              AND d.done_at IS NOT NULL${since ? `
              AND substr(d.done_at::text, 1, 10) >= ?` : ""}
            GROUP BY d.departmentCode, substr(d.done_at::text, 1, 10)
           UNION ALL
           SELECT ss.departmentCode AS dept,
                  substr(ss.set_at::text, 1, 10) AS day,
                  0 AS bed,
                  COUNT(*) AS sofa
             FROM sofa_sets ss
            WHERE ss.set_at IS NOT NULL${since ? `
              AND substr(ss.set_at::text, 1, 10) >= ?` : ""}
            GROUP BY ss.departmentCode, substr(ss.set_at::text, 1, 10)
         ) x
        GROUP BY x.dept, x.day`,
    )
    .bind(...(since ? [since, orgId, orgId, since, since] : [orgId, orgId]))
    .all<{ dept: string | null; day: string | null; bed: unknown; sofa: unknown }>();
  const out: DeptDayCount[] = [];
  for (const r of res.results ?? []) {
    const date = String(r.day ?? "").slice(0, 10);
    if (!r.dept || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    out.push({ dept: r.dept, date, bedframeUnits: num(r.bed), sofaSets: num(r.sofa) });
  }
  return out;
}

/** Days counted again on every refresh; the older ones come from the kept history. */
const DAYS_COUNTED_AGAIN = 7;

/**
 * loadDeptCompletedByDay as the screens read it: ONE kept copy for the Scan page,
 * Floor Live and the dashboards, two minutes fresh, never waited for once it
 * exists. Every phone used to start the full pass by itself when the copy was two
 * minutes old. Now a refresh counts the last week only; the full pass runs once an
 * hour, so a correction of an older day shows within the hour. The five-minute job
 * (POST /api/internal/warm-lists, `awaitStale`) keeps both copies there overnight.
 * `notBefore` (a phone that has just saved): a copy older than that is counted
 * again first, the last week only; the pass over all days is not asked for it.
 */
export async function deptCompletedByDay(c: Context<Env>, orgId: string, opts?: { awaitStale?: boolean; notBefore?: number }): Promise<DeptDayCount[]> {
  // A kept copy is built from live counts, never from Hyperdrive's 60 s cache.
  const db = freshReads(c.var.DB);
  const keep = { awaitStale: opts?.awaitStale, staleSeconds: 86_400 };
  return cached(c, `dept-completed:byday:${orgId}`, 120, async () => {
    const first = mytWallClock();
    first.setUTCDate(first.getUTCDate() - DAYS_COUNTED_AGAIN);
    const since = first.toISOString().slice(0, 10);
    const [history, recent] = await Promise.all([
      cached(c, `dept-completed:history:${orgId}`, 3600, () => loadDeptCompletedByDay(db, orgId), keep),
      loadDeptCompletedByDay(db, orgId, since),
    ]);
    return [...history.filter((d) => d.date < since), ...recent];
  }, { ...keep, notBefore: opts?.notBefore });
}

/** One day straight from the per-day rows (same numbers as the range query for a single day). */
export function dayCounts(days: DeptDayCount[], date: string): Map<string, { bedframeUnits: number; sofaSets: number }> {
  return rangeCounts(days, date, date);
}

/** Per department over [from, to], summed from the per-day rows. Equal to
 *  loadDeptCompletedRange: a bedframe order has ONE done day per department
 *  (dept_done) and a sofa set ONE set day (sofa_sets), so nothing is counted
 *  twice across days. Checked on prod 2026-11-21 for Oct, Nov-to-date and a
 *  7-day window: every department identical. */
export function rangeCounts(days: DeptDayCount[], from: string, to: string): Map<string, { bedframeUnits: number; sofaSets: number }> {
  const out = new Map<string, { bedframeUnits: number; sofaSets: number }>();
  for (const d of days) {
    if (d.date < from || d.date > to) continue;
    const s = out.get(d.dept) ?? { bedframeUnits: 0, sofaSets: 0 };
    s.bedframeUnits += d.bedframeUnits;
    s.sofaSets += d.sofaSets;
    out.set(d.dept, s);
  }
  return out;
}

/** Per department over [from, to] — a sofa set counts once, on the day its
 *  last module finished in that department. */
export async function loadDeptCompletedRange(db: Db, orgId: string, from: string, to: string): Promise<Map<string, { bedframeUnits: number; sofaSets: number }>> {
  const res = await db
    .prepare(
      `WITH ${PER_PO_DEPT}, ${sofaSets("po.orgId = ?")}
       SELECT x.dept AS "dept", SUM(x.bed) AS "bed", SUM(x.sofa) AS "sofa"
         FROM (
           SELECT d.departmentCode AS dept,
                  SUM(CASE WHEN po.itemCategory = 'BEDFRAME' THEN po.quantity ELSE 0 END) AS bed,
                  0 AS sofa
             FROM dept_done d
             JOIN production_orders po ON po.id = d.productionOrderId
            WHERE po.orgId = ?
              AND d.done_at IS NOT NULL
              AND substr(d.done_at::text, 1, 10) >= ?
              AND substr(d.done_at::text, 1, 10) <= ?
            GROUP BY d.departmentCode
           UNION ALL
           SELECT ss.departmentCode AS dept, 0 AS bed, COUNT(*) AS sofa
             FROM sofa_sets ss
            WHERE ss.set_at IS NOT NULL
              AND substr(ss.set_at::text, 1, 10) >= ?
              AND substr(ss.set_at::text, 1, 10) <= ?
            GROUP BY ss.departmentCode
         ) x
        GROUP BY x.dept`,
    )
    .bind(orgId, orgId, from, to, from, to)
    .all<{ dept: string | null; bed: unknown; sofa: unknown }>();
  const out = new Map<string, { bedframeUnits: number; sofaSets: number }>();
  for (const r of res.results ?? []) if (r.dept) out.set(r.dept, { bedframeUnits: num(r.bed), sofaSets: num(r.sofa) });
  return out;
}

/**
 * Every sofa SET Upholstery finished in [from, to], one row per set with its
 * day and customer: the Floor Live / Department Revenue set rule (an order is
 * one set, on the day its LAST sofa production order is done). The Command
 * Center's Completed tiles read this, so its sets match Floor Live (owner
 * 2026-11-20: Completed Yesterday said 9 sets where Floor Live said 7, because
 * it counted an order on every day one of its modules finished).
 */
export async function loadUpholsterySofaSets(db: Db, orgId: string, from: string, to: string): Promise<{ day: string; customerName: string }[]> {
  const res = await db
    .prepare(
      `WITH ${ORDERS_SINCE_CTE}, ${sofaSets("po.orgId = ?", ORDERS_SINCE)}
       SELECT substr(ss.set_at::text, 1, 10) AS "day", ss.customer_name AS "customerName"
         FROM sofa_sets ss
        WHERE ss.departmentCode = 'UPHOLSTERY'
          AND ss.set_at IS NOT NULL
          AND substr(ss.set_at::text, 1, 10) >= ?
          AND substr(ss.set_at::text, 1, 10) <= ?`,
    )
    .bind(from, orgId, from, to)
    .all<{ day: string | null; customerName: string | null }>();
  return (res.results ?? []).filter((r) => r.day).map((r) => ({ day: String(r.day), customerName: r.customerName || "—" }));
}

export const USUAL_WORKING_DAYS = 12;

/** Each department's average per working day over the last USUAL_WORKING_DAYS
 *  before `today`. A working day = a Monday–Saturday on which the plant
 *  completed anything; a Sunday never counts, even when someone closed a card
 *  on it (owner 2026-11-12: 「礼拜天剔除」). A department's quiet day counts
 *  as 0 — the average is what the department does on a plant day. */
export function usualDays(days: DeptDayCount[], today: string): Map<string, { bed: number; sofa: number }> {
  const isSunday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay() === 0;
  const dates = [...new Set(days.filter((d) => d.date < today && !isSunday(d.date) && d.bedframeUnits + d.sofaSets > 0).map((d) => d.date))]
    .sort()
    .slice(-USUAL_WORKING_DAYS);
  const win = new Set(dates);
  const n = dates.length || 1;
  const sums = new Map<string, { bed: number; sofa: number }>();
  for (const d of days) {
    if (!win.has(d.date)) continue;
    const s = sums.get(d.dept) ?? { bed: 0, sofa: 0 };
    s.bed += d.bedframeUnits;
    s.sofa += d.sofaSets;
    sums.set(d.dept, s);
  }
  const r1 = (x: number) => Math.round(x * 10) / 10;
  return new Map([...sums].map(([k, v]) => [k, { bed: r1(v.bed / n), sofa: r1(v.sofa / n) }]));
}

/** The period's count plus each department's 12-working-day average, one row per department that has any. */
export function shapeDeptCompleted(
  range: Map<string, { bedframeUnits: number; sofaSets: number }>,
  days: DeptDayCount[],
  today: string,
): DeptCompleted[] {
  const usual = usualDays(days, today);
  const depts = new Set<string>([...range.keys(), ...usual.keys()]);
  return [...depts].map((dept) => {
    const r = range.get(dept) ?? { bedframeUnits: 0, sofaSets: 0 };
    const u = usual.get(dept) ?? { bed: 0, sofa: 0 };
    return { dept, bedframeUnits: r.bedframeUnits, sofaSets: r.sofaSets, usualBedframe: u.bed, usualSofa: u.sofa };
  });
}

// ---- Production value beside the counts (owner 2026-11-12) -----------------
// Department Revenue's own rows and rule (dept-revenue.ts loadDeptRevenue):
// an order's full value when this department's last card for it closes.
// Outsourced work counted, like the piece counts above.
// Accessory value too (owner 2026-11-20 「要算配件」): with it Floor Live's value
// equals Department Revenue for the same department and day.
export type CatSen = { bedframeSen: number; sofaSen: number; accessorySen: number };

export function valueByDept(rows: DeptRevenueRow[], from: string, to: string): Map<string, CatSen> {
  const out = new Map<string, CatSen>();
  for (const r of rows) {
    if (r.date < from || r.date > to) continue;
    const v = out.get(r.deptCode) ?? { bedframeSen: 0, sofaSen: 0, accessorySen: 0 };
    if (r.category === "BEDFRAME") v.bedframeSen += r.totalSen;
    else if (r.category === "SOFA") v.sofaSen += r.totalSen;
    else if (r.category === "ACCESSORY") v.accessorySen += r.totalSen;
    out.set(r.deptCode, v);
  }
  return out;
}

/** Key `${dept}|${date}`. */
export function valueByDay(rows: DeptRevenueRow[]): Map<string, CatSen> {
  const out = new Map<string, CatSen>();
  for (const r of rows) {
    const k = `${r.deptCode}|${r.date}`;
    const v = out.get(k) ?? { bedframeSen: 0, sofaSen: 0, accessorySen: 0 };
    if (r.category === "BEDFRAME") v.bedframeSen += r.totalSen;
    else if (r.category === "SOFA") v.sofaSen += r.totalSen;
    else if (r.category === "ACCESSORY") v.accessorySen += r.totalSen;
    out.set(k, v);
  }
  return out;
}
