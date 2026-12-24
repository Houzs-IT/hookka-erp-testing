// ---------------------------------------------------------------------------
// Dashboard overview — server-aggregated KPIs for the rebuilt homepage.
//
// One round-trip, 60s KV-cached. Sales/Delivery value figures intentionally
// come from the existing /api/sales-orders/stats + /api/delivery-orders/stats
// (the exact item-level resolver) — this endpoint adds the things that had
// NO aggregation before: production summary, purchasing summary, fabric cost
// per meter (consumption basis), AOV by customer × category, top sellers by
// category, and active headcount.
//
// Mounted at /api/dashboard/overview. Auth-gated globally; tenant-scoped.
// ---------------------------------------------------------------------------
import { employedOnParams, employedOnSql } from "../../lib/employment";
import { loadDeptCompletedByDay, loadUpholsterySofaSets, type DeptDayCount } from "../lib/dept-completed";
import type { SetCount } from "../lib/dept-revenue";
import { todayYmdMY } from "../../lib/utils";
import { Hono, type Context } from "hono";
import { parseDashPeriod } from "../lib/dash-period";
import type { Env } from "../worker";
import { getOrgId } from "../lib/tenant";
import { requireReadOrDashboardTab } from "../lib/rbac";
import { jcMinutesTotal } from "../../lib/job-card-minutes";
import { loadSoLinePriceIndex, priceForItem } from "../lib/do-value";
import { computeFabricNext30ByCategory } from "../lib/fabric-usage";
import { loadFabricFifo } from "../lib/fabric-fifo-data";
import {
  readSnapshot,
  writeSnapshot,
  getDashboardSignature,
  isSnapshotFresh,
  ensureFeedSnapshotTable,
  FEED_MAX_STALE_MS,
  readOverviewFeed,
  TRACKED_TABLES,
} from "../lib/dashboard-snapshot";
import {
  writeStateSnapshot,
  readStateSnapshotForMonth,
  type DashboardStateMetrics,
} from "../lib/dashboard-state-snapshot";
import { workingDaysBack, workingDaysInRange } from "../lib/working-days";
import { outsourceMinutesByDay, punchInHeadcountByDay, type CardCredit, type HeadcountWorker, type PunchRow } from "../../lib/capacity-headcount";
import { ensureProductionOrderPriceColumns, FINISHED_PRODUCTION_ORDERS_CTE, PRODUCTION_ORDER_PRICE_JOINS_SQL, PRODUCTION_ORDER_UNIT_PRICE_SQL } from "../lib/production-revenue";
import { deliveryBucket, sortBuckets } from "../../lib/delivery-bucket";
import {
  allocateDocsByCategory,
  DEPT_REVENUE_ORDER,
  loadDeptRevenue,
  loadInvoiceLines,
  loadSoLines,
  productionByCategory,
  revenueBuckets,
  summarizeDeptRevenue,
} from "../lib/dept-revenue";

// DO statuses that mean goods have shipped — same set the all-time
// "Delivered" figure uses (loadDeliveredItemsValueSen) so This-Month
// Delivered reconciles with it.
const SHIPPED_DO_STATUSES = new Set([
  "LOADED",
  "IN_TRANSIT",
  "DELIVERED",
  "INVOICED",
]);


/** Capacity = average output over this many working days (owner 2026-11-12: two weeks). */
const CAPACITY_WORKING_DAYS = 12;
const app = new Hono<Env>();

// Every table the overview compute reads, here and in the helpers it calls.
// TRACKED_TABLES (the "all" snapshot list) misses the purchasing and stock
// tables this payload also reads.
const OVERVIEW_SOURCE_TABLES = [
  ...TRACKED_TABLES,
  "production_orders",
  "products",
  "consignment_order_items",
  "purchase_orders",
  "purchase_order_items",
  "purchase_invoices",
  "grns",
  "kv_config",
  "attendance_records",
] as const;

function fmtISO(d: Date): string {
  return d.toISOString().split("T")[0];
}

/** Today in Malaysia (UTC+8), YYYY-MM-DD. Workers run on UTC, so a bare
 *  `new Date()` left 00:00–08:00 MYT's completions out of "today" while Floor
 *  Live (Malaysia time) already showed them (owner 2026-11-20: one rule). */
function myTodayISO(): string {
  return todayYmdMY();
}

app.get("/", async (c) => {
  // getOrgId is tenancy, not access: this feed is company revenue, top sellers
  // and plant load, which the owner opened to dashboard viewers only (2026-08-05).
  // A tab-restricted role (PRODUCTION) reads it for its Sales tab cards.
  const denied = await requireReadOrDashboardTab(c, "dashboard", "sales");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const { cached, invalidate } = await import("../lib/kv-cache");

  // Period filter for the sales-derived sections (AOV, Monthly,
  // Top Sellers): "all" or a specific "YYYY-MM". Everything else in
  // the payload is period-independent. Cached per period.
  const periodRaw = c.req.query("period") ?? "all";
  // all | YYYY-MM | YYYY-Qn | YYYY (quarter / year added 2026-10-17).
  const dp = parseDashPeriod(periodRaw);
  const period = dp.key;

  // Command Center month-awareness (2026-06-02). The state-snapshot widgets
  // — Backlog, Active Jobs, Workforce — are point-in-time counts, not sums
  // over the period, so they are NOT reconstructible for a PAST month from
  // current-state-only tables. We (1) capture a daily snapshot of those
  // counts from now on, (2) for a past month serve the stored snapshot when
  // one exists (truthful history), else serve the live value clearly tagged
  // as "live (no history)". The current month and All-time view always serve
  // live — the current value IS truthful for "now". `period` for past months
  // is lexically < the current month prefix (ISO YYYY-MM sorts chronologically).
  const todayISOTop = myTodayISO();
  const currentMonthPrefix = todayISOTop.slice(0, 7);
  const isPastMonth = dp.kind !== "all" && dp.lastYm < currentMonthPrefix;

  // Extract the live STATE metrics from a computed overview payload and
  // upsert today's daily snapshot (idempotent on (org_id, snap_date)).
  // Fire-and-forget via waitUntil so it never slows the response. Only
  // called with a payload that reflects LIVE state (period=all or current
  // month) — a past-month payload may have its state widgets overridden
  // from an older snapshot, which must never be written back as "today".
  const captureTodayState = (payload: Record<string, unknown>): void => {
    try {
      const prod = (payload?.production ?? {}) as Record<string, unknown>;
      const emp = (payload?.employee ?? {}) as Record<string, unknown>;
      const aj = (prod.activeJobs ?? {}) as Record<string, unknown>;
      const metrics: DashboardStateMetrics = {
        backlogMin: Number(prod.backlogMin) || 0,
        backlogDays: Number(prod.backlogDays) || 0,
        backlogByDept: Array.isArray(prod.backlogByDept)
          ? (prod.backlogByDept as unknown[])
          : [],
        backlogGrandMin: Number(prod.backlogGrandMin) || 0,
        activeJobs: {
          bedframeUnits: Number(aj.bedframeUnits) || 0,
          sofaSets: Number(aj.sofaSets) || 0,
          byCustomer: Array.isArray(aj.byCustomer)
            ? (aj.byCustomer as unknown[])
            : [],
        },
        activeHeadcount: Number(emp.activeHeadcount) || 0,
      };
      const write = writeStateSnapshot(
        c.var.DB,
        orgId,
        todayISOTop,
        metrics,
      ).catch((e) =>
        console.warn("[dashboard-state-snapshot] write failed:", e),
      );
      if (c.executionCtx?.waitUntil) c.executionCtx.waitUntil(write);
      else void write;
    } catch (e) {
      console.warn("[dashboard-state-snapshot] capture skipped:", e);
    }
  };

  // PR 1 (2026-05-20) — read-through dashboard snapshot.
  //
  // Three-layer freshness model (see src/api/lib/dashboard-snapshot.ts
  // for the architecture write-up):
  //   1. dashboard_snapshot table — persisted across deploys, data-
  //      change-aware via the built_from column. Checked first.
  //   2. 60s KV cache (the existing `cached(...)` wrapper below) —
  //      smooths out within-minute repeats when the snapshot misses.
  //   3. Full compute — the 27-query path below, ~200ms cold.
  //
  // Snapshot is only used for the default `period=all` view. Specific
  // month filters skip the snapshot and run the compute (those reads
  // are rare — operator usually leaves it on "All").
  // Payload version: bump on every shape change. It keys the KV and feed
  // copies, and the period=all snapshot is only reused when it carries the
  // same version (it is not keyed by it, so a deploy that adds fields would
  // otherwise keep serving the old shape until a source table changed —
  // which is what hid #1538's month split on 2026-11-22).
  const overviewV = "v31"; // v31 (2026-11-22): backlogByDept[].byMonth + activeJobsByMonth; v30: capacityDays outsource/inHouse; v29: punched-in headcount
  if (period === "all") {
    const [snap, sig] = await Promise.all([
      readSnapshot(c.var.DB, orgId),
      // Signature = timestamp AND row count. A deleted order never moves
      // MAX(updated_at), so the tiles kept counting it.
      getDashboardSignature(c.var.DB),
    ]);
    if (
      isSnapshotFresh(snap, sig.maxUpdatedAt, sig.rowCount) &&
      snap &&
      (snap.data as { payloadVersion?: string } | null)?.payloadVersion === overviewV
    ) {
      // Keep the daily state snapshot fresh even when the dashboard_snapshot
      // stays valid all day (so a quiet-data day still records its row).
      captureTodayState(snap.data);
      return c.json({ success: true, ...snap.data });
    }
  }

  // v24 (2026-10-17): customer Total / concentration = whole SO value (accessories included).
  // v23 (2026-08-14, BUG-2026-08-13-142): payload gained `customerConcentration`.
  // A pre-fix body has no such key, and the card would render "—" until the 60s
  // TTL rolled; bumping the version makes that window zero.
  // A reader that cannot ask again (board report, MCP summaries) sends dayCopy=1:
  // it gets a copy built today, in a KV entry of its own.
  const crossDayCopy = c.req.query("dayCopy") !== "1";
  const kvKey = `dashboard:overview:${orgId}:${overviewV}:${period}${crossDayCopy ? "" : ":day"}`;
  const computeOverview = async () => {
    const db = c.var.DB;
    // Malaysia's date at 00:00 (Workers' local clock is UTC) — owner 2026-11-20.
    const today = new Date(`${myTodayISO()}T00:00:00`);
    // The two flow KPIs (Sales + Delivered) reflect the SELECTED period:
    //   - a specific month  → that month's total (reconstructible from the
    //     SO date / DO delivered date; all source rows load unfiltered),
    //   - All-time          → the cumulative total across every month.
    // Delivered is keyed on the DO dispatch date (when goods shipped) so the
    // dashboard agrees with the invoices, which are dated by dispatch.
    // The point-in-time state KPIs (Outstanding / Pending / Plant Load) are
    // NOT period-scoped — they always reflect "now" and are tagged live.
    const kpiAllTime = period === "all";
    // The month before the selected one, for the Purchasing side-by-side. On
    // all-time there is no "previous", so it points at nothing and the card
    // renders only the total.
    const prevPeriod = dp.prevKey;
    const yesterdayISO = (() => {
      const y = new Date(today);
      y.setDate(y.getDate() - 1);
      return fmtISO(y);
    })();
    // Last 7 calendar days ending yesterday (for the Completed list).
    const last7StartISO = (() => {
      const d = new Date(today);
      d.setDate(d.getDate() - 7);
      return fmtISO(d);
    })();
    // Last 30 days (for category-specific fabric Past-30 actuals).
    const last30StartISO = (() => {
      const d = new Date(today);
      d.setDate(d.getDate() - 30);
      return fmtISO(d);
    })();

    // Month-window bounds for the rolling widgets that DO honour the
    // selected month (Revenue chart, Completed list, Daily Capacity).
    // `period` is already validated as "YYYY-MM" or "all" (line ~56).
    //   - All-time            → bounds unused (each widget keeps its own
    //                           rolling window: last 12 weeks / 7 days /
    //                           7 working days).
    //   - Current month       → [1st .. TODAY]. Owner request 2026-06-10
    //                           ("今天明明已经是 10 号了,为什么还没有呈现 10 号
    //                           的数据") — the chart/list must include the
    //                           in-progress day, not stop at yesterday.
    //                           Today's point simply grows as the day fills.
    //   - Past month          → [1st .. last calendar day of that month].
    const monthScope = (() => {
      if (dp.kind === "all") return null;
      // A quarter / year spans several months: first day of the first month
      // to the last day of the last one.
      const first = dp.startISO;
      const lastDay = dp.lastDayISO;
      const todayISO = fmtISO(new Date(today));
      const end = isPastMonth
        ? lastDay
        : todayISO < lastDay
          ? todayISO
          : lastDay;
      return { start: first, end, lastDay };
    })();

    // Completed-widget date bounds (per widget 2 of the month-aware plan):
    //   - "Completed" headline keeps the live "yesterday" figure for
    //     all-time / current month; for a PAST month it shows that month's
    //     LAST day's completions (there is no "yesterday" inside history).
    //   - The per-day drill-down list spans last-7-days for all-time /
    //     current, or the whole selected month otherwise.
    const completedHeadlineDate =
      isPastMonth && monthScope ? monthScope.lastDay : yesterdayISO;
    const completedRangeStart = monthScope ? monthScope.start : last7StartISO;
    const completedRangeEnd = monthScope ? monthScope.end : yesterdayISO;

    // Public holidays (kv_config['public_holidays'], maintained on the
    // Employees → Public Holidays panel). Excluded from the working-day
    // window below so a 0-production holiday doesn't deflate the daily-
    // capacity average. Mirrors the Planning page. — Wei Siang 2026-05-29
    const holidaySet = new Set<string>();
    {
      const hrow = await db
        .prepare("SELECT value FROM kv_config WHERE key = ?")
        .bind("public_holidays")
        .first<{ value: string }>();
      if (hrow?.value) {
        try {
          const arr = JSON.parse(hrow.value);
          if (Array.isArray(arr)) {
            for (const d of arr) {
              if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) holidaySet.add(d);
            }
          }
        } catch {
          // Malformed list → behave as before (Sundays-only exclusion).
        }
      }
    }

    // The two working-day windows (rolling 7 for Backlog, the Daily-Capacity
    // window) are built further down, right after the job cards load: a
    // Sunday / public holiday counts only when production happened on it
    // (owner 2026-10-15), and that needs the job cards. See lib/working-days.

    await ensureProductionOrderPriceColumns(db);
    const [
      jcRes,
      activeJobsRes,
      poOpenRes,
      poSpendRes,
      poOutRes,
      poPendRes,
      grnQcRes,
      topSupRes,
      piSpendRes,
      topSupPiRes,
      soAggRes,
      catTopRes,
      sofaLineRes,
      invMonthRes,
      prodRevRes,
      soPriceIdx,
      delivItemsRes,
      delivDoRes,
      compYestRes,
      compLast7Res,
      compRangeRes,
      backlogJcRes,
      headRes,
      sofaSetRows,
    ] = await Promise.all([
      db
        .prepare(
          "SELECT status, departmentCode, estMinutes, actualMinutes, wipQty, completedDate, dueDate, pic1Id, pic2Id FROM job_cards WHERE orgId = ?",
        )
        .bind(orgId)
        .all<{
          status: string;
          departmentCode: string | null;
          estMinutes: number | null;
          actualMinutes: number | null;
          wipQty: number | null;
          completedDate: string | null;
          dueDate: string | null;
          pic1Id: string | null;
          pic2Id: string | null;
        }>(),
      // Active Jobs — still-in-production POs, split Bedframe (units =
      // qty) vs Sofa (sets = distinct orders, consignment too), with the customer for the
      // click-through breakdown.
      //
      // "Still in production" cannot be read off the production order alone.
      // Owner 2026-08-05: "你确定有 60 套还在 pending 没做好吗？" — no. On prod
      // 59 of the 300 non-terminal production orders belong to a sales order
      // that is already INVOICED, SHIPPED or CLOSED: the goods left the factory
      // and nobody went back to close the job card. Counting those inflated the
      // figure to 125 units / 60 sets when the real in-flight work is 98 / 49,
      // and carried the same padding into the backlog hours and the queue days.
      //
      // So the sales order gets a say. A production order with NO sales order
      // (consignment or stock build) has nothing to check and stays counted —
      // dropping it would hide real work rather than finished work.
      db
        .prepare(
          // Grouped by the order's customer delivery date too (owner
          // 2026-11-22: split by delivery month). One order has one delivery
          // date, so the DISTINCT order count never spans two groups.
          `SELECT po.itemCategory AS "cat",
                  po.customerName AS "customerName",
                  substr(COALESCE(so.customerDeliveryDate::text, co.customerDeliveryDate::text, ''), 1, 10) AS "deliveryDate",
                  COALESCE(SUM(po.quantity),0) AS "units",
                  COUNT(DISTINCT COALESCE(po.salesOrderId, po.consignmentOrderId, po.id)) AS "sos"
             FROM production_orders po
             LEFT JOIN sales_orders so ON so.id = po.salesOrderId
             LEFT JOIN consignment_orders co ON co.id = po.consignmentOrderId
            WHERE po.orgId = ? AND po.status NOT IN ('COMPLETED','CANCELLED')
              AND (so.status IS NULL
                   OR so.status NOT IN ('INVOICED','SHIPPED','DELIVERED','CLOSED'))
            GROUP BY po.itemCategory, po.customerName, 3`,
        )
        .bind(orgId)
        .all<{
          cat: string | null;
          customerName: string | null;
          deliveryDate: string | null;
          units: number;
          sos: number;
        }>(),
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM purchase_orders WHERE orgId = ? AND status NOT IN ('RECEIVED','CLOSED','CANCELLED')",
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          // Owner 2026-06-27: scope spend to the SELECTED period (was hardcoded
          // to the current calendar month via monthStart, so it ignored the
          // dashboard period selector — June's spend showed even on 2026-04/05).
          `SELECT COALESCE(SUM(totalSen),0) AS v FROM purchase_orders WHERE orgId = ? AND status != 'CANCELLED'${kpiAllTime ? "" : ` AND substr(orderDate::text, 1, 7) IN (${dp.monthsSql})`}`,
        )
        .bind(orgId)
        .first<{ v: number }>(),
      db
        .prepare(
          `SELECT COALESCE(SUM((poi.quantity - poi.receivedQty) * poi.unitPriceSen),0) AS v
             FROM purchase_order_items poi
             JOIN purchase_orders p ON p.id = poi.purchaseOrderId
            WHERE p.orgId = ? AND p.status NOT IN ('RECEIVED','CLOSED','CANCELLED')
              AND poi.quantity > poi.receivedQty`,
        )
        .bind(orgId)
        .first<{ v: number }>(),
      db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM purchase_order_items poi
             JOIN purchase_orders p ON p.id = poi.purchaseOrderId
            WHERE p.orgId = ? AND p.status NOT IN ('RECEIVED','CLOSED','CANCELLED')
              AND poi.receivedQty < poi.quantity`,
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM grns WHERE orgId = ? AND qcStatus = 'PENDING'",
        )
        .bind(orgId)
        .first<{ n: number }>(),
      db
        .prepare(
          // Aliases that aren't real DB columns MUST be double-quoted.
          // Postgres folds an unquoted `AS spendSen` to `spendsen`; the
          // snake→camel result mapper then can't reproduce `spendSen`, so
          // r.spendSen reads back undefined → 0 (the same bug that zeroed
          // Top Sellers). Double quotes make Postgres keep the exact name.
          `SELECT supplierName AS name, COALESCE(SUM(totalSen),0) AS "spendSen"
             FROM purchase_orders
            WHERE orgId = ? AND status != 'CANCELLED'${kpiAllTime ? "" : ` AND substr(orderDate::text, 1, 7) IN (${dp.monthsSql})`}
            GROUP BY supplierName
            ORDER BY COALESCE(SUM(totalSen),0) DESC
            LIMIT 5`,
        )
        .bind(orgId)
        .all<{ name: string; spendSen: number }>(),
      // Purchase-INVOICE spend, this period and the one before it, plus the
      // top suppliers by invoiced amount.
      //
      // Owner 2026-08-05: "Purchasing 这一边也可以显示这一个月的、last month 的，
      // 然后列出来 Top 5 supplier by PI amount." A purchase ORDER is what was
      // committed; a purchase INVOICE is what was actually billed, and the two
      // diverge — August has RM 99,665 of orders against a single RM 4,800
      // invoice, while July has RM 179,329 invoiced. One month alone reads as
      // a collapse; next to its predecessor it reads as invoicing lag.
      //
      // `amount_sen` is the canonical total. subtotal+tax agrees with it on
      // recent months and NOT on older ones (2026-06: 201,626 vs 93,581),
      // because those columns were backfilled later — so the sum must not be
      // rebuilt from them.
      db
        .prepare(
          `SELECT substr(invoiceDate::text, 1, 7) AS "ym",
                  COALESCE(SUM(amountSen),0) AS "spendSen"
             FROM purchase_invoices
            WHERE orgId = ? AND status != 'CANCELLED'
              AND substr(invoiceDate::text, 1, 7) IN (${[...dp.months, ...dp.prevMonths].map((m) => `'${m}'`).join(",") || "''"})
            GROUP BY substr(invoiceDate::text, 1, 7)`,
        )
        .bind(orgId)
        .all<{ ym: string; spendSen: number }>(),
      db
        .prepare(
          `SELECT supplierName AS "name",
                  COALESCE(SUM(amountSen),0) AS "spendSen",
                  COUNT(*) AS "invoices"
             FROM purchase_invoices
            WHERE orgId = ? AND status != 'CANCELLED'
              ${kpiAllTime ? "" : `AND substr(invoiceDate::text, 1, 7) IN (${dp.monthsSql})`}
            GROUP BY supplierName
            ORDER BY COALESCE(SUM(amountSen),0) DESC
            LIMIT 5`,
        )
        .bind(orgId)
        .all<{ name: string; spendSen: number; invoices: number }>(),
      // Per-SO aggregate (confirmed orders only). Drives BOTH the AOV
      // table and the monthly Bedframe-units / Sofa-sets card:
      //   - bedframe is sold per piece → keep its line value & qty
      //   - sofa is sold per SET → one SO = one set; the set's price is
      //     the whole SO total (incl. pillows/accessories) per Wei Siang
      // companySODate (the official SO date) drives the monthly buckets.
      // NOTE every non-column alias is double-quoted on purpose.
      db
        .prepare(
          `SELECT so.id AS "soId",
                  so.customerName AS "custName",
                  substr(so.companySODate::text, 1, 7) AS "ym",
                  so.totalSen AS "soTotalSen",
                  COALESCE(SUM(CASE WHEN si.itemCategory = 'BEDFRAME' THEN si.lineTotalSen ELSE 0 END),0) AS "bfValueSen",
                  COALESCE(SUM(CASE WHEN si.itemCategory = 'BEDFRAME' THEN si.quantity ELSE 0 END),0) AS "bfQty",
                  MAX(CASE WHEN si.itemCategory = 'SOFA' THEN 1 ELSE 0 END) AS "hasSofa"
             FROM sales_orders so
             JOIN sales_order_items si ON si.salesOrderId = so.id
            WHERE so.orgId = ? AND so.status NOT IN ('DRAFT','CANCELLED','ON_HOLD')
            GROUP BY so.id, so.customerName, so.companySODate, so.totalSen`,
        )
        .bind(orgId)
        .all<{
          soId: string;
          custName: string;
          ym: string | null;
          soTotalSen: number;
          bfValueSen: number;
          bfQty: number;
          hasSofa: number;
        }>(),
      // Top sellers — BEDFRAME by product code (qty basis), also split
      // by customer for the click-through. Accessory dropped per Wei
      // Siang (not wanted on the dashboard).
      db
        .prepare(
          `SELECT si.productCode AS "productCode",
                  so.customerName AS "custName",
                  substr(so.companySODate::text, 1, 7) AS "ym",
                  MAX(si.productName) AS "productName",
                  COALESCE(SUM(si.quantity),0) AS "qtySold",
                  COALESCE(SUM(si.lineTotalSen),0) AS "valueSen"
             FROM sales_order_items si
             JOIN sales_orders so ON so.id = si.salesOrderId
            WHERE so.orgId = ? AND so.status NOT IN ('DRAFT','CANCELLED','ON_HOLD')
              AND si.itemCategory = 'BEDFRAME'
            GROUP BY si.productCode, so.customerName,
                     substr(so.companySODate::text, 1, 7)`,
        )
        .bind(orgId)
        .all<{
          productCode: string;
          custName: string | null;
          ym: string | null;
          productName: string;
          qtySold: number;
          valueSen: number;
        }>(),
      // Sofa lines — grouped into models in JS (model = the number
      // prefix of the product code, e.g. 5530-1A(RHF) → 5530). Value
      // per set = whole SO total, counted once per SO.
      db
        .prepare(
          `SELECT si.salesOrderId AS "soId", si.productCode AS "productCode",
                  so.customerName AS "custName", so.totalSen AS "soTotalSen",
                  substr(so.companySODate::text, 1, 7) AS "ym"
             FROM sales_order_items si
             JOIN sales_orders so ON so.id = si.salesOrderId
            WHERE so.orgId = ? AND so.status NOT IN ('DRAFT','CANCELLED','ON_HOLD')
              AND si.itemCategory = 'SOFA'`,
        )
        .bind(orgId)
        .all<{
          soId: string;
          productCode: string;
          custName: string | null;
          soTotalSen: number;
          ym: string | null;
        }>(),
      // Invoiced per month — by invoiceDate, every invoice except
      // CANCELLED (incl. DRAFT, per Wei Siang: all current invoices are
      // still DRAFT, so excluding them would leave the line empty).
      db
        .prepare(
          `SELECT substr(invoiceDate::text, 1, 7) AS "ym",
                  COALESCE(SUM(totalSen),0) AS "revenueSen"
             FROM invoices
            WHERE orgId = ? AND status != 'CANCELLED'
              AND invoiceDate IS NOT NULL
            GROUP BY substr(invoiceDate::text, 1, 7)
            ORDER BY substr(invoiceDate::text, 1, 7)`,
        )
        .bind(orgId)
        .all<{ ym: string | null; revenueSen: number }>(),
      // Production revenue per month — EXACT mirror of the Employee
      // page's /production-revenue gate: a PO's revenue is recognised
      // the month its LAST upholstery job card completes (all UPH JCs
      // COMPLETED/TRANSFERRED), priced by PRODUCTION_ORDER_UNIT_PRICE_SQL,
      // × qty. Same SQL as working-hour-entries.ts so the two
      // screens reconcile.
      db
        .prepare(
          `WITH ${FINISHED_PRODUCTION_ORDERS_CTE}
           SELECT substr(per_po.unit_completed_at::text, 1, 7) AS "ym",
                  COALESCE(SUM(${PRODUCTION_ORDER_UNIT_PRICE_SQL} * po.quantity),0) AS "revenueSen"
             FROM per_po
             JOIN production_orders po ON po.id = per_po.productionOrderId
             ${PRODUCTION_ORDER_PRICE_JOINS_SQL}
            WHERE po.orgId = ?
              AND po.itemCategory IN ('SOFA','BEDFRAME','ACCESSORY')
              AND per_po.unit_completed_at IS NOT NULL
            GROUP BY substr(per_po.unit_completed_at::text, 1, 7)
            ORDER BY substr(per_po.unit_completed_at::text, 1, 7)`,
        )
        .bind(orgId)
        .all<{ ym: string | null; revenueSen: number }>(),
      // Both production-revenue queries above are org-scoped on the PRODUCTION
      // ORDER (`po.orgId`), which they were not until 2026-08-05. Harmless on a
      // single-tenant prod and invisible in every figure today — which is
      // exactly why it would have shipped as a cross-tenant revenue leak the
      // day a second org existed. Every other list query in this file already
      // binds orgId; these two were the outliers.
      // SO-line price index — exact per-item price resolver (same one
      // the DO/invoice path uses) for This-Month Delivered.
      loadSoLinePriceIndex(db, orgId),
      db
        .prepare(
          "SELECT deliveryOrderId, productionOrderId, productCode, quantity FROM delivery_order_items WHERE orgId = ?",
        )
        .bind(orgId)
        .all<{
          deliveryOrderId: string;
          productionOrderId: string | null;
          productCode: string | null;
          quantity: number;
        }>(),
      db
        .prepare(
          "SELECT id, salesOrderId, status, deliveredAt, dispatchedAt, created_at FROM delivery_orders WHERE orgId = ?",
        )
        .bind(orgId)
        .all<{
          id: string;
          salesOrderId: string | null;
          status: string;
          deliveredAt: string | null;
          dispatchedAt: string | null;
          created_at: string | null;
        }>(),
      // Completed YESTERDAY — POs whose LAST upholstery JC completed
      // yesterday (same per_po gate as production revenue). Bedframe =
      // units (qty), Sofa = sets (distinct SO), + customer for the
      // click-through.
      db
        .prepare(
          `WITH ${FINISHED_PRODUCTION_ORDERS_CTE}
           SELECT po.itemCategory AS "cat",
                  po.customerName AS "customerName",
                  COALESCE(SUM(po.quantity),0) AS "units",
                  COUNT(DISTINCT po.salesOrderId) AS "sos"
             FROM per_po
             JOIN production_orders po ON po.id = per_po.productionOrderId
            WHERE po.orgId = ?
              AND substr(per_po.unit_completed_at::text, 1, 10) = ?
            GROUP BY po.itemCategory, po.customerName`,
        )
        .bind(orgId, completedHeadlineDate)
        .all<{
          cat: string | null;
          customerName: string | null;
          units: number;
          sos: number;
        }>(),
      // Completed in the LAST 7 DAYS (or the selected month) — per
      // completion date, Bedframe units + Sofa sets (no customer split).
      // Same per_po gate.
      db
        .prepare(
          `WITH ${FINISHED_PRODUCTION_ORDERS_CTE}
           SELECT substr(per_po.unit_completed_at::text, 1, 10) AS "d",
                  COALESCE(SUM(CASE WHEN po.itemCategory = 'BEDFRAME'
                                    THEN po.quantity ELSE 0 END),0) AS "bfUnits",
                  COUNT(DISTINCT CASE WHEN po.itemCategory = 'SOFA'
                                      THEN po.salesOrderId END) AS "sofaSets"
             FROM per_po
             JOIN production_orders po ON po.id = per_po.productionOrderId
            WHERE po.orgId = ?
              AND substr(per_po.unit_completed_at::text, 1, 10) >= ?
              AND substr(per_po.unit_completed_at::text, 1, 10) <= ?
            GROUP BY substr(per_po.unit_completed_at::text, 1, 10)
            ORDER BY substr(per_po.unit_completed_at::text, 1, 10)`,
        )
        .bind(orgId, completedRangeStart, completedRangeEnd)
        .all<{ d: string | null; bfUnits: number; sofaSets: number }>(),
      // The SAME window, counted once. Sofa sets are a DISTINCT count of sales
      // orders, so summing the per-day series double-counts any order whose
      // sofas finished across two days. August happens to agree either way (9
      // both ways), which is precisely why the bug would have sat unnoticed
      // until a month where it did not.
      db
        .prepare(
          `WITH ${FINISHED_PRODUCTION_ORDERS_CTE}
           SELECT
                  COALESCE(SUM(CASE WHEN po.itemCategory = 'BEDFRAME'
                                    THEN po.quantity ELSE 0 END),0) AS "bfUnits",
                  COUNT(DISTINCT CASE WHEN po.itemCategory = 'SOFA'
                                      THEN po.salesOrderId END) AS "sofaSets"
             FROM per_po
             JOIN production_orders po ON po.id = per_po.productionOrderId
            WHERE po.orgId = ?
              AND substr(per_po.unit_completed_at::text, 1, 10) >= ?
              AND substr(per_po.unit_completed_at::text, 1, 10) <= ?
`,
        )
        .bind(orgId, completedRangeStart, completedRangeEnd)
        .first<{ bfUnits: number; sofaSets: number }>(),
      // Per-JC rows for the Backlog-by-department drill-down — exact
      // mirror of the Planning page's capacityData: needs the JC's dept
      // + its production order's category & status.
      db
        .prepare(
          `SELECT jc.departmentCode AS "dept", jc.status AS "jcStatus",
                  jc.estMinutes AS "estMinutes", jc.actualMinutes AS "actualMinutes",
                  jc.wipQty AS "wipQty", jc.completedDate AS "completedDate",
                  po.itemCategory AS "cat", po.status AS "poStatus",
                  so.status AS "soStatus",
                  COALESCE(so.customerDeliveryDate::text, co.customerDeliveryDate::text) AS "deliveryDate"
             FROM job_cards jc
             JOIN production_orders po ON po.id = jc.productionOrderId
             LEFT JOIN sales_orders so ON so.id = po.salesOrderId
             LEFT JOIN consignment_orders co ON co.id = po.consignmentOrderId
            WHERE jc.orgId = ?`,
        )
        .bind(orgId)
        .all<{
          dept: string | null;
          jcStatus: string;
          estMinutes: number | null;
          actualMinutes: number | null;
          wipQty: number | null;
          completedDate: string | null;
          cat: string | null;
          poStatus: string;
          soStatus: string | null;
          deliveryDate: string | null;
        }>(),
      // NOTE: `workers` is NOT org-scoped (no org_id column — the workers
      // route never filters by org). Do not add `WHERE orgId = ?` here.
      db
        .prepare(
          // Employed today by the one rule (owner 2026-11-21): TEST out, a
          // joiner from their join date, a leaver through their last day.
          `SELECT departmentCode AS dept, COUNT(*) AS n FROM workers WHERE ${employedOnSql("")} GROUP BY departmentCode`,
        )
        .bind(...employedOnParams(myTodayISO()))
        .all<{ dept: string; n: number }>(),
      // Sofa SETS completed, Floor Live's rule (an order = one set, on the day
      // its last sofa production order finishes Upholstery), over the headline
      // day and the drill window (owner 2026-11-20).
      loadUpholsterySofaSets(
        db,
        orgId,
        completedHeadlineDate < completedRangeStart ? completedHeadlineDate : completedRangeStart,
        completedHeadlineDate > completedRangeEnd ? completedHeadlineDate : completedRangeEnd,
      ),
    ]);

    // ---- Working-day windows (owner 2026-10-15) ----
    // A day counts toward the per-day averages when it is Mon–Sat and not a
    // public holiday, OR when production happened on it (a worked Sunday /
    // holiday is pulled in; an idle one never deflates the average).
    const workedDays = new Set<string>();
    for (const jc of jcRes.results ?? []) {
      if ((jc.status === "COMPLETED" || jc.status === "TRANSFERRED") && jc.completedDate) {
        if (jcMinutesTotal(jc.actualMinutes ?? jc.estMinutes ?? 0, jc) > 0) {
          workedDays.add(String(jc.completedDate).slice(0, 10));
        }
      }
    }
    const yesterdayISOForWindows = fmtISO(new Date(new Date(today).getTime() - 24 * 60 * 60 * 1000));
    // Rolling 7 most-recent COMPLETE working days, ending YESTERDAY — same
    // window the Planning page uses. This ALWAYS drives the Backlog "days of
    // queue" figure (`backlogDays`), a point-in-time state metric, so it is
    // NOT re-scoped by the selected month.
    // Owner 2026-11-12: capacity averages over the last 12 working days (two
    // weeks, Mon–Sat) instead of 7 — steadier; a busy or quiet day moves it less.
    // (The variable keeps its old name; the window is CAPACITY_WORKING_DAYS.)
    const rolling7Days = workingDaysBack(yesterdayISOForWindows, CAPACITY_WORKING_DAYS, holidaySet, workedDays);
    const rolling7Set = new Set(rolling7Days);
    // Daily-Capacity widget window. The widget's average divisor is
    // `windowDays.length`.
    //   - All-time → identical to the rolling 7 above.
    //   - A selected month → every working day in [monthScope.start ..
    //     monthScope.end]; the divisor is that month's working-day COUNT.
    //     Capacity averaging counts COMPLETE days only: the in-progress today
    //     is excluded (it deflated the month average all day long — owner
    //     audit 2026-07-11). monthScope.end itself stays "today" because the
    //     Completed widgets DO want today's completions.
    let windowDays: string[];
    if (monthScope) {
      const capEnd =
        monthScope.end === fmtISO(new Date(today)) && !isPastMonth
          ? yesterdayISOForWindows
          : monthScope.end;
      windowDays = workingDaysInRange(monthScope.start, capEnd, holidaySet, workedDays);
    } else {
      windowDays = rolling7Days;
    }
    const windowSet = new Set(windowDays);

    // ---- Production ----
    let capacityMin = 0; // capacity over the Daily-Capacity widget window
    let capacityMin7 = 0; // capacity over the rolling 7 working days (Backlog)
    const capByDay = new Map<string, number>();
    // Distinct workers (PIC1/PIC2 ids) credited on the job cards COMPLETED
    // each day — the denominator for the per-worker capacity figure in the
    // Daily Capacity drill-down. Same job-card set that feeds capByDay, so
    // capacity ÷ workers is internally consistent.
    const workersByDay = new Map<string, Set<string>>();
    // Each window card's minutes + PICs, to take outsource minutes out of the
    // per-worker figure (owner 2026-11-18).
    const capCards: CardCredit[] = [];
    for (const jc of jcRes.results ?? []) {
      // jcMinutesTotal applies ×wipQty for normal depts and skips it for
      // FAB_CUT (estMinutes/actualMinutes is already the per-SET total there),
      // so the capacity + backlog minutes aren't 3× inflated for FAB_CUT.
      const done = jc.status === "COMPLETED" || jc.status === "TRANSFERRED";
      if (done && jc.completedDate) {
        const mins = jcMinutesTotal(jc.actualMinutes ?? jc.estMinutes ?? 0, jc);
        // Backlog "days of queue" always uses the rolling 7-working-day
        // capacity — it is a point-in-time state metric, never re-scoped.
        if (rolling7Set.has(jc.completedDate)) capacityMin7 += mins;
        if (windowSet.has(jc.completedDate)) {
          capacityMin += mins;
          capByDay.set(
            jc.completedDate,
            (capByDay.get(jc.completedDate) ?? 0) + mins,
          );
          let wset = workersByDay.get(jc.completedDate);
          if (!wset) {
            wset = new Set<string>();
            workersByDay.set(jc.completedDate, wset);
          }
          if (jc.pic1Id) wset.add(jc.pic1Id);
          if (jc.pic2Id) wset.add(jc.pic2Id);
          capCards.push({ date: jc.completedDate, minutes: mins, pic1Id: jc.pic1Id, pic2Id: jc.pic2Id });
        }
      }
      // (The old all-JC backlogMin accumulation was removed 2026-07-11: the
      // headline backlog now derives from backlogGrandMin — the per-dept,
      // PO-filtered SOFA+BEDFRAME total — so gauge == drill-down == Planning.)
    }
    // Widget divisor = the window's working-day count (7 for all-time /
    // current; the month's working days for a selected month). Guard the
    // empty-window case (e.g. the 1st of the current month, no complete day
    // yet) so we never divide by zero.
    const capacityDivisor = windowDays.length || 1;
    const dailyCapacityMin = Math.round(capacityMin / capacityDivisor);
    // Backlog days uses the rolling-7 capacity (state metric — unchanged by
    // the month selector). Divisor stays a fixed 7. The headline DAYS figure
    // itself is derived BELOW from backlogGrandMin (the per-dept, PO-filtered
    // SOFA+BEDFRAME total) so gauge == drill-down == Planning — the old
    // all-JC numerator made the gauge read higher than both (9.4d vs 9.1d,
    // owner tally audit 2026-07-11).
    // Daily Capacity drill-down: the widget window's working days, oldest
    // first (rolling 7 for all-time / current; the month for a selection).
    // Workers = everyone who PUNCHED IN that day, helpers included, outsource
    // excluded (owner 2026-11-17) — capacityDays[].workers. The job-card PIC
    // count is kept as `picWorkers` for reference. A failed read falls back to
    // the PIC count rather than breaking the feed.
    let punchByDay: Map<string, number> | null = null;
    let outsourceByDay: Map<string, number> | null = null;
    if (windowDays.length) {
      try {
        const marks = windowDays.map(() => "?").join(",");
        const [punchRes, wRes] = await Promise.all([
          db
            .prepare(
              `SELECT employee_id AS "employeeId", date::text AS date, clock_in::text AS "clockIn"
                 FROM attendance_records
                WHERE org_id = ? AND clock_in IS NOT NULL AND date::text IN (${marks})`,
            )
            .bind(orgId, ...windowDays)
            .all<PunchRow>(),
          db.prepare("SELECT id, empNo, name, isOutsource FROM workers").all<Record<string, unknown>>(),
        ]);
        const workers: HeadcountWorker[] = (wRes.results ?? []).map((r) => ({
          id: String(r.id),
          empNo: (r.empNo ?? r.emp_no) as string | null,
          name: r.name as string | null,
          isOutsource: r.isOutsource ?? r.is_outsource,
        }));
        const punches: PunchRow[] = (punchRes.results ?? []).map((r) => {
          const x = r as unknown as Record<string, unknown>;
          return { employeeId: (x.employeeId ?? x.employee_id) as string, date: x.date as string, clockIn: x.clockIn ?? x.clock_in };
        });
        punchByDay = punchInHeadcountByDay(punches, workers);
        // Outsource are not in the headcount, so their minutes leave the
        // per-worker numerator too: inHouseMinutes = minutes − outsourceMinutes.
        outsourceByDay = outsourceMinutesByDay(capCards, workers);
      } catch (e) {
        console.warn("[dashboard-overview] punch-in headcount failed, using job-card PICs:", e);
      }
    }
    const capacityDays = [...windowDays]
      .sort((a, b) => a.localeCompare(b))
      .map((date) => {
        const picWorkers = workersByDay.get(date)?.size ?? 0;
        const minutes = capByDay.get(date) ?? 0;
        const outsourceMinutes = Math.min(minutes, outsourceByDay?.get(date) ?? 0);
        return {
          date,
          minutes,
          outsourceMinutes,
          inHouseMinutes: minutes - outsourceMinutes,
          workers: punchByDay ? (punchByDay.get(date) ?? 0) : picWorkers,
          picWorkers,
        };
      });
    const capacityWorkersSource: "punch-in" | "job-card-pic" = punchByDay ? "punch-in" : "job-card-pic";

    // ---- Backlog per department (mirror of Planning capacityData) ----
    // Same list + flow order as the progressive-revenue table (dept-revenue.ts),
    // so departments added later (Foam Cutting, Fibre) appear here too.
    const DEPARTMENTS = DEPT_REVENUE_ORDER.map(({ code, label }) => ({ code, name: label }));
    const backlogRows = backlogJcRes.results ?? [];
    const backlogByDept = DEPARTMENTS.map(({ code, name }) => {
      let windowTotal = 0;
      // Per-category throughput (owner 2026-11-12: "应该除以部门 sofa 的产能"):
      // Sofa queue ÷ the dept's recent SOFA output, Bedframe ÷ its BEDFRAME output.
      let windowSofa = 0;
      let windowBed = 0;
      let sofaMin = 0;
      let bedframeMin = 0;
      // Open minutes per customer-delivery bucket (lib/delivery-bucket), so
      // the dashboard can toggle months like it toggles Sofa / Bedframe.
      const monthMin = new Map<string, { sofaMin: number; bedframeMin: number }>();
      for (const r of backlogRows) {
        if (r.dept !== code) continue;
        // r.dept is the JC's departmentCode; jcMinutesTotal skips the ×wipQty
        // for FAB_CUT (already a per-SET total) and applies it for every other
        // dept — keeps this per-dept backlog consistent with the cost cascade.
        const jc = { departmentCode: r.dept, wipQty: r.wipQty };
        if (
          (r.jcStatus === "COMPLETED" || r.jcStatus === "TRANSFERRED") &&
          r.completedDate &&
          rolling7Set.has(r.completedDate)
        ) {
          const done = jcMinutesTotal(r.actualMinutes ?? r.estMinutes ?? 0, jc);
          windowTotal += done;
          const doneCat = (r.cat ?? "").toUpperCase();
          if (doneCat === "SOFA") windowSofa += done;
          else if (doneCat === "BEDFRAME") windowBed += done;
        }
        // Same exclusion as Active Jobs above: a job card left open on a
        // production order whose sales order already shipped is paperwork, not
        // queued work.
        //
        // Measured honestly, this is SMALL here — those 59 orders carry 2,836
        // open minutes, 3.2% of the 1,457h backlog, moving it 9.3d → 9.0d. An
        // earlier commit message of mine claimed it was why the backlog looked
        // wrong; it is not. The backlog looked wrong because it was divided by
        // a different capacity than the one printed beside it (fixed above).
        // Kept for consistency: the two figures must not disagree about what
        // counts as open.
        const soShipped =
          r.soStatus === "INVOICED" ||
          r.soStatus === "SHIPPED" ||
          r.soStatus === "DELIVERED" ||
          r.soStatus === "CLOSED";
        if (
          (r.poStatus === "IN_PROGRESS" || r.poStatus === "PENDING") &&
          !soShipped &&
          r.jcStatus !== "COMPLETED" &&
          r.jcStatus !== "CANCELLED" &&
          r.jcStatus !== "TRANSFERRED"
        ) {
          const m = jcMinutesTotal(r.estMinutes ?? 0, jc);
          const cat = (r.cat ?? "").toUpperCase();
          if (cat === "SOFA" || cat === "BEDFRAME") {
            const key = deliveryBucket(r.deliveryDate, todayISOTop);
            const e = monthMin.get(key) ?? { sofaMin: 0, bedframeMin: 0 };
            if (cat === "SOFA") { sofaMin += m; e.sofaMin += m; }
            else { bedframeMin += m; e.bedframeMin += m; }
            monthMin.set(key, e);
          }
        }
      }
      // Per-dept capacity keeps its own rolling-7 basis: it is that dept's
      // OWN recent throughput, which is the only sensible denominator for a
      // per-dept queue, and no plant-wide capacity figure is printed beside
      // this table to contradict it. The HEADLINE gauge is different — it sits
      // directly under "Daily Capacity · 190h" and must divide by that, which
      // it now does. Flagged rather than unified: making both use the month
      // would divide a bottleneck dept by three days of its own output and
      // swing the bottleneck ranking on the 1st of every month.
      const dailyCapMin = Math.round(windowTotal / CAPACITY_WORKING_DAYS);
      const sofaCapMin = Math.round(windowSofa / CAPACITY_WORKING_DAYS);
      const bedframeCapMin = Math.round(windowBed / CAPACITY_WORKING_DAYS);
      const totalMin = sofaMin + bedframeMin;
      // Each category on its own capacity; null = that category has queued work
      // but no recent output to measure against ("stalled"), 0 = nothing queued.
      const catDays = (queued: number, cap: number): number | null =>
        queued <= 0 ? 0 : cap > 0 ? Math.round((queued / cap) * 10) / 10 : null;
      const sofaDays = catDays(sofaMin, sofaCapMin);
      const bedframeDays = catDays(bedframeMin, bedframeCapMin);
      // Div-zero guard (owner audit 2026-07-11): a dept with backlog but ZERO
      // completions in the rolling window used to divide by 1 MINUTE, showing
      // thousands of "days" and topping the bottleneck sort. backlogDays = null
      // now means "stalled — no recent throughput to measure against"; the FE
      // renders it as such instead of a fake number.
      // Both categories together = total queued / total capacity (owner
      // 2026-11-12: 「两个都显示时候就拿total 除total」). sofaDays /
      // bedframeDays are for when only one category is shown.
      const backlogDays =
        dailyCapMin > 0 ? Math.round((totalMin / dailyCapMin) * 10) / 10 : null;
      return {
        dept: name,
        sofaMin,
        bedframeMin,
        totalMin,
        dailyCapMin,
        sofaCapMin,
        bedframeCapMin,
        sofaDays,
        bedframeDays,
        backlogDays,
        // Optional in the type: a reconstructed past month has no split.
        byMonth: sortBuckets(monthMin.keys()).map((month) => ({ month, ...monthMin.get(month)! })) as
          { month: string; sofaMin: number; bedframeMin: number }[] | undefined,
      };
    })
      .filter((d) => d.totalMin > 0 || d.dailyCapMin > 0)
      // null (stalled) sorts first — it IS a bottleneck flag, just not a number.
      .sort((a, b) => (b.backlogDays ?? Infinity) - (a.backlogDays ?? Infinity));
    const backlogGrandMin = backlogByDept.reduce(
      (s, d) => s + d.totalMin,
      0,
    );
    // Unified headline (owner tally audit 2026-07-11): SOFA+BEDFRAME work on
    // IN_PROGRESS/PENDING orders ÷ daily capacity — the SAME population the
    // drill-down table and the Planning page use.
    //
    // Divide by the capacity figure PRINTED NEXT TO IT. This used to use the
    // rolling-7 average while the "Daily Capacity" line beside it showed the
    // selected month's, so the card read "9.1d · 1,433h" over "190h" — and
    // 1,433 ÷ 190 is 7.5, not 9.1. Both halves were individually right and the
    // pair was nonsense, with the gap moving whenever the month selector did.
    //
    // Falls back to rolling-7 when the selected window has no capacity yet (a
    // month one working day old), so an early-month view still shows a number
    // instead of dividing by zero.
    const backlogDailyCapacityMin =
      dailyCapacityMin > 0 ? dailyCapacityMin : Math.round(capacityMin7 / CAPACITY_WORKING_DAYS);
    const backlogDays =
      backlogDailyCapacityMin > 0
        ? Math.round((backlogGrandMin / backlogDailyCapacityMin) * 10) / 10
        : 0;

    // ---- Active Jobs (pending) & Completed Yesterday ----
    // Bedframe counts as units (Σ qty); Sofa as sets (distinct SO).
    // Both keep a per-customer list for the click-through.
    const rollUp = (
      rows: {
        cat: string | null;
        customerName: string | null;
        units: number;
        sos: number;
      }[],
    ) => {
      let bedframeUnits = 0;
      let sofaSets = 0;
      const byCust = new Map<
        string,
        { bedframeUnits: number; sofaSets: number }
      >();
      for (const r of rows) {
        const cat = (r.cat ?? "").toUpperCase();
        const cust = r.customerName || "—";
        const u = Number(r.units) || 0;
        const s = Number(r.sos) || 0;
        const e =
          byCust.get(cust) ?? { bedframeUnits: 0, sofaSets: 0 };
        if (cat === "BEDFRAME") {
          bedframeUnits += u;
          e.bedframeUnits += u;
        } else if (cat === "SOFA") {
          sofaSets += s;
          e.sofaSets += s;
        }
        byCust.set(cust, e);
      }
      const byCustomer = [...byCust.entries()]
        .map(([customer, v]) => ({ customer, ...v }))
        .filter((v) => v.bedframeUnits > 0 || v.sofaSets > 0)
        .sort(
          (a, b) =>
            b.bedframeUnits + b.sofaSets - (a.bedframeUnits + a.sofaSets),
        );
      return { bedframeUnits, sofaSets, byCustomer };
    };
    const activeJobs = rollUp(activeJobsRes.results ?? []);
    // Same rows per customer AND delivery bucket, for the month toggles.
    const ajMonth = new Map<string, { customer: string; month: string; bedframeUnits: number; sofaSets: number }>();
    for (const r of activeJobsRes.results ?? []) {
      const cat = (r.cat ?? "").toUpperCase();
      if (cat !== "BEDFRAME" && cat !== "SOFA") continue;
      const customer = r.customerName || "—";
      const month = deliveryBucket(r.deliveryDate, todayISOTop);
      const k = `${customer}|${month}`;
      const e = ajMonth.get(k) ?? { customer, month, bedframeUnits: 0, sofaSets: 0 };
      if (cat === "BEDFRAME") e.bedframeUnits += Number(r.units) || 0;
      else e.sofaSets += Number(r.sos) || 0;
      ajMonth.set(k, e);
    }
    const activeJobsByMonth = [...ajMonth.values()].filter((v) => v.bedframeUnits > 0 || v.sofaSets > 0);
    // Sofa sets from the one set rule (sofaSetRows); the per-PO query keeps
    // the bedframe units.
    const yestSets = new Map<string, number>();
    for (const s of sofaSetRows) if (s.day === completedHeadlineDate) yestSets.set(s.customerName, (yestSets.get(s.customerName) ?? 0) + 1);
    const completedYesterday = rollUp([
      ...(compYestRes.results ?? []).filter((r) => (r.cat ?? "").toUpperCase() !== "SOFA"),
      ...[...yestSets].map(([customerName, sos]) => ({ cat: "SOFA", customerName, units: 0, sos })),
    ]);
    // Completed per day (no customer split). Fill every day so the list is
    // continuous (0 on idle days). Window = last 7 days for all-time /
    // current; the whole selected month otherwise.
    const compByDay = new Map<string, { bf: number; sofa: number }>();
    for (const r of compLast7Res.results ?? []) {
      if (!r.d) continue;
      compByDay.set(r.d, { bf: Number(r.bfUnits) || 0, sofa: 0 });
    }
    let rangeSofaSets = 0;
    for (const s of sofaSetRows) {
      if (s.day < completedRangeStart || s.day > completedRangeEnd) continue;
      rangeSofaSets += 1;
      const v = compByDay.get(s.day) ?? { bf: 0, sofa: 0 };
      v.sofa += 1;
      compByDay.set(s.day, v);
    }
    // Range totals, counted ONCE over the whole window.
    //
    // The headline used to be the per-day series added up, and sofa sets are a
    // DISTINCT count of sales orders — so a sales order whose sofas finished on
    // two days was counted twice. It has not bitten this month (August's daily
    // figures sum to the same 9 the range gives), which is exactly why it would
    // have gone unnoticed until a month where it did.
    const completedLast7: {
      date: string;
      bedframeUnits: number;
      sofaSets: number;
    }[] = [];
    if (monthScope) {
      const cur = new Date(`${monthScope.start}T00:00:00`);
      let guard = 0;
      while (fmtISO(cur) <= monthScope.end && guard < 400) {
        guard++;
        const iso = fmtISO(cur);
        const v = compByDay.get(iso) ?? { bf: 0, sofa: 0 };
        completedLast7.push({
          date: iso,
          bedframeUnits: v.bf,
          sofaSets: v.sofa,
        });
        cur.setDate(cur.getDate() + 1);
      }
    } else {
      for (let i = 7; i >= 1; i--) {
        const d = new Date(today);
        d.setDate(d.getDate() - i);
        const iso = fmtISO(d);
        const v = compByDay.get(iso) ?? { bf: 0, sofa: 0 };
        completedLast7.push({
          date: iso,
          bedframeUnits: v.bf,
          sofaSets: v.sofa,
        });
      }
    }

    // ---- This-Month Delivered (item-level, shipped DOs, this month) ----
    // Mirrors loadDeliveredItemsValueSen but scoped to DOs whose
    // effective date (deliveredAt → dispatchedAt → created_at) is in
    // the current calendar month.
    const doInfo = new Map<
      string,
      { soId: string; shipped: boolean; ym: string }
    >();
    for (const d of delivDoRes.results ?? []) {
      // Ship-month basis: prefer the dispatch date (when goods physically
      // left the factory) over the delivered/sign-off date. The sign-off
      // (deliveredAt) is often back-filled late and bunches goods into the
      // wrong month; dispatch is the reliable "shipped" date and matches the
      // invoice date (invoices are dated by dispatch). Falls back to delivered
      // then created so nothing is dropped. (Wei Siang 2026-06-03.)
      const eff = d.dispatchedAt || d.deliveredAt || d.created_at || "";
      doInfo.set(d.id, {
        soId: d.salesOrderId ?? "",
        shipped: SHIPPED_DO_STATUSES.has(d.status),
        ym: String(eff).slice(0, 7),
      });
    }
    // SO confirm-month lookup (soId -> 'YYYY-MM' of companySODate) for the
    // month-cohort Order Pipeline: "of the orders CONFIRMED this month, how
    // much has shipped" — a same-cohort funnel that cannot exceed 100% (unlike
    // dispatch-month "delivered this month", which folds in prior-month backlog
    // and so overshoots confirmed). Built from the per-SO aggregate.
    const soConfirmYm = new Map<string, string>();
    for (const r of soAggRes.results ?? []) {
      if (r.soId && r.ym) soConfirmYm.set(String(r.soId), String(r.ym));
    }
    let thisMonthDeliveredSen = 0;
    let deliveredOfMonthOrdersSen = 0;
    for (const di of delivItemsRes.results ?? []) {
      const info = doInfo.get(di.deliveryOrderId);
      if (!info || !info.shipped) continue;
      const val =
        priceForItem(
          soPriceIdx,
          di.productionOrderId,
          info.soId,
          di.productCode,
        ) * (di.quantity || 0);
      // "Delivered this month" = shipped BY dispatch month (the KPI tile).
      if (dp.inYm(info.ym)) thisMonthDeliveredSen += val;
      // "Delivered of this month's orders" = the cohort funnel: shipped value
      // whose SO was CONFIRMED in the selected month, regardless of ship date.
      // Cohort key resolves PER ITEM: a CONSOLIDATED DO (header salesOrderId
      // NULL, many SOs on one truck) used to fall out of the funnel entirely,
      // understating the delivered % (owner audit 2026-07-11). The item's own
      // production order → SO link is authoritative; header SO is the fallback.
      const itemSoId =
        (di.productionOrderId
          ? soPriceIdx.poById.get(di.productionOrderId)?.salesOrderId
          : "") || info.soId;
      if (!kpiAllTime && dp.inYm(soConfirmYm.get(itemSoId))) {
        deliveredOfMonthOrdersSen += val;
      }
    }


    // ---- AOV by customer + monthly Bedframe units / Sofa sets ----
    // Bedframe is sold per piece: AOV = Σ bedframe line value ÷ Σ qty.
    // Sofa is sold per SET: one SO = one set, the set's price is the
    // whole SO total; AOV = Σ SO total ÷ number of sofa SOs.
    type AovAcc = {
      bfVal: number;
      bfQty: number;
      soVal: number;
      soSets: number;
      /** Every confirmed SO's whole total (all lines, accessories included). */
      all: number;
    };
    // Period gate: AOV table / Monthly bedframe-sofa / Top Sellers
    // honour the selected period. Monthly Revenue + This-Month KPIs
    // stay period-independent (computed from the full set).
    const inPeriod = (ym: string | null | undefined) => dp.inYm(ym);
    const salesMonthsSet = new Set<string>();
    const aovMap = new Map<string, AovAcc>();
    // Per-customer → per-month AOV accumulator (drill-through: a
    // customer's monthly average, by SO date). Always all months.
    const aovCustMonth = new Map<string, Map<string, AovAcc>>();
    const monthMap = new Map<
      string,
      { bedframeUnits: number; sofaSets: number }
    >();
    // Sales-Order revenue per month (every confirmed SO total, by SO
    // date) — one of the three Monthly Revenue lenses. Period-free.
    const soRevMap = new Map<string, number>();
    for (const r of soAggRes.results ?? []) {
      const name = r.custName || "—";
      const bfVal = Number(r.bfValueSen) || 0;
      const bfQty = Number(r.bfQty) || 0;
      const isSofa = Number(r.hasSofa) === 1;
      if (r.ym) {
        salesMonthsSet.add(r.ym);
        soRevMap.set(
          r.ym,
          (soRevMap.get(r.ym) ?? 0) + (Number(r.soTotalSen) || 0),
        );
        let cm = aovCustMonth.get(name);
        if (!cm) {
          cm = new Map();
          aovCustMonth.set(name, cm);
        }
        const me =
          cm.get(r.ym) ?? { bfVal: 0, bfQty: 0, soVal: 0, soSets: 0, all: 0 };
        me.bfVal += bfVal;
        me.all += Number(r.soTotalSen) || 0;
        me.bfQty += bfQty;
        if (isSofa) {
          me.soVal += Number(r.soTotalSen) || 0;
          me.soSets += 1;
        }
        cm.set(r.ym, me);
      }
      if (!inPeriod(r.ym)) continue;
      const e =
        aovMap.get(name) ?? { bfVal: 0, bfQty: 0, soVal: 0, soSets: 0, all: 0 };
      e.bfVal += bfVal;
      e.all += Number(r.soTotalSen) || 0;
      e.bfQty += bfQty;
      if (isSofa) {
        e.soVal += Number(r.soTotalSen) || 0;
        e.soSets += 1;
      }
      aovMap.set(name, e);
      if (r.ym) {
        const m =
          monthMap.get(r.ym) ?? { bedframeUnits: 0, sofaSets: 0 };
        m.bedframeUnits += bfQty;
        if (isSofa) m.sofaSets += 1;
        monthMap.set(r.ym, m);
      }
    }
    const salesMonths = [...salesMonthsSet].sort((a, b) =>
      b.localeCompare(a),
    );
    // Sales KPI = Σ confirmed-SO total for the selected month, or the
    // cumulative all-month total for All-time. soRevMap is built across all
    // months, so summing its values gives the lifetime confirmed-SO revenue.
    const thisMonthSalesSen = kpiAllTime
      ? [...soRevMap.values()].reduce((a, b) => a + b, 0)
      : dp.months.reduce((a, m) => a + (soRevMap.get(m) ?? 0), 0);
    const aovByCustomer = [...aovMap.entries()]
      .map(([customerName, e]) => ({
        customerName,
        bedframeAvgSen: e.bfQty > 0 ? Math.round(e.bfVal / e.bfQty) : 0,
        bedframeUnits: e.bfQty,
        sofaAvgSen: e.soSets > 0 ? Math.round(e.soVal / e.soSets) : 0,
        sofaSets: e.soSets,
        // The customer's whole confirmed-SO value (every line, accessories
        // included), so "All customers" equals the Sales KPI. The AOV columns
        // stay bedframe-per-unit / sofa-per-set. (Was bfVal + soVal, which
        // dropped accessory lines: RM 2,230 short of the KPI in Oct 2026.)
        totalSen: e.all,
      }))
      .sort((a, b) => b.totalSen - a.totalSen)
      .slice(0, 12);
    // Whole-company AOV (all customers combined).
    const aovCompany = (() => {
      let bfVal = 0,
        bfQty = 0,
        soVal = 0,
        soSets = 0,
        all = 0;
      for (const e of aovMap.values()) {
        all += e.all;
        bfVal += e.bfVal;
        bfQty += e.bfQty;
        soVal += e.soVal;
        soSets += e.soSets;
      }
      return {
        bedframeAvgSen: bfQty > 0 ? Math.round(bfVal / bfQty) : 0,
        bedframeUnits: bfQty,
        sofaAvgSen: soSets > 0 ? Math.round(soVal / soSets) : 0,
        sofaSets: soSets,
        totalSen: all,
      };
    })();

    // ── Customer revenue concentration (BUG-2026-08-13-142) ────────────────
    //
    // Computed HERE, over `aovMap` — every customer with activity in the
    // period — and not in the browser, which only ever receives the top 12
    // rows of `aovByCustomer`. That truncation was the whole defect: the card
    // divided the top-3 subtotal by the sum of those same 12 rows, so the
    // denominator moved with the numerator and "Top 3 = 92%" was mostly an
    // artefact of the slice, not a statement about risk. A concentration
    // figure whose denominator is a leaderboard cannot fall.
    //
    // Owner's ask (2026-08-14) is the standard pair: the LARGEST single
    // customer as a share of total revenue, and the TOP TEN as a share of
    // total revenue — both over ALL customers.
    //
    // `customerCount` travels with each figure so the reader can see the
    // population the percentage was taken over; a share of total is only
    // meaningful next to how many parties that total was split between.
    const concentrationFor = (
      revOf: (e: { bfVal: number; soVal: number; all: number }) => number,
    ) => {
      const revs: { name: string; sen: number }[] = [];
      let totalSen = 0;
      for (const [name, e] of aovMap.entries()) {
        const sen = revOf(e);
        if (sen <= 0) continue;
        revs.push({ name, sen });
        totalSen += sen;
      }
      revs.sort((a, b) => b.sen - a.sen);
      // No revenue at all in the period → null, never 0. A 0% concentration
      // reads as "perfectly diversified", which is the opposite of "we cannot
      // see any revenue here" (C15: `0` is a claim, not a blank).
      if (totalSen <= 0) {
        return {
          totalSen: 0,
          customerCount: 0,
          largestName: null as string | null,
          largestPct: null as number | null,
          largestSen: 0,
          top10Pct: null as number | null,
          top10Sen: 0,
        };
      }
      const top10Sen = revs.slice(0, 10).reduce((s, r) => s + r.sen, 0);
      const pct1 = (sen: number) => Math.round((sen / totalSen) * 1000) / 10;
      return {
        totalSen,
        customerCount: revs.length,
        largestName: revs[0]?.name ?? null,
        largestPct: revs[0] ? pct1(revs[0].sen) : null,
        largestSen: revs[0]?.sen ?? 0,
        top10Pct: pct1(top10Sen),
        top10Sen,
      };
    };
    const customerConcentration = {
      all: concentrationFor((e) => e.all),
      bedframe: concentrationFor((e) => e.bfVal),
      sofa: concentrationFor((e) => e.soVal),
      /** How many of `all.customerCount` the table below actually lists. */
      shownCount: aovByCustomer.length,
    };
    // Per-customer monthly AOV (only the customers shown in the table).
    const aovMonthlyByCustomer: Record<
      string,
      {
        month: string;
        bedframeAvgSen: number;
        bedframeUnits: number;
        sofaAvgSen: number;
        sofaSets: number;
      }[]
    > = {};
    for (const { customerName } of aovByCustomer) {
      const cm = aovCustMonth.get(customerName);
      if (!cm) continue;
      aovMonthlyByCustomer[customerName] = [...cm.entries()]
        .map(([month, e]) => ({
          month,
          bedframeAvgSen: e.bfQty > 0 ? Math.round(e.bfVal / e.bfQty) : 0,
          bedframeUnits: e.bfQty,
          sofaAvgSen: e.soSets > 0 ? Math.round(e.soVal / e.soSets) : 0,
          sofaSets: e.soSets,
        }))
        .sort((a, b) => a.month.localeCompare(b.month));
    }
    const monthlySales = [...monthMap.entries()]
      .map(([month, m]) => ({
        month,
        bedframeUnits: m.bedframeUnits,
        sofaSets: m.sofaSets,
      }))
      .sort((a, b) => a.month.localeCompare(b.month))
      .slice(-12);

    // ---- Monthly Revenue — three lenses (last 12 months) ----
    //   Sales Orders : Σ SO total, by SO date (orders taken)
    //   Invoices     : Σ invoice total (excl CANCELLED), by invoice date
    //   Production    : value of production finished, by the month its
    //                   last upholstery JC completed (Employee-page rule)
    const invRevMap = new Map<string, number>();
    for (const r of invMonthRes.results ?? []) {
      if (r.ym) invRevMap.set(r.ym, Number(r.revenueSen) || 0);
    }
    // Invoices KPI = Σ invoice total (excl CANCELLED) for the selected month,
    // by invoice date, or the cumulative all-month total for All-time. Same
    // source + month basis as the Invoices line of the Revenue chart, so the
    // Command Center "This Month Invoices" card reconciles with that line.
    // Mirrors thisMonthSalesSen (built from soRevMap) above.
    const invoicesThisMonthSen = kpiAllTime
      ? [...invRevMap.values()].reduce((a, b) => a + b, 0)
      : dp.months.reduce((a, m) => a + (invRevMap.get(m) ?? 0), 0);
    const prodRevMap = new Map<string, number>();
    for (const r of prodRevRes.results ?? []) {
      if (r.ym) prodRevMap.set(r.ym, Number(r.revenueSen) || 0);
    }
    const allMonths = [
      ...new Set([
        ...soRevMap.keys(),
        ...invRevMap.keys(),
        ...prodRevMap.keys(),
      ]),
    ]
      .sort((a, b) => a.localeCompare(b))
      .slice(-12);
    const monthlyRevenue = allMonths.map((month) => ({
      month,
      salesOrderSen: soRevMap.get(month) ?? 0,
      invoiceSen: invRevMap.get(month) ?? 0,
      productionSen: prodRevMap.get(month) ?? 0,
    }));

    // ── Weekly Revenue — same three lenses as monthlyRevenue but bucketed
    // by ISO week (Monday start). Additive queries so the monthly cards
    // above stay untouched. The three SO / Invoice / Production revenue
    // definitions mirror the monthly ones exactly so the two views
    // reconcile. — Wei Siang 2026-05-29.
    //
    // Date filtering only (the monetary logic is never touched):
    //   - All-time     → last 12 weeks: date >= date_trunc('week', today) - 11 weeks.
    //   - A month       → still weekly granularity, but ONLY rows whose date
    //     falls inside [monthScope.start .. monthScope.end]. Rows are still
    //     bucketed by their week-Monday, so a week that straddles the month
    //     boundary is keyed to its Monday (may sit a few days before the 1st).
    // `weekDateClause` returns the WHERE fragment for a given date column; the
    // matching bind values are appended per query.
    const weekDateClause = (col: string) =>
      monthScope
        ? `${col}::date >= ? AND ${col}::date <= ?`
        : `${col}::date >= (date_trunc('week', CURRENT_DATE) - INTERVAL '11 weeks')`;
    const weekDateBinds: string[] = monthScope
      ? [monthScope.start, monthScope.end]
      : [];
    // Bucket granularity for the Revenue chart:
    //   - A month selected → ONE bucket per calendar DAY (06-01, 06-02, …),
    //     so the chart plots every day of the month instead of ~2-5 coarse
    //     week points (the old weekly view made the partial last week look
    //     like a crash). — Wei Siang 2026-06-09.
    //   - All-time → UNCHANGED: bucket by ISO week-Monday.
    // Only the GROUP-BY date key changes here; the SUM/monetary expressions
    // and the (already month-scoped) `weekDateClause` WHERE filter are kept.
    // A quarter / year keeps week buckets inside its range (a point a day
    // over 90-365 days is unreadable); one month stays daily.
    const dailyBuckets = dp.kind === "month";
    const bucketExpr = (col: string) =>
      dailyBuckets
        ? `to_char(${col}::date, 'YYYY-MM-DD')`
        : `to_char(date_trunc('week', ${col}::date), 'YYYY-MM-DD')`;
    await ensureProductionOrderPriceColumns(db);
    const [soWeekRes, invWeekRes, prodWeekRes] = await Promise.all([
      db
        .prepare(
          `SELECT ${bucketExpr("companySODate")} AS "yw",
                  COALESCE(SUM(totalSen),0) AS "revenueSen"
             FROM sales_orders
            WHERE orgId = ? AND status NOT IN ('DRAFT','CANCELLED','ON_HOLD')
              AND companySODate IS NOT NULL
              AND ${weekDateClause("companySODate")}
            GROUP BY 1`,
        )
        .bind(orgId, ...weekDateBinds)
        .all<{ yw: string | null; revenueSen: number }>(),
      db
        .prepare(
          `SELECT ${bucketExpr("invoiceDate")} AS "yw",
                  COALESCE(SUM(totalSen),0) AS "revenueSen"
             FROM invoices
            WHERE orgId = ? AND status != 'CANCELLED' AND invoiceDate IS NOT NULL
              AND ${weekDateClause("invoiceDate")}
            GROUP BY 1`,
        )
        .bind(orgId, ...weekDateBinds)
        .all<{ yw: string | null; revenueSen: number }>(),
      db
        .prepare(
          `WITH ${FINISHED_PRODUCTION_ORDERS_CTE}
           SELECT ${bucketExpr("per_po.unit_completed_at")} AS "yw",
                  COALESCE(SUM(
                    ${PRODUCTION_ORDER_UNIT_PRICE_SQL} * po.quantity
                  ),0) AS "revenueSen"
             FROM per_po
             JOIN production_orders po ON po.id = per_po.productionOrderId
             ${PRODUCTION_ORDER_PRICE_JOINS_SQL}
            WHERE po.orgId = ?
              AND po.itemCategory IN ('SOFA','BEDFRAME','ACCESSORY')
              AND per_po.unit_completed_at IS NOT NULL
              AND ${weekDateClause("per_po.unit_completed_at")}
            GROUP BY 1`,
        )
        .bind(orgId, ...weekDateBinds)
        .all<{ yw: string | null; revenueSen: number }>(),
    ]);
    const soRevWeekMap = new Map<string, number>();
    for (const r of soWeekRes.results ?? []) if (r.yw) soRevWeekMap.set(r.yw, Number(r.revenueSen) || 0);
    const invRevWeekMap = new Map<string, number>();
    for (const r of invWeekRes.results ?? []) if (r.yw) invRevWeekMap.set(r.yw, Number(r.revenueSen) || 0);
    const prodRevWeekMap = new Map<string, number>();
    for (const r of prodWeekRes.results ?? []) if (r.yw) prodRevWeekMap.set(r.yw, Number(r.revenueSen) || 0);
    // Buckets to display on the x-axis (UTC). These must line up exactly with
    // the SQL GROUP-BY key chosen by `bucketExpr` above.
    //   - All-time → Monday-anchored week starts: the 12 weeks ending the
    //     current week (matches Postgres date_trunc('week', …), Monday-based).
    //   - A month   → EVERY calendar day in [monthScope.start .. monthScope.end]
    //     (the SQL now buckets per day), so each day of the month is a point.
    const weekStarts: string[] = (() => {
      if (monthScope && !dailyBuckets) {
        // Monday-anchored weeks covering [start .. end] (matches date_trunc('week')).
        const out: string[] = [];
        const cur = new Date(`${monthScope.start}T00:00:00Z`);
        const dow = cur.getUTCDay();
        cur.setUTCDate(cur.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
        const endUTC = new Date(`${monthScope.end}T00:00:00Z`);
        for (let g = 0; cur <= endUTC && g < 60; g++) {
          out.push(cur.toISOString().slice(0, 10));
          cur.setUTCDate(cur.getUTCDate() + 7);
        }
        return out;
      }
      if (monthScope) {
        // One entry per day from start..end inclusive. `guard` (>31) caps the
        // walk so a malformed bound can never spin.
        const days: string[] = [];
        const cur = new Date(`${monthScope.start}T00:00:00Z`);
        const endUTC = new Date(`${monthScope.end}T00:00:00Z`);
        let guard = 0;
        while (cur <= endUTC && guard < 40) {
          guard++;
          days.push(cur.toISOString().slice(0, 10));
          cur.setUTCDate(cur.getUTCDate() + 1);
        }
        return days;
      }
      const out: string[] = [];
      const mon = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
      const dow = mon.getUTCDay(); // 0=Sun..6=Sat
      mon.setUTCDate(mon.getUTCDate() + (dow === 0 ? -6 : 1 - dow)); // this week's Monday
      for (let i = 11; i >= 0; i--) {
        const d = new Date(mon);
        d.setUTCDate(d.getUTCDate() - i * 7);
        out.push(d.toISOString().slice(0, 10));
      }
      return out;
    })();
    const weeklyRevenue = weekStarts.map((week) => ({
      week,
      salesOrderSen: soRevWeekMap.get(week) ?? 0,
      invoiceSen: invRevWeekMap.get(week) ?? 0,
      productionSen: prodRevWeekMap.get(week) ?? 0,
    }));

    // ---- Top sellers ----
    type SellerRow = {
      productCode: string;
      productName: string;
      qtySold: number;
      valueSen: number;
    };
    // BEDFRAME by product code (rows are per product × customer).
    const bfAgg = new Map<
      string,
      { productName: string; qtySold: number; valueSen: number }
    >();
    const bfCust = new Map<
      string,
      Map<string, { qty: number; valueSen: number }>
    >();
    for (const r of catTopRes.results ?? []) {
      if (!inPeriod(r.ym)) continue;
      const code = r.productCode ?? "";
      const q = Number(r.qtySold) || 0;
      const v = Number(r.valueSen) || 0;
      const a =
        bfAgg.get(code) ?? {
          productName: r.productName ?? "",
          qtySold: 0,
          valueSen: 0,
        };
      a.qtySold += q;
      a.valueSen += v;
      if (!a.productName && r.productName) a.productName = r.productName;
      bfAgg.set(code, a);
      let cm = bfCust.get(code);
      if (!cm) {
        cm = new Map();
        bfCust.set(code, cm);
      }
      const cust = r.custName || "—";
      const ce = cm.get(cust) ?? { qty: 0, valueSen: 0 };
      ce.qty += q;
      ce.valueSen += v;
      cm.set(cust, ce);
    }
    const bfList: SellerRow[] = [...bfAgg.entries()].map(([code, a]) => ({
      productCode: code,
      productName: a.productName,
      qtySold: a.qtySold,
      valueSen: a.valueSen,
    }));
    const byQty = (a: { qtySold: number }, b: { qtySold: number }) =>
      b.qtySold - a.qtySold;
    // SOFA: by model = the number prefix of the code (5530-1A(RHF) →
    // 5530). One SO = one set; value = whole SO total, once per SO.
    const sofaBySo = new Map<
      string,
      { code: string; total: number; cust: string }
    >();
    for (const r of sofaLineRes.results ?? []) {
      if (!inPeriod(r.ym)) continue;
      if (!r.soId || sofaBySo.has(r.soId)) continue;
      sofaBySo.set(r.soId, {
        code: r.productCode ?? "",
        total: Number(r.soTotalSen) || 0,
        cust: r.custName || "—",
      });
    }
    const sofaModelMap = new Map<
      string,
      { setsSold: number; valueSen: number }
    >();
    const sofaCust = new Map<
      string,
      Map<string, { sets: number; valueSen: number }>
    >();
    for (const { code, total, cust } of sofaBySo.values()) {
      const model = (code.split("-")[0] || code).trim().toUpperCase() || "—";
      const e = sofaModelMap.get(model) ?? { setsSold: 0, valueSen: 0 };
      e.setsSold += 1;
      e.valueSen += total;
      sofaModelMap.set(model, e);
      let cm = sofaCust.get(model);
      if (!cm) {
        cm = new Map();
        sofaCust.set(model, cm);
      }
      const ce = cm.get(cust) ?? { sets: 0, valueSen: 0 };
      ce.sets += 1;
      ce.valueSen += total;
      cm.set(cust, ce);
    }
    const topSellers = {
      // Top 10 (owner 2026-10-17: "放 10 个出来, 要看占 sales 的多少 %").
      BEDFRAME: bfList.sort(byQty).slice(0, 10),
      SOFA: [...sofaModelMap.entries()]
        .map(([model, e]) => ({
          model,
          setsSold: e.setsSold,
          valueSen: e.valueSen,
        }))
        .sort((a, b) => b.setsSold - a.setsSold)
        .slice(0, 10),
    };
    // Customer breakdown for the Top-Seller click-through (shown keys
    // only — keeps the payload small).
    const topSellersByCustomer = {
      BEDFRAME: Object.fromEntries(
        topSellers.BEDFRAME.map((p) => [
          p.productCode,
          [...(bfCust.get(p.productCode)?.entries() ?? [])]
            .map(([customer, v]) => ({
              customer,
              qty: v.qty,
              valueSen: v.valueSen,
            }))
            .sort((a, b) => b.qty - a.qty),
        ]),
      ) as Record<
        string,
        { customer: string; qty: number; valueSen: number }[]
      >,
      SOFA: Object.fromEntries(
        topSellers.SOFA.map((p) => [
          p.model,
          [...(sofaCust.get(p.model)?.entries() ?? [])]
            .map(([customer, v]) => ({
              customer,
              sets: v.sets,
              valueSen: v.valueSen,
            }))
            .sort((a, b) => b.sets - a.sets),
        ]),
      ) as Record<
        string,
        { customer: string; sets: number; valueSen: number }[]
      >,
    };
    // Which customers make up each month's Bedframe units / Sofa sets.
    const monthCustMap = new Map<
      string,
      Map<string, { bedframeUnits: number; sofaSets: number }>
    >();
    for (const r of soAggRes.results ?? []) {
      if (!r.ym || !inPeriod(r.ym)) continue;
      let cm = monthCustMap.get(r.ym);
      if (!cm) {
        cm = new Map();
        monthCustMap.set(r.ym, cm);
      }
      const cust = r.custName || "—";
      const ce =
        cm.get(cust) ?? { bedframeUnits: 0, sofaSets: 0 };
      ce.bedframeUnits += Number(r.bfQty) || 0;
      if (Number(r.hasSofa) === 1) ce.sofaSets += 1;
      cm.set(cust, ce);
    }
    const monthlySalesByCustomer: Record<
      string,
      { customer: string; bedframeUnits: number; sofaSets: number }[]
    > = {};
    for (const [month, cm] of monthCustMap.entries()) {
      monthlySalesByCustomer[month] = [...cm.entries()]
        .map(([customer, v]) => ({ customer, ...v }))
        .filter((v) => v.bedframeUnits > 0 || v.sofaSets > 0)
        .sort(
          (a, b) =>
            b.bedframeUnits + b.sofaSets - (a.bedframeUnits + a.sofaSets),
        );
    }

    // ---- Fabric module — split Bedframe vs Sofa (consumption) ----
    // Past-30-days actual + Next-30-days forecast (by Fab Cut due date,
    // BOM-computed) per fabric SKU — reuses the same engine the Fab Cut
    // page uses so the numbers reconcile system-wide.
    // Category-correct Next-30 forecast (BOM, FAB_CUT jobs due ≤30d),
    // bucketed by the JC's PO category — so a bedframe fabric never
    // shows its demand under Sofa. Same engine as the Fab Cut page.
    const fabNext30Cat = await computeFabricNext30ByCategory(db);
    // Used, cost and Past 30d all come from the Fabric Usage on the cut orders,
    // costed first-in-first-out against the latest stock take (owner 2026-11-06).
    // The RM_ISSUE ledger is not used: it only holds what a batch could supply.
    // A failure here leaves the fabric cards empty rather than the dashboard down.
    const fabFifo = await loadFabricFifo(db, orgId, last30StartISO).catch((err) => {
      console.error("[dashboard-overview] fabric FIFO failed", err);
      return { rows: [], past30: new Map<string, Map<string, number>>() };
    });
    const fabPast30Cat = fabFifo.past30;
    type FabUsed = { meters: number; pricedMeters: number; costSen: number };
    const fabUsedByCat = new Map<string, Map<string, FabUsed>>();
    const fabPeriodAll = { meters: 0, pricedMeters: 0, costSen: 0 };
    const fabPeriodOther = { meters: 0, pricedMeters: 0, costSen: 0 };
    const addFab = (to: FabUsed, r: FabUsed) => {
      to.meters += r.meters;
      to.pricedMeters += r.pricedMeters;
      to.costSen += r.costSen;
    };
    for (const r of fabFifo.rows) {
      if (!dp.inYm(r.ym)) continue;
      addFab(fabPeriodAll, r);
      if (r.cat !== "BEDFRAME" && r.cat !== "SOFA") {
        addFab(fabPeriodOther, r);
        continue;
      }
      const m = fabUsedByCat.get(r.cat) ?? new Map<string, FabUsed>();
      const cur = m.get(r.fabCode) ?? { meters: 0, pricedMeters: 0, costSen: 0 };
      addFab(cur, r);
      m.set(r.fabCode, cur);
      fabUsedByCat.set(r.cat, m);
    }
    const perMeter = (v: FabUsed): number => (v.pricedMeters > 0 ? Math.round(v.costSen / v.pricedMeters) : 0);
    const catAvgCostSen = (cat: string) => {
      const tot = { meters: 0, pricedMeters: 0, costSen: 0 };
      for (const v of (fabUsedByCat.get(cat) ?? new Map<string, FabUsed>()).values()) addFab(tot, v);
      return perMeter(tot);
    };
    const bedframeAvgCostSen = catAvgCostSen("BEDFRAME");
    const sofaAvgCostSen = catAvgCostSen("SOFA");
    // Combined per-category list: every fabric with history OR upcoming
    // demand IN THAT CATEGORY. Past-30 / Next-30 are category-specific
    // (not SKU totals). Client toggles the ranking.
    const fabListByCat = (cat: string) => {
      const used = fabUsedByCat.get(cat) ?? new Map<string, FabUsed>();
      const next30 = fabNext30Cat.get(cat) ?? new Map<string, number>();
      const past30 = fabPast30Cat.get(cat) ?? new Map<string, number>();
      const codes = new Set<string>([...used.keys(), ...next30.keys()]);
      return [...codes]
        .map((code) => {
          const u = used.get(code);
          return {
            fabCode: code || "—",
            meters: u?.meters ?? 0,
            costSen: u?.costSen ?? 0,
            fifoPerMeterSen: u ? perMeter(u) : 0,
            past30Meters: Math.round(past30.get(code) ?? 0),
            next30Meters: Math.round(next30.get(code) ?? 0),
          };
        })
        .filter((f) => f.meters > 0 || f.next30Meters > 0)
        .sort(
          (a, b) =>
            b.meters - a.meters || b.next30Meters - a.next30Meters,
        )
        .slice(0, 25);
    };
    // Metres cut per month, whatever period is selected: this is the trend.
    const fabMonthByCat = (cat: string) => {
      const m = new Map<string, { meters: number; pricedMeters: number; costSen: number }>();
      for (const r of fabFifo.rows) {
        if (r.cat !== cat) continue;
        const cur = m.get(r.ym) ?? { meters: 0, pricedMeters: 0, costSen: 0 };
        addFab(cur, r);
        m.set(r.ym, cur);
      }
      return [...m.entries()]
        .map(([month, v]) => ({ month, ...v }))
        .sort((a, b) => a.month.localeCompare(b.month))
        .slice(-12);
    };
    const fabric = {
      BEDFRAME: {
        list: fabListByCat("BEDFRAME"),
        monthly: fabMonthByCat("BEDFRAME"),
      },
      SOFA: {
        list: fabListByCat("SOFA"),
        monthly: fabMonthByCat("SOFA"),
      },
    };

    // PI spend keyed by month, so the card can print this month next to last.
    const piByMonth = new Map<string, number>();
    for (const r of piSpendRes.results ?? []) {
      if (r.ym) piByMonth.set(String(r.ym), Number(r.spendSen) || 0);
    }

    const headByDept = (headRes.results ?? []).map((r) => ({
      dept: r.dept || "—",
      count: Number(r.n) || 0,
    }));
    const activeHeadcount = headByDept.reduce((s, d) => s + d.count, 0);

    // ---- Command Center month-awareness — state widgets ----
    // The live values just computed (backlog / activeJobs / headcount) are
    // a point-in-time snapshot of NOW. For a PAST month they are NOT that
    // month's truth. If we have a captured daily snapshot covering the
    // selected past month, serve it (truthful history, no tag). Otherwise
    // serve the live values flagged as "live (no history)" so the operator
    // is never misled. All-time and the current month always serve live
    // (source=live, isHistorical=false → no tag).
    let stateProduction = {
      dailyCapacityMin,
      // backlogMin now reports the SAME population as backlogDays and the
      // drill-down (SOFA+BF on active orders) so "Xd · Yh" is one number pair.
      backlogMin: backlogGrandMin,
      backlogDays,
      activeJobs,
      // Active Jobs per customer AND customer-delivery bucket (owner
      // 2026-11-22). Live only: a stored past-month snapshot replaces
      // activeJobs and has no month split, so the UI then hides the months.
      activeJobsByMonth: activeJobsByMonth as typeof activeJobsByMonth | undefined,
      completedYesterday,
      completedLast7,
      // Headline totals for the selected window, deduped once (see the query).
      completedRange: {
        bedframeUnits: Number(compRangeRes?.bfUnits) || 0,
        // Each set has one day, so the window's count is simply its rows.
        sofaSets: rangeSofaSets,
      },
      capacityDays,
      capacityWorkersSource,
      backlogByDept,
      backlogGrandMin,
    };
    let stateEmployee = {
      activeHeadcount,
      byDept: headByDept.sort((a, b) => b.count - a.count),
    };
    let stateSnapshot: {
      source: "live" | "snapshot" | "reconstructed";
      isHistorical: boolean;
      asOf: string | null;
    } = { source: "live", isHistorical: false, asOf: null };
    if (isPastMonth) {
      const snapRow = await readStateSnapshotForMonth(db, orgId, dp.lastYm);
      if (snapRow) {
        // Truthful history available → override the state widgets from the
        // snapshot and drop the "live" tag. Flow/sum sections (revenue,
        // top sellers, fabric, AOV…) are already period-scoped and untouched.
        const m = snapRow.metrics;
        stateProduction = {
          ...stateProduction,
          backlogMin: Number(m.backlogMin) || 0,
          backlogDays: Number(m.backlogDays) || 0,
          backlogByDept: Array.isArray(m.backlogByDept)
            ? (m.backlogByDept as typeof backlogByDept)
            : backlogByDept,
          backlogGrandMin: Number(m.backlogGrandMin) || 0,
          activeJobsByMonth: undefined,
          activeJobs: {
            bedframeUnits: Number(m.activeJobs?.bedframeUnits) || 0,
            sofaSets: Number(m.activeJobs?.sofaSets) || 0,
            byCustomer: Array.isArray(m.activeJobs?.byCustomer)
              ? (m.activeJobs.byCustomer as typeof activeJobs.byCustomer)
              : [],
          },
        };
        stateEmployee = {
          ...stateEmployee,
          activeHeadcount: Number(m.activeHeadcount) || 0,
        };
        stateSnapshot = {
          source: "snapshot",
          isHistorical: false,
          asOf: snapRow.snapDate,
        };
      } else {
        // No stored snapshot for this past month. Rather than serve TODAY's
        // live state mislabelled as history, reconstruct the STATE widgets
        // (Backlog + Workforce) as of the month's LAST day (M) from the
        // event-bearing tables, and tag them as a best-effort ESTIMATE.
        //
        // This is an APPROXIMATION, not a captured truth:
        //   • job_cards has NO creation timestamp (only completed_date,
        //     due_date, and updated_at — and updated_at moves on every write
        //     so it can't establish "existed by M"). We therefore proxy a
        //     job card's birth by its PRODUCTION ORDER's create date,
        //     substr(COALESCE(po.created_at, po.start_date),1,10) — created_at
        //     is a full ISO timestamp and start_date is date-only, so we take
        //     the date prefix to compare cleanly against M's YYYY-MM-DD. A job
        //     card cannot predate its own PO, so "PO created on/before M" is a
        //     sound lower bound for "the job existed by M". If BOTH PO dates are
        //     NULL (legacy rows with no recorded birth) we INCLUDE the card —
        //     an open, still-uncompleted card almost certainly predates a
        //     past month-end, and dropping it would understate the backlog.
        //   • Re-deriving each PO's exact in-progress state as of M is not
        //     attempted (Active Jobs stays on the live value — see below).
        const M = monthScope ? monthScope.lastDay : null;
        if (M) {
          // ---- Backlog as of M ----------------------------------------------
          // Pending-as-of-M job cards: existed by M (PO born on/before M, or
          // unknown birth), NOT completed by M (completedDate NULL or after M),
          // and neither the card nor its PO cancelled. We pull the per-card
          // category + the PO create/start dates so the reconstruction mirrors
          // the live backlogByDept shape (sofa/bedframe split per department).
          // We also pull cards COMPLETED *within the month* to rebuild each
          // department's daily capacity for that month (mirrors the live
          // per-dept `windowTotal/7`, but scoped to the month's own throughput
          // ÷ the month's working-day count).
          const reconRows =
            (
              await db
                .prepare(
                  `SELECT jc.departmentCode AS "dept", jc.status AS "jcStatus",
                          jc.estMinutes AS "estMinutes",
                          jc.actualMinutes AS "actualMinutes",
                          jc.wipQty AS "wipQty",
                          jc.completedDate AS "completedDate",
                          po.itemCategory AS "cat", po.status AS "poStatus",
                          substr(COALESCE(po.created_at, po.startDate)::text, 1, 10) AS "poBirth"
                     FROM job_cards jc
                     JOIN production_orders po ON po.id = jc.productionOrderId
                    WHERE jc.orgId = ?`,
                )
                .bind(orgId)
                .all<{
                  dept: string | null;
                  jcStatus: string;
                  estMinutes: number | null;
                  actualMinutes: number | null;
                  wipQty: number | null;
                  completedDate: string | null;
                  cat: string | null;
                  poStatus: string;
                  poBirth: string | null;
                }>()
            ).results ?? [];

          // Month working-day count (already excludes Sundays + holidays via
          // windowDays for a selected month) — the per-dept capacity divisor.
          const reconMonthWorkingDays = windowDays.length || 1;
          // "Completed within the month" = completion date inside the month
          // window the rolling widgets already use (windowSet for a month).
          const reconBacklogByDept = DEPARTMENTS.map(({ code, name }) => {
            let sofaMin = 0;
            let bedframeMin = 0;
            let monthCompletedMin = 0;
            let monthSofaMin = 0;
            let monthBedMin = 0;
            for (const r of reconRows) {
              if (r.dept !== code) continue;
              // r.dept is the JC's departmentCode; jcMinutesTotal skips the
              // ×wipQty for FAB_CUT (already a per-SET total) and applies it
              // elsewhere, so the reconstructed month figures aren't inflated.
              const jc = { departmentCode: r.dept, wipQty: r.wipQty };
              // Month throughput for this dept → reconstructed daily capacity.
              if (
                (r.jcStatus === "COMPLETED" || r.jcStatus === "TRANSFERRED") &&
                r.completedDate &&
                windowSet.has(r.completedDate)
              ) {
                const done = jcMinutesTotal(r.actualMinutes ?? r.estMinutes ?? 0, jc);
                monthCompletedMin += done;
                const c = (r.cat ?? "").toUpperCase();
                if (c === "SOFA") monthSofaMin += done;
                else if (c === "BEDFRAME") monthBedMin += done;
              }
              // Pending as of M: existed by M (PO born on/before M, or unknown
              // birth), not completed by M, neither card nor PO cancelled.
              const existedByM = r.poBirth == null || r.poBirth <= M;
              const completedByM =
                r.completedDate != null && r.completedDate <= M;
              const pendingAsOfM =
                existedByM &&
                !completedByM &&
                r.jcStatus !== "CANCELLED" &&
                r.poStatus !== "CANCELLED";
              if (pendingAsOfM) {
                const m = jcMinutesTotal(r.estMinutes ?? 0, jc);
                if ((r.cat ?? "").toUpperCase() === "SOFA") sofaMin += m;
                else if ((r.cat ?? "").toUpperCase() === "BEDFRAME")
                  bedframeMin += m;
              }
            }
            const dailyCapMin = Math.round(
              monthCompletedMin / reconMonthWorkingDays,
            );
            const totalMin = sofaMin + bedframeMin;
            // Same div-zero guard as the live path: null = stalled, never a
            // 1-minute fallback (owner audit 2026-07-11).
            // Each category against its own capacity when shown alone (owner
            // 2026-11-12); both together stay total / total — same as live.
            const sofaCapMin = Math.round(monthSofaMin / reconMonthWorkingDays);
            const bedframeCapMin = Math.round(monthBedMin / reconMonthWorkingDays);
            const catDays = (queued: number, cap: number): number | null =>
              queued <= 0 ? 0 : cap > 0 ? Math.round((queued / cap) * 10) / 10 : null;
            const sofaDays = catDays(sofaMin, sofaCapMin);
            const bedframeDays = catDays(bedframeMin, bedframeCapMin);
            const backlogDays =
              dailyCapMin > 0 ? Math.round((totalMin / dailyCapMin) * 10) / 10 : null;
            return {
              dept: name,
              sofaMin,
              bedframeMin,
              totalMin,
              dailyCapMin,
              sofaCapMin,
              bedframeCapMin,
              sofaDays,
              bedframeDays,
              backlogDays,
            };
          })
            .filter((d) => d.totalMin > 0 || d.dailyCapMin > 0)
            .sort((a, b) => (b.backlogDays ?? Infinity) - (a.backlogDays ?? Infinity));
          const reconBacklogGrandMin = reconBacklogByDept.reduce(
            (s, d) => s + d.totalMin,
            0,
          );
          // Headline backlog days uses the MONTH's daily capacity (its actual
          // average throughput, already computed as `dailyCapacityMin`). Guard
          // the divide-by-zero (a month with no completed work).
          const reconBacklogDays =
            dailyCapacityMin > 0
              ? Math.round((reconBacklogGrandMin / dailyCapacityMin) * 10) / 10
              : 0;

          // ---- Workforce as of M --------------------------------------------
          // Headcount employed on M = hired on/before M AND still employed on
          // M. workers.join_date is the hire date (TEXT YYYY-MM-DD, since
          // 0001); workers.resigned_at is the LAST DAY of employment (TEXT,
          // since 0143_workers_resignation — "records the last day of
          // employment"), so a worker is still employed up to AND INCLUDING
          // resigned_at → keep them when resigned_at >= M. We count across ALL
          // statuses (ACTIVE / INACTIVE / RESIGNED) — current status is "now",
          // not M. NULL join_date = legacy worker with no recorded hire date →
          // treated as employed since forever (included), so headcount is never
          // understated by missing data. workers is NOT org-scoped (no org_id
          // column — see the live headcount query above), so no orgId filter.
          const reconHeadRows =
            (
              await db
                .prepare(
                  // The one employment rule (owner 2026-11-21): INACTIVE with
                  // no last day and test accounts no longer count forever.
                  `SELECT departmentCode AS "dept", COUNT(*) AS "n"
                     FROM workers
                    WHERE ${employedOnSql("")}
                    GROUP BY departmentCode`,
                )
                .bind(...employedOnParams(M))
                .all<{ dept: string | null; n: number }>()
            ).results ?? [];
          const reconHeadByDept = reconHeadRows.map((r) => ({
            dept: r.dept || "—",
            count: Number(r.n) || 0,
          }));
          const reconActiveHeadcount = reconHeadByDept.reduce(
            (s, d) => s + d.count,
            0,
          );

          // Override ONLY the reconstructed widgets. Active Jobs stays on the
          // LIVE value: re-deriving each PO's in-progress state as of M would
          // need a full job-card-history replay and is materially riskier than
          // Backlog/Workforce, so it is intentionally left as-is and the
          // estimate tag (below) covers the whole state group.
          stateProduction = {
            ...stateProduction,
            backlogMin: reconBacklogGrandMin,
            backlogDays: reconBacklogDays,
            backlogByDept: reconBacklogByDept.map((d) => ({ ...d, byMonth: undefined })),
            backlogGrandMin: reconBacklogGrandMin,
          };
          stateEmployee = {
            ...stateEmployee,
            activeHeadcount: reconActiveHeadcount,
            byDept: reconHeadByDept.sort((a, b) => b.count - a.count),
          };
          stateSnapshot = {
            source: "reconstructed",
            isHistorical: true,
            asOf: M,
          };
        } else {
          // Should be unreachable (isPastMonth ⇒ monthScope is set), but keep
          // the old honest fallback if month bounds are somehow unavailable.
          stateSnapshot = { source: "live", isHistorical: true, asOf: null };
        }
      }
    }

    return {
      salesThisMonthSen: thisMonthSalesSen,
      deliveredThisMonthSen: thisMonthDeliveredSen,
      invoicesThisMonthSen,
      deliveredOfMonthOrdersSen,
      production: stateProduction,
      stateSnapshot,
      purchasing: {
        openPOCount: Number(poOpenRes?.n) || 0,
        spendThisMonthSen: Number(poSpendRes?.v) || 0,
        outstandingPOValueSen: Number(poOutRes?.v) || 0,
        itemsPendingReceipt: Number(poPendRes?.n) || 0,
        grnsPendingQC: Number(grnQcRes?.n) || 0,
        topSuppliers: (topSupRes.results ?? []).map((s) => ({
          name: s.name || "—",
          spendSen: Number(s.spendSen) || 0,
        })),
        // Which month each figure belongs to, so the card can say so. The old
        // card printed "SPEND / MONTH" beside an all-time "OPEN POS" with
        // neither labelled — owner 2026-08-05: "你这个最新数据到底是几月份的？"
        period,
        prevPeriod,
        piSpendThisMonthSen: dp.months.reduce((a, m) => a + (piByMonth.get(m) ?? 0), 0),
        piSpendPrevMonthSen: dp.prevMonths.reduce((a, m) => a + (piByMonth.get(m) ?? 0), 0),
        topSuppliersByPi: (topSupPiRes.results ?? []).map((s) => ({
          name: s.name || "—",
          spendSen: Number(s.spendSen) || 0,
          invoices: Number(s.invoices) || 0,
        })),
      },
      fabricCostPerMeterSen: {
        total: perMeter(fabPeriodAll),
        exclBedframeSofa: perMeter(fabPeriodOther),
        bedframe: bedframeAvgCostSen,
        sofa: sofaAvgCostSen,
      },
      aovByCustomer,
      aovCompany,
      customerConcentration,
      aovMonthlyByCustomer,
      topSellers,
      topSellersByCustomer,
      fabric,
      monthlySales,
      monthlySalesByCustomer,
      monthlyRevenue,
      weeklyRevenue,
      period,
      salesMonths,
      employee: stateEmployee,
      payloadVersion: overviewV,
    };
  };

  // Capture today's daily STATE snapshot (Backlog / Active Jobs / Workforce) so
  // future past-month views can show the true figure. Only from a payload just
  // computed (a stored copy can be yesterday's), and never from a past month,
  // whose state widgets may be overridden from an older snapshot.
  const computeLive = async () => {
    const payload = await computeOverview();
    if (!isPastMonth) captureTodayState(payload);
    return payload;
  };
  // A month / quarter / year (the new dashboard never asks for "all") gets a
  // saved copy in the database behind the KV copy, reused until a source table
  // changes: a cold one cost ~2.3s (measured on staging 2026-10-22). "all" has
  // its own snapshot above. The page's copy is reused across days
  // (readOverviewFeed).
  const useFeedSnapshot = dp.kind !== "all";
  const data = await cached(c, kvKey, 60, async () => {
    if (!useFeedSnapshot) return computeLive();
    await ensureFeedSnapshotTable(c.var.DB);
    // `stale` rides in the KV copy too, which onRevalidated drops once the
    // rebuild lands (same as the prototype feed).
    return readOverviewFeed(
      c.var.DB,
      orgId,
      { version: overviewV, period, todayYmd: todayISOTop, crossDay: crossDayCopy, sourceTables: OVERVIEW_SOURCE_TABLES, maxStaleMs: isPastMonth ? undefined : FEED_MAX_STALE_MS },
      computeLive,
      c,
      () => invalidate(c, kvKey),
    );
  });

  // PR 1 (2026-05-20) — write-back to dashboard_snapshot for the next
  // read. Only for period=all (the dominant view); month-specific reads
  // skip the snapshot entirely. Errors are swallowed: the cache write
  // is a perf optimisation, not load-bearing. The user already has the
  // computed payload in `data` and gets it back via the c.json below.
  if (period === "all") {
    try {
      const sig = await getDashboardSignature(c.var.DB);
      // maxUpdatedAt may be null on a brand-new install (every tracked
      // table empty). In that case use the wall-clock now as
      // built_from so the row gets a non-null timestamp.
      const builtFrom = sig.maxUpdatedAt ?? new Date().toISOString();
      await writeSnapshot(
        c.var.DB,
        orgId,
        data as Record<string, unknown>,
        builtFrom,
        sig.rowCount,
      );
    } catch (e) {
      console.warn("[dashboard-snapshot] write-back failed:", e);
    }
  }

  return c.json({ success: true, ...data });
});

// ---------------------------------------------------------------------------
// GET /revenue-split?period=all|YYYY-MM — owner 2026-10-15.
//   departments: revenue per production department, Production-Revenue rule
//                per department (see lib/dept-revenue.ts), split by category.
//   revenue:     the Revenue chart's three lines split Bedframe / Sofa /
//                Accessory / Unclassified, on the chart's own buckets.
// Its own endpoint, computed fresh: the main payload is snapshotted and a past
// month's is frozen (freezeMonth), so a field added there would be missing
// from every month already frozen. Same mount, so the same access rule as the
// Revenue chart.
// ---------------------------------------------------------------------------
/** Replace Department Revenue's set counts with Floor Live's (one rule). Each
 *  sofa set has a single completion day per department, so per-day counts add
 *  up correctly over a week or a month. */
function withFloorLiveSets<T extends { code: string; sets: SetCount; setsByBucket: SetCount[] }>(
  depts: T[],
  days: DeptDayCount[],
  from: string,
  to: string,
  buckets: string[],
  bucketOf: (day: string) => string,
): T[] {
  const idx = new Map(buckets.map((b, i) => [b, i]));
  const blank = (): SetCount => ({ bedframe: 0, sofa: 0, total: 0, hbOnly: 0, divanOnly: 0, unknown: 0 });
  return depts.map((d) => {
    const sets = blank();
    const byB = buckets.map(blank);
    for (const x of days) {
      if (x.dept !== d.code || x.date < from || x.date > to) continue;
      sets.bedframe += x.bedframeUnits;
      sets.sofa += x.sofaSets;
      const i = idx.get(bucketOf(x.date));
      if (i !== undefined) { byB[i].bedframe += x.bedframeUnits; byB[i].sofa += x.sofaSets; }
    }
    sets.total = sets.bedframe + sets.sofa;
    for (const s of byB) s.total = s.bedframe + s.sofa;
    return { ...d, sets, setsByBucket: byB };
  });
}

// This month and last month: the warm-lists job computes them, so the
// department-revenue query does not run inside a viewer's request.
export function revenueSplitWarmPeriods(todayISO: string): [string, string] {
  const d = new Date(`${todayISO.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return [todayISO.slice(0, 7), d.toISOString().slice(0, 7)];
}

app.get("/revenue-split", async (c) => {
  const denied = await requireReadOrDashboardTab(c, "dashboard", "operations");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const period = parseDashPeriod(c.req.query("period") ?? "all").key;
  return c.json({ success: true, ...(await warmRevenueSplit(c, orgId, period)) });
});

export async function warmRevenueSplit(c: Context<Env>, orgId: string, period: string, opts?: { awaitStale?: boolean }) {
  const { cached } = await import("../lib/kv-cache");
  // A warmed period is recomputed every 30 minutes and may be read for a day.
  const warmed = revenueSplitWarmPeriods(myTodayISO()).includes(period);
  return cached(c, `dashboard:revenue-split:${orgId}:v4:${period}`, warmed ? 1800 : 60, async () => {
    const db = c.var.DB;
    // Same "today" as the main overview: Malaysia time (owner 2026-11-20).
    const todayISO = myTodayISO();
    const { from, to, buckets, bucketOf } = revenueBuckets(period, todayISO);
    const [deptRows, soLines, invLines] = await Promise.all([
      loadDeptRevenue(db, orgId, from, to),
      loadSoLines(db, orgId, from, to),
      loadInvoiceLines(db, orgId, from, to),
    ]);
    // Sets = Floor Live's count (owner 2026-11-20 「active 和 completed set 全套系统
    // 都一样」 + 「床架就是1个sku算一个」): bedframe = every bedframe SKU × qty, sofa
    // = 1 set on the day the order's LAST sofa piece is done in that department.
    const setDays = await cached(c, `dept-completed:byday:${orgId}`, 120, () => loadDeptCompletedByDay(db, orgId), opts && { ...opts, staleSeconds: 86_400 });
    const so = allocateDocsByCategory(soLines, buckets, bucketOf);
    const inv = allocateDocsByCategory(invLines, buckets, bucketOf);
    const prod = productionByCategory(deptRows, buckets, bucketOf);
    return {
      period,
      from,
      to,
      granularity: /^\d{4}-\d{2}$/.test(period) ? "day" : /^\d{4}$/.test(period) ? "month" : "week",
      revenue: buckets.map((bucket, i) => ({
        bucket,
        salesOrder: so[i],
        invoice: inv[i],
        production: prod[i],
      })),
      departments: withFloorLiveSets(summarizeDeptRevenue(deptRows, buckets, bucketOf), setDays, from, to, buckets, bucketOf),
    };
  }, warmed ? { ...opts, staleSeconds: 86_400 } : opts);
}

// The last working day's miss, or null. The warm-lists job calls this every 5
// minutes, so the department-revenue query does not run inside a viewer's
// request. The job recomputes it every 30 minutes; viewers may read the stored
// answer for up to a day.
export async function warmMissedTarget(c: Context<Env>, orgId: string, opts?: { awaitStale?: boolean }) {
  const { cached } = await import("../lib/kv-cache");
  const { loadDeptRevenue } = await import("../lib/dept-revenue");
  const { missedTargetDay, missedTargetFrom } = await import("../lib/production-target-alert");
  const today = myTodayISO();
  return cached(
    c,
    `dashboard:missed-target:${orgId}:${today}`,
    1800,
    async () => {
      const yesterday = new Date(`${today}T00:00:00Z`);
      yesterday.setUTCDate(yesterday.getUTCDate() - 1);
      const rows = await loadDeptRevenue(c.var.DB, orgId, missedTargetFrom(today), yesterday.toISOString().slice(0, 10));
      return missedTargetDay(rows, today);
    },
    { ...opts, staleSeconds: 86_400 },
  );
}

// GET /missed-target — the last working day, if it ended under the Daily
// production revenue card's average line and this user has not closed its
// alert yet (lib/production-target-alert.ts). Same gate as /revenue-split, so
// only people who see the card get the alert.
app.get("/missed-target", async (c) => {
  const denied = await requireReadOrDashboardTab(c, "dashboard", "operations");
  if (denied) return denied;
  const db = c.var.DB;
  const orgId = getOrgId(c);
  const userId = String((c as unknown as { get: (k: string) => unknown }).get("userId") ?? "");
  const { ensureTargetAlertSeenTable } = await import("../lib/production-target-alert");
  const missed = await warmMissedTarget(c, orgId);
  if (!missed || !userId) return c.json({ success: true, alert: null });
  await ensureTargetAlertSeenTable(db);
  const seen = await db
    .prepare("SELECT 1 AS x FROM production_target_alert_seen WHERE org_id = ? AND user_id = ? AND day = ?")
    .bind(orgId, userId, missed.day)
    .first();
  return c.json({ success: true, alert: seen ? null : missed });
});

// POST /missed-target/seen { day } — the user closed the alert for that day.
app.post("/missed-target/seen", async (c) => {
  const denied = await requireReadOrDashboardTab(c, "dashboard", "operations");
  if (denied) return denied;
  const body = await c.req.json<{ day?: unknown }>().catch(() => ({}) as { day?: unknown });
  const day = String(body.day ?? "");
  // Only a real past day can be marked seen (no junk or future rows).
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || day >= myTodayISO()) {
    return c.json({ success: false, error: "day must be a past YYYY-MM-DD" }, 400);
  }
  const userId = String((c as unknown as { get: (k: string) => unknown }).get("userId") ?? "");
  if (!userId) return c.json({ success: false, error: "No user" }, 401);
  const db = c.var.DB;
  const { ensureTargetAlertSeenTable } = await import("../lib/production-target-alert");
  await ensureTargetAlertSeenTable(db);
  await db
    .prepare("INSERT INTO production_target_alert_seen (org_id, user_id, day) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(getOrgId(c), userId, day)
    .run();
  return c.json({ success: true });
});

export default app;
