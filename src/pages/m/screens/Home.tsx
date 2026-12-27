// ===========================================================================
// Mobile Home / Dashboard — NOT MOUNTED (the live Home is dashboard/HomeDashboard; kept only because source-reading tests use it)
//
// Owner 2026-06-28 ("把我们的 Home 换成 Dashboard 里的资料"): the /m Home KPI cards
// now mirror the DESKTOP Command Center (src/pages/dashboard-b/index.tsx) so a
// manager opening the phone sees the SAME headline numbers. Card set + data
// sources are aligned 1:1 to the dashboard's KPI rail. Card styling (icon tile
// + delta + big tabular number + label) and the Stock-alerts section are kept.
//
// KPI wiring — each card mirrors the dashboard KPI of the same name, off the
// SAME endpoints (current-month scope, the dashboard's default view):
//   • This Month Sales    → /api/dashboard/overview?period=<YYYY-MM>
//                           (salesThisMonthSen). Dashboard: KTile "This Month
//                           Sales". MoM delta from overview.monthlyRevenue.
//   • This Month Invoices → /api/dashboard/overview?period=<YYYY-MM>
//                           (invoicesThisMonthSen). Dashboard: KTile "This
//                           Month Invoices". MoM delta from monthlyRevenue.
//   • Pending Delivery    → consolidated live figure = the server-computed
//                           ready-for-DO total (/api/delivery-orders/
//                           pending-value → pendingDeliveryValueSen) + the
//                           dispatch chain (DRAFT + LOADED + IN_TRANSIT) from
//                           /api/delivery-orders/stats. SAME two fetches, same
//                           fold, as the dashboard's Pending Delivery KTile
//                           (src/pages/dashboard-b/index.tsx).
//   • Outstanding         → /api/sales-orders/stats (outstandingItemsSen).
//                           Dashboard: KTile "Outstanding".
//
// Lists (kept):
//   • Stock alerts → /api/inventory (raw materials at/below reorder / low).
//   • Orders due   → /api/sales-orders?fields=orders-due&top=6 (soonest
//                    Expected DD, non-terminal — the SAME filter/sort/slice,
//                    now performed server-side; see BUG-2026-08-13-013).
//
// Deltas: Sales / Invoices show the real month-over-month % from the same
// monthlyRevenue series the dashboard's KTile sparkline/delta use. Pending
// Delivery + Outstanding are point-in-time "live" figures (no prior-period
// source on the dashboard either), so no delta — matching the dashboard.
// ===========================================================================
import { soNumber } from "../lib/so-number";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  DollarSign,
  FileText,
  Package,
  Clock,
  Truck,
  Plus,
  PackageCheck,
  HardHat,
  Bell,
  Search as SearchIcon,
  CircleAlert,
  TriangleAlert,
  ClipboardCheck,
  Calendar,
  CircleCheck,
  ChevronDown,
  Check,
  Factory,
  ShoppingBag,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { formatCurrency, monthYmdMY, todayYmdMY } from "@/lib/utils";
import { stateKpiTile, type StateKpis } from "@/pages/dashboards/dashboard-widgets-lib";
import { getCurrentUser } from "@/lib/auth";
import {
  SO_STATUS_COLOR,
  type SemanticStyle,
} from "@/lib/design-tokens";
import type { RawMaterial } from "@/types";
import { MobileCard, StatusPill, FormSheet, Sheet, InstallAppCard, MobileHeader, SegmentedSwitch } from "../components";
import { GlobalSearchSheet } from "../components/GlobalSearchSheet";
import { ORDERS_DUE_URL, STOCK_ALERTS_URL } from "../lib/preload";
import { M, M_ACCENT, M_DELTA } from "../theme";
import { pickCat, type RevCat, type RevenueSplitResp } from "@/pages/dashboard-b/revenue-split";
import { dropIdleSundays } from "@/lib/idle-sundays";
import { type FormSpec } from "../config/form-types";
import { useResponsiveLayout } from "../lib/responsive-layout";
import { useUnreadNotificationCount } from "../lib/use-unread-count";
import {
  newSalesOrderSpec,
  newDeliveryOrderSpec,
  newPurchaseOrderSpec,
} from "../config/forms";
import {
  SHADOW_HEADER_BTN,
  PhoneSectionHeading,
  PhonePeriodPill,
  PhonePeriodList,
  PhoneHero,
  PhoneQuickActions,
  PhoneDailyReport,
  PhoneOrdersDue,
  PhonePipeline,
  PhonePlantLoad,
  PhoneDeptBacklog,
  PhoneStockAlerts,
  PhonePurchasing,
  PhoneRevenue,
  PhoneWorkerEfficiency,
  PhoneSalesByCustomer,
  PhoneTopSellers,
  PhoneFabricUsage,
  type LoadState,
} from "./HomePhone";

// ---------- API response shapes (subset of the desktop dashboard's) ----------
type StatsResp = {
  success?: boolean;
  byStatus?: Record<string, number>;
  revenueByStatus?: Record<string, number>;
  csRevenueSen?: number;
  deliveredItemsSen?: number;
  outstandingItemsSen?: number;
};
type JobsBreakdown = { bedframeUnits: number; sofaSets: number };
type OverviewResp = {
  success?: boolean;
  stateKpis?: StateKpis | null;
  salesThisMonthSen?: number;
  invoicesThisMonthSen?: number;
  monthlyRevenue?: {
    month: string;
    salesOrderSen: number;
    invoiceSen?: number;
    productionSen?: number;
  }[];
  // Per-DAY (period=YYYY-MM) revenue buckets — x-axis for the Revenue chart.
  weeklyRevenue?: {
    week: string; // "YYYY-MM-DD" — day-start for a month period
    salesOrderSen: number;
    invoiceSen: number;
    productionSen: number;
  }[];
  // ---- Command Center analytics (owner 2026-06-28 design v11) ----
  // The SAME fields the desktop dashboard-b consumes. Optional everywhere —
  // each analytics section guards its own data and renders nothing if absent
  // (we never fabricate a chart).
  aovByCustomer?: {
    customerName: string;
    totalSen: number;
    bedframeAvgSen: number;
    bedframeUnits: number;
    sofaAvgSen: number;
    sofaSets: number;
  }[];
  aovCompany?: { totalSen: number };
  topSellers?: {
    BEDFRAME?: { productCode: string; productName?: string; qtySold: number; valueSen: number }[];
    SOFA?: { model: string; setsSold: number; valueSen: number }[];
  };
  fabricCostPerMeterSen?: { bedframe: number; sofa: number };
  fabric?: {
    BEDFRAME?: { list?: { fabCode: string; fabName?: string; meters: number; costSen?: number; buyAvgSen: number }[] };
    SOFA?: { list?: { fabCode: string; fabName?: string; meters: number; costSen?: number; buyAvgSen: number }[] };
  };
  employee?: { activeHeadcount: number };
  purchasing?: {
    openPOCount: number;
    spendThisMonthSen: number;
    topSuppliers: { name: string; spendSen: number }[];
  };
  production?: {
    dailyCapacityMin?: number;
    backlogDays?: number;
    backlogGrandMin?: number;
    activeJobs?: JobsBreakdown;
    completedYesterday?: JobsBreakdown;
    backlogByDept?: {
      dept: string;
      totalMin: number;
      dailyCapMin: number;
      // null = stalled (zero completions in the rolling window)
      backlogDays: number | null;
    }[];
  };
};
// Worker-Efficiency support shapes — mirror the desktop dashboard-b fetches.
type JcSummaryResp = {
  data?: { workerId: string; productionMinutes: number }[];
};
type WheSummaryResp = {
  data?: {
    workerId: string;
    name?: string | null;
    departmentCode?: string | null;
    totalHours: number;
    byDept: Record<string, number>;
    daysWithEntries?: number;
  }[];
};
// Orders-due row — the SEVEN fields OrderDueCard renders, and nothing else.
// This is the whole payload of /api/sales-orders?fields=orders-due.
// Field types mirror `SalesOrder` (src/types) exactly — the server projection
// is a straight passthrough of the same columns, all of them NOT NULL or
// `?? ""`-defaulted, so nothing here is more optional than it was before.
type OrderDueRow = {
  id: string;
  companySO: string;
  companySOId: string;
  customerName: string;
  status: string;
  hookkaExpectedDD: string;
  totalSen: number;
};
type OrdersDueResp = { success?: boolean; data?: OrderDueRow[] };
type InventoryResp = {
  success?: boolean;
  data?: { rawMaterials?: RawMaterial[] };
};
// Pending Delivery: the ready-for-DO value arrives PRE-SUMMED from the server
// (see the /api/delivery-orders/pending-value fetch below); only the DO
// dispatch-chain stats shape remains client-side.
type PendingValueResp = {
  success?: boolean;
  pendingDeliveryValueSen?: number;
  readyCount?: number;
};
type DoStatsResp = { valueByStatus?: Record<string, number> };

// The Orders-due URL (?top=6) is defined ONCE in ../lib/preload.ts and shared,
// because the preload warms it by URL string — see ORDERS_DUE_URL there. The
// terminal-status set that used to live here moved with the filter into
// soListToOrdersDue (src/api/routes/sales-orders/_helpers.ts).

/** Current "YYYY-MM" — the period selector's default + the dashboard's
 * Command Center period. */
const CUR_YM = monthYmdMY();

/** Short month labels used by the period-selector chip and picker. */
const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
function periodLabel(ym: string): string {
  const yr = ym.slice(0, 4);
  const m = Number(ym.slice(5, 7));
  return m >= 1 && m <= 12 ? `${MONTHS_SHORT[m - 1]} ${yr}` : ym;
}
/** Build the last 12 months (descending) for the period-picker sheet. */
function buildPeriodOptions(): { ym: string; label: string }[] {
  const opts: { ym: string; label: string }[] = [];
  const now = new Date();
  for (let i = 0; i < 12; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    opts.push({ ym, label: periodLabel(ym) });
  }
  return opts;
}

function todayISO(): string {
  return todayYmdMY();
}

// ---- Worker Efficiency (ported 1:1 from src/pages/dashboard-b/index.tsx) ----
// eff% = production minutes ÷ (production-dept clocked hours × 60). Only the
// eight production departments count toward the denominator.
const PROD_DEPTS = new Set([
  "FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE",
  "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING",
]);
const DEPT_LABEL: Record<string, string> = {
  FAB_CUT: "Fabric Cutting",
  FAB_SEW: "Fabric Sewing",
  WOOD_CUT: "Wood Cutting",
  FOAM_CUTTING: "Foam Cutting",
  FOAM: "Foam Bonding",
  FIBRE: "Fibre",
  FRAMING: "Framing",
  WEBBING: "Webbing",
  UPHOLSTERY: "Upholstery",
  PACKING: "Packing",
};

/**
 * Date range for the selected "YYYY-MM" worker-efficiency window:
 * [1st .. month end], capped at today for the current month. Same logic as
 * dashboard-b's monthWindow().
 */
function monthWindow(ym: string): { from: string; to: string } {
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate(),
    ).padStart(2, "0")}`;
  const yr = Number(ym.slice(0, 4));
  const mo = Number(ym.slice(5, 7)); // 1-12
  const from = iso(new Date(yr, mo - 1, 1));
  const lastDay = new Date(yr, mo, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const to = ym === CUR_YM && today < lastDay ? iso(today) : iso(lastDay);
  return { from, to };
}

/** min → "Nh" (rounded hours), thousands-separated. */
function hrs(min: number): string {
  return `${Math.round((min || 0) / 60).toLocaleString()}h`;
}

/** Compact "RM 12.03" for per-metre fabric cost (sen → RM, 2dp). */
function rm2(sen: number): string {
  return `RM ${((sen || 0) / 100).toLocaleString("en-MY", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Donut palette for Sales-by-Customer — module scope so the useMemo's deps
 * don't re-trigger on every render. Professional financial-report scheme
 * (navy → teal → steel).
 */
const SBC_COLORS = ["#16425B", "#1F6E8C", "#2E8FA3", "#4FA8B8", "#7FB9C6", "#A9C7D0"];

/** Phone Home views (owner 2026-10-13). Operations is the default. */
type HomeView = "operations" | "performance";
const HOME_VIEWS: { key: HomeView; label: string }[] = [
  { key: "operations", label: "Operations" },
  { key: "performance", label: "Performance" },
];

/** Where each Daily Report chip lands (for its accessible name). */
const DAILY_DEST: Record<string, string> = {
  "/m/sales": "Sales Orders",
  "/m/procurement": "Purchase Orders",
  "/m/employees": "Employees",
};

/** Section fetch state: data wins; an error only counts when there is none. */
function loadState(data: unknown, error: string | null, enabled = true): LoadState {
  if (data != null) return "ready";
  return enabled && error ? "error" : "loading";
}

/** Local time-of-day greeting (design says "Good morning,"). */
function greeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning,";
  if (h < 18) return "Good afternoon,";
  return "Good evening,";
}

export default function MobileHome() {
  const navigate = useNavigate();
  const user = getCurrentUser();
  const firstName = (user?.displayName || "there").split(" ")[0];
  // Fold-like wide landscape (dc12 design v12 Fold variant) — show the KPI
  // rail as 4 columns instead of 2×2. Other dashboard cards stay stacked
  // vertically (the design has a 2-col grid there too — bigger refactor,
  // deferred).
  const { mode, contentWidth } = useResponsiveLayout();
  const expanded = mode === "tablet-landscape";
  // Phone only (owner 2026-10-13): one Home split into two views by a
  // switch, to cut scrolling. Tablets keep every section in one column, in
  // the original order: `show()` is always true there, and the four blocks
  // that sit elsewhere on a phone render in their original slot when
  // !isPhone. Hooks and fetches don't depend on `view`, so switching only
  // changes what is rendered: no refetch, and the month is kept.
  const isPhone = mode === "phone";
  const [view, setView] = useState<HomeView>("operations");
  const show = (v: HomeView) => !isPhone || view === v;

  // Quick-action create form: holds the active FormSpec, or null. "Staff" has
  // no in-scope create endpoint, so it routes to the Employees directory.
  const [formSpec, setFormSpec] = useState<FormSpec | null>(null);
  // Global search overlay (CHANGELOG O.1) — fans out across the localStorage
  // cache that preload.ts warmed at /m mount.
  const [searchOpen, setSearchOpen] = useState(false);
  // Bell dot = real unread notifications (same rows /m/updates lists). Not
  // announcements: office users have no per-user read state for those yet.
  const unreadNotifications = useUnreadNotificationCount();

  // ---- Pending Delivery + the analytics cards are the expensive part of this
  // Home (Pending Delivery itself is now two small server-computed fetches:
  // /pending-value + /stats). To keep first paint instant, we defer all of
  // those fetches until AFTER the Home is interactive: `pdEnabled` starts false
  // (so the gated useCachedJson calls receive a null URL = skip-fetch) and
  // flips true on the first idle callback (setTimeout fallback for browsers
  // without requestIdleCallback). The cheap KPI cards + Stock alerts + Orders
  // due fetch immediately and paint right away. ----
  const [pdEnabled, setPdEnabled] = useState(false);
  // ---- Analytics period (dc12 design v12: header chip "Jun 2026 ▾"). Drives
  // /api/dashboard/overview + the worker-efficiency window. Defaults to the
  // current month so first paint matches the desktop Command Center. ----
  const [period, setPeriod] = useState(CUR_YM);
  const [pickerOpen, setPickerOpen] = useState(false);
  const periodOptions = useMemo(() => buildPeriodOptions(), []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    type RIC = (cb: () => void, opts?: { timeout?: number }) => number;
    const ric = (window as unknown as { requestIdleCallback?: RIC })
      .requestIdleCallback;
    if (typeof ric === "function") {
      const id = ric(() => setPdEnabled(true), { timeout: 1500 });
      const cic = (
        window as unknown as { cancelIdleCallback?: (h: number) => void }
      ).cancelIdleCallback;
      return () => {
        if (typeof cic === "function") cic(id);
      };
    }
    const t = window.setTimeout(() => setPdEnabled(true), 200);
    return () => window.clearTimeout(t);
  }, []);

  const { data: stats, error: statsError } = useCachedJson<StatsResp>("/api/sales-orders/stats");
  // Current-month overview = the dashboard's default Command Center period, so
  // salesThisMonthSen / invoicesThisMonthSen match the desktop KPI rail.
  const { data: overview, error: overviewError } = useCachedJson<OverviewResp>(
    `/api/dashboard/overview?period=${period}`,
    300,
    { retryStale: true },
  );
  // Bedframe / Sofa split + Department Revenue (owner 2026-10-15) — the
  // desktop dashboard's revenue-split feed. Gated like the other heavy
  // fetches so the first paint stays the KPI cards.
  const { data: split } = useCachedJson<RevenueSplitResp>(
    pdEnabled ? `/api/dashboard/overview/revenue-split?period=${period}` : null,
  );
  const [revCat, setRevCat] = useState<RevCat>("all");
  const [deptCat, setDeptCat] = useState<RevCat>("all");
  // ---- Orders due — the SIX rows this card renders, and nothing else.
  //
  // perf 2026-08-13 (BUG-2026-08-13-013): this was `useCachedJson("/api/
  // sales-orders")` — the BARE whole-org list. Measured on prod: 2.16 MB
  // decoded, 1,342 rows, 278-477 ms warm and 4,108 ms on the cold first load
  // of /m, to render six cards of seven fields. On a factory phone that is
  // 2.16 MB decompressed, JSON.parsed and retained on the main thread; the
  // gzipped wire cost (138 KB) was never the problem.
  //
  // ?fields=orders-due runs the IDENTICAL derivation on the server
  // (soListToOrdersDue: same terminal-status filter, same localeCompare sort
  // on hookkaExpectedDD over rows pre-ordered created_at DESC/id DESC so ties
  // break the same way, same slice) — the rendered list is unchanged by
  // construction. `overdue` stays client-side because it compares against the
  // PHONE's local today, not the server's. ----
  const { data: soList, error: soListError } = useCachedJson<OrdersDueResp>(ORDERS_DUE_URL);
  // Stock alerts. perf 2026-08-13 (BUG-2026-08-13-021): the URL is now
  // STOCK_ALERTS_URL ("/api/inventory?buckets=rawMaterials") and is defined ONCE
  // in ../lib/preload.ts, because the preload warms it by URL string — see the
  // constant there for why the bucket projection is byte-identical for the
  // `rawMaterials` array this screen reads (line ~794).
  const { data: inventory, error: inventoryError } = useCachedJson<InventoryResp>(STOCK_ALERTS_URL);

  // ---- Pending Delivery — SAME two fetches + the same fold as the dashboard's
  // consolidated "Pending Delivery" KTile (src/pages/dashboard-b/index.tsx).
  // Lazy-loaded: each URL is gated on `pdEnabled` — until the Home is
  // interactive we pass null, which useCachedJson treats as skip-fetch (see
  // cached-fetch.ts: a null URL returns data:null/loading:false and the effect
  // early-returns without firing a request). The hooks are ALWAYS called
  // (never conditionally), only the URL flips from null to the real endpoint. ----
  // perf 2026-07-14: Pending Delivery's "ready-for-DO" value moved SERVER-SIDE
  // (the shared buildReadyPlanning), dropping the ~1.2MB production-orders +
  // jobCards pull plus the linked-po-ids / po-values / price-index fetches that
  // only fed the old client loop.
  //
  // perf 2026-08-13 (BUG-2026-08-13-011): the phone was still pulling
  // /api/delivery-orders/ready-planning — the WHOLE {ready[], planning[]} row
  // set, every field of every row — and then throwing all of it away except
  // Σ ready[].valueSen. The desktop Command Center hit the 30s global abort in
  // src/lib/api-client.ts on the equivalent whole-org pull and its tile spun
  // forever (BUG-2026-08-13-001); the factory floor is on phones and worse
  // links, so it carries MORE of that risk, not less. /pending-value returns
  // that one sum (a few dozen bytes) off the SAME loadDeliveryReadyPlanning() →
  // buildReadyPlanning() → poReadyForDelivery() rows and the SAME snapshot, so
  // the ringgit figure is unchanged by construction — it is the identical
  // summation, just performed on the server. The dispatch-chain fold below is
  // untouched, so the card still MEANS exactly what it meant before, and still
  // matches the desktop KTile (which folds the same DRAFT + LOADED +
  // IN_TRANSIT on top of the same pendingDeliveryValueSen).
  const { data: pendingRaw } = useCachedJson<PendingValueResp>(
    pdEnabled ? "/api/delivery-orders/pending-value" : null,
  );
  const { data: doStatsRaw } = useCachedJson<DoStatsResp>(
    pdEnabled ? "/api/delivery-orders/stats" : null,
  );

  // ---- Worker Efficiency: 2 extra fetches (job-card prod mins + clocked
  // hours, which carries each worker name and department), merged exactly
  // like the desktop dashboard-b.
  // Gated behind the same `pdEnabled` idle flag so first paint stays the KPI
  // rail. Window = current month [1st..today]. ----
  const effWin = useMemo(() => monthWindow(period), [period]);
  const { data: jcSumRaw } = useCachedJson<JcSummaryResp>(
    pdEnabled ? `/api/job-cards/summary?from=${effWin.from}&to=${effWin.to}` : null,
  );
  const { data: wheSumRaw } = useCachedJson<WheSummaryResp>(
    pdEnabled
      ? `/api/working-hour-entries/summary?from=${effWin.from}&to=${effWin.to}`
      : null,
  );
  // Daily Report chips now read the SAME compliance engine the desktop Daily
  // Report + Command Center card use (owner tally audit 2026-07-11). The old
  // client-side re-derivations used different date columns / status sets / a
  // 70% low-efficiency bar (desktop uses 60%), so the phone's total never
  // matched the desktop's. One source of truth: /api/reports/compliance.json.
  const { data: complianceRaw, error: complianceError } = useCachedJson<{
    success?: boolean;
    data?: {
      counts?: {
        overdueOrders?: number;
        soNoDo?: number;
        poNotReceived?: number;
        lowEfficiencyWorkers?: number;
      };
    };
  }>(pdEnabled ? "/api/reports/compliance.json" : null);

  // ---- KPI: This Month Sales (confirmed-SO value, current month) ----
  const salesThisMonthSen = overview?.salesThisMonthSen ?? 0;
  // ---- KPI: This Month Invoices (issued, by invoice date, current month) ----
  const invoicesThisMonthSen = overview?.invoicesThisMonthSen ?? 0;
  // ---- KPI: Outstanding (confirmed sales value not yet delivered) ----
  const outstandingSen = stats?.outstandingItemsSen ?? 0;

  // ---- KPI: Pending Delivery (consolidated, live) — byte-identical to the
  // dashboard: poReadyForDelivery value + DRAFT/LOADED/IN_TRANSIT DO value. ----
  const pendingDeliverySen = useMemo(() => {
    // Guard the loading flash: bail to 0 until the server figure lands.
    if (!pendingRaw?.success) return 0;
    // readySen = Σ ready[].valueSen, summed server-side off the SAME
    // poReadyForDelivery + poValMap ?? SO-price-fallback rows the client used
    // to reduce over. Integer sen in, integer sen out.
    const readySen = pendingRaw.pendingDeliveryValueSen ?? 0;
    // Dispatch chain (owner 2026-06-11): DRAFT DOs (pending dispatch) +
    // LOADED/IN_TRANSIT (on the road) fold into Pending Delivery.
    const v = doStatsRaw?.valueByStatus ?? {};
    const dispatchChain =
      (v.DRAFT ?? 0) + (v.LOADED ?? 0) + (v.IN_TRANSIT ?? 0);
    return readySen + dispatchChain;
  }, [pendingRaw, doStatsRaw]);

  // Pending Delivery shows a placeholder until its two lazy fetches resolve:
  // true while deferred (pdEnabled false) and while either dataset is still in
  // flight. Once both land, the real value renders (same computation).
  const pendingDeliveryLoading = !pdEnabled || !pendingRaw || !doStatsRaw;

  // A finished month shows its saved month-end figure (or "no record"), not
  // today's live one. Same rule as /dashboard (stateKpiTile).
  const pdTile = stateKpiTile(period, overview?.stateKpis?.pendingDeliverySen, overview?.stateKpis?.asOf, pendingDeliverySen);
  const outTile = stateKpiTile(period, overview?.stateKpis?.outstandingSen, overview?.stateKpis?.asOf, outstandingSen);
  const tileValue = (t: typeof pdTile, liveLoading: boolean) =>
    t.past
      ? !overview
        ? "…"
        : t.sen == null
          ? "—"
          : formatCurrency(t.sen)
      : liveLoading
        ? "…"
        : formatCurrency(t.sen ?? 0);

  // ---- Sales month-over-month delta (This Month Sales card) ----
  const salesDeltaPct = useMemo(() => {
    const rev = overview?.monthlyRevenue ?? [];
    if (rev.length < 2) return null;
    const cur = rev[rev.length - 1]?.salesOrderSen ?? 0;
    const prev = rev[rev.length - 2]?.salesOrderSen ?? 0;
    if (prev <= 0) return null;
    return Math.round(((cur - prev) / prev) * 100);
  }, [overview]);

  // ---- Invoices month-over-month delta (This Month Invoices card) ----
  const invoiceDeltaPct = useMemo(() => {
    const rev = overview?.monthlyRevenue ?? [];
    if (rev.length < 2) return null;
    const cur = rev[rev.length - 1]?.invoiceSen ?? 0;
    const prev = rev[rev.length - 2]?.invoiceSen ?? 0;
    if (prev <= 0) return null;
    return Math.round(((cur - prev) / prev) * 100);
  }, [overview]);

  // ---- Orders due — the server already filtered / sorted / sliced (see the
  // fetch above). All that is left is the overdue flag, which must be derived
  // against the PHONE's local date. ----
  const ordersDue = useMemo(() => {
    const today = todayISO();
    const rows = soList?.success ? soList.data ?? [] : [];
    return rows.map((so) => ({
      so,
      overdue: (so.hookkaExpectedDD || "").slice(0, 10) < today,
    }));
  }, [soList]);

  // ---- Daily Report — dc12 design v12 chip set (4 exceptions). ----
  // Counts come straight from the compliance engine so phone == desktop
  // (owner tally audit 2026-07-11). Chips with 0 hide.
  const complianceCounts = complianceRaw?.data?.counts;
  const overdueCount = complianceCounts?.overdueOrders ?? 0;
  const soNoDoCount = complianceCounts?.soNoDo ?? 0;
  const poNotReceivedCount = complianceCounts?.poNotReceived ?? 0;

  // ---- Order Pipeline (this month) — Confirmed / Outstanding / Delivered. ----
  // Real figures off /api/sales-orders/stats (the SAME totals the desktop
  // Command Center uses): Confirmed = csRevenueSen, Outstanding =
  // outstandingItemsSen, Delivered = deliveredItemsSen. Bars are scaled to the
  // largest of the three. Delivered RATE = delivered ÷ confirmed.
  const pipeline = useMemo(() => {
    const confirmed = stats?.csRevenueSen ?? 0;
    const outstanding = stats?.outstandingItemsSen ?? 0;
    const delivered = stats?.deliveredItemsSen ?? 0;
    const max = Math.max(confirmed, outstanding, delivered, 1);
    const bars = [
      { label: "Confirmed", sen: confirmed, color: M.taupe },
      { label: "Outstanding", sen: outstanding, color: M.gold },
      { label: "Delivered", sen: delivered, color: M_DELTA.up },
    ].map((p) => ({ ...p, pct: Math.round((p.sen / max) * 100) }));
    const ratePct = confirmed > 0 ? (delivered / confirmed) * 100 : null;
    // /api/sales-orders/stats has no date filter, so the phone card says
    // "Live" and drops the month from its note (owner 2026-10-13). Tablets
    // keep the month wording (follow-up in WORK-TRACKER).
    const liveNote =
      confirmed > 0
        ? `${formatCurrency(outstanding)} still to ship of ${formatCurrency(
            confirmed,
          )} confirmed`
        : null;
    return {
      bars,
      ratePct,
      liveNote,
      note: liveNote ? `${liveNote} · ${period}` : null,
    };
  }, [stats, period]);

  // ---- Command Center analytics (owner 2026-06-28 design v12) ----
  // Revenue / Plant Load / Worker Efficiency / Sales by Customer / Top Sellers
  // / Fabric Usage / Department Backlog / Purchasing. Read from the SAME
  // /api/dashboard/overview payload already fetched for the KPI rail (+ the
  // three worker-efficiency fetches), mirroring the desktop dashboard-b
  // figures. The heavy fetches are gated behind `pdEnabled` (the
  // post-first-paint idle flag) so the first paint stays the KPI cards only;
  // each card's JSX guards its own null state (no extra ready flag needed).

  // ---- Revenue — 3-line area chart (Sales Orders / Invoices / Production).
  // Per-DAY x-axis off overview.weeklyRevenue (the backend buckets per day
  // when period=YYYY-MM). Each series is an SVG polyline; the first VISIBLE
  // series gets an area fill. Legend toggles are local state (revHide). ----
  const REV_W = 320, REV_H = 132;
  const revenue = useMemo(() => {
    // All = the overview's own lines; Bedframe / Sofa = the split feed on the
    // same per-day buckets (empty until it lands).
    const allPts: { week: string; salesOrderSen: number; invoiceSen: number; productionSen: number }[] =
      revCat === "all"
        ? overview?.weeklyRevenue ?? []
        : (split?.revenue ?? []).map((r) => ({
            week: r.bucket,
            salesOrderSen: pickCat(r.salesOrder, revCat),
            invoiceSen: pickCat(r.invoice, revCat),
            productionSen: pickCat(r.production, revCat),
          }));
    // Idle Sundays (every line 0) are left off the axis (owner 2026-10-15).
    const pts = dropIdleSundays(allPts, (p) => p.week, (p) => [p.salesOrderSen, p.invoiceSen, p.productionSen]);
    if (pts.length === 0) return null;
    const n = pts.length;
    const series = [
      { key: "so" as const, label: "Sales Orders", color: "#5E5129", dash: "", vals: pts.map((p) => p.salesOrderSen) },
      { key: "prod" as const, label: "Production", color: "#C9A961", dash: "", vals: pts.map((p) => p.productionSen) },
      { key: "inv" as const, label: "Invoices", color: "#BBB2A4", dash: "4 3", vals: pts.map((p) => p.invoiceSen) },
    ];
    const max = Math.max(1, ...series.flatMap((s) => s.vals));
    const x = (i: number) => (n <= 1 ? 0 : (i / (n - 1)) * REV_W);
    const y = (v: number) => REV_H - (v / max) * REV_H;
    const lines = series.map((s) => ({
      key: s.key,
      label: s.label,
      color: s.color,
      dash: s.dash,
      points: s.vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" "),
    }));
    // x-axis day labels (DD), thinned to ~10 ticks so they don't crowd.
    const step = Math.max(1, Math.ceil(n / 10));
    const days = pts
      .map((p, i) => ({ d: (p.week || "").slice(8, 10), i }))
      .filter((_, i) => i % step === 0);
    const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => ({ y: (REV_H * f).toFixed(1) }));
    return { lines, series, x, y, days, grid, last: pts[n - 1] };
  }, [overview, split, revCat]);

  // ---- Department Revenue (owner 2026-10-15). Each department books an
  // order's FULL value when its last card for that order completes (the
  // Production rule per department), so balanced output = equal bars. Ten
  // overlapping lines do not read on a phone; a bar per department does. ----
  const deptRev = useMemo(() => {
    const depts = split?.departments ?? [];
    if (depts.length === 0) return null;
    const rows = depts.map((d) => ({
      code: d.code,
      label: d.label,
      value: pickCat(d.period, deptCat),
      bedframe: d.period.bedframe,
      sofa: d.period.sofa,
    }));
    const max = Math.max(1, ...rows.map((r) => r.value));
    return { rows, max };
  }, [split, deptCat]);
  // Local legend toggle — hide a revenue series by key.
  const [revHide, setRevHide] = useState<Record<string, boolean>>({});

  // ---- Plant Load (gauge + 4 rows) — all from overview.production. ----
  // QUEUE-LOAD % is a DERIVED ratio of real numbers (NOT a stored field):
  //   load% = clamp(0..100, backlogGrandMin ÷ dailyCapacityMin × 10)
  // i.e. the total queued minutes expressed against ~10 days of capacity
  // (10 working days = a sensible "full" plant horizon), clamped to 100.
  const plant = useMemo(() => {
    const p = overview?.production;
    if (!p) return null;
    const dailyCap = p.dailyCapacityMin ?? 0;
    const backlogMin = p.backlogGrandMin ?? 0;
    const loadPct =
      dailyCap > 0
        ? Math.max(0, Math.min(100, Math.round((backlogMin / (dailyCap * 10)) * 100)))
        : null;
    return {
      queue: p.backlogDays != null ? `${p.backlogDays.toFixed(1)}d` : "—",
      loadPct,
      workforce: overview?.employee?.activeHeadcount ?? null,
      rows: [
        { label: "Daily Capacity", sub: period === CUR_YM ? "12-day avg" : `${period} avg`, value: dailyCap ? hrs(dailyCap) : "—", icon: Calendar },
        {
          label: "Total Backlog",
          sub: "per dept",
          value:
            p.backlogDays != null
              ? `${p.backlogDays.toFixed(1)}d · ${hrs(backlogMin)}`
              : "—",
          icon: CircleAlert,
        },
        {
          label: "Active Jobs",
          sub: "pending",
          value: p.activeJobs
            ? `${p.activeJobs.bedframeUnits} / ${p.activeJobs.sofaSets}`
            : "—",
          icon: Package,
        },
        {
          label: "Completed",
          sub: `${period}`,
          value: p.completedYesterday
            ? `${p.completedYesterday.bedframeUnits} / ${p.completedYesterday.sofaSets}`
            : "—",
          icon: CircleCheck,
        },
      ],
    };
  }, [overview, period]);

  // ---- Worker Efficiency (TOP 5 + LOWEST 5) — ported 1:1 from dashboard-b:
  // eff% = production minutes ÷ (production-dept clocked hours × 60). Excludes
  // non-production depts from the denominator. ----
  const workerEff = useMemo(() => {
    const prodMin = new Map<string, number>();
    for (const r of jcSumRaw?.data ?? [])
      prodMin.set(r.workerId, Number(r.productionMinutes) || 0);
    const rows: { name: string; dept: string; pct: number }[] = [];
    for (const e of wheSumRaw?.data ?? []) {
      if ((e.daysWithEntries ?? 0) === 0) continue;
      let prodHours = 0;
      for (const [d, h] of Object.entries(e.byDept ?? {}))
        if (PROD_DEPTS.has(d)) prodHours += Number(h) || 0;
      if (prodHours <= 0) continue;
      rows.push({
        name: e.name || e.workerId,
        dept: DEPT_LABEL[e.departmentCode || ""] ?? e.departmentCode ?? "",
        pct: ((prodMin.get(e.workerId) ?? 0) / (prodHours * 60)) * 100,
      });
    }
    if (rows.length === 0) return null;
    rows.sort((a, b) => b.pct - a.pct);
    return { top: rows.slice(0, 5), low: rows.slice(-5).reverse() };
  }, [jcSumRaw, wheSumRaw]);

  // Low efficiency: production workers with eff% < 70 this period (the same
  // band Worker Efficiency card colours red). Daily-report chips + total
  // assembled here once all source counts (above + workerEff just-declared)
  // are in scope.
  // Low-efficiency threshold + population come from the compliance engine
  // (60%, yesterday's window) — the phone previously used 70% on live data,
  // so its count never matched the desktop Daily Report.
  const lowEffCount = complianceCounts?.lowEfficiencyWorkers ?? 0;
  const dailyReportTotal =
    overdueCount + soNoDoCount + poNotReceivedCount + lowEffCount;
  const dailyChips = [
    { label: "Overdue", count: overdueCount, to: "/m/sales" },
    { label: "SO no DO", count: soNoDoCount, to: "/m/sales" },
    { label: "PO not received", count: poNotReceivedCount, to: "/m/procurement" },
    { label: "Low efficiency", count: lowEffCount, to: "/m/employees" },
  ].filter((c) => c.count > 0);

  // ---- Sales by Customer (avg order value, donut top-3, category tabs). ----
  const [sbcCat, setSbcCat] = useState<"all" | "bedframe" | "sofa">("all");
  const salesByCustomer = useMemo(() => {
    const list = overview?.aovByCustomer ?? [];
    if (list.length === 0) return null;
    // Category filter is FE-side: pick which total field ranks the rows.
    const totalOf = (c: NonNullable<OverviewResp["aovByCustomer"]>[number]) =>
      sbcCat === "bedframe"
        ? c.bedframeAvgSen * c.bedframeUnits
        : sbcCat === "sofa"
          ? c.sofaAvgSen * c.sofaSets
          : c.totalSen;
    const rows = list
      .map((c) => ({ c, t: totalOf(c) }))
      .filter((r) => r.t > 0)
      .sort((a, b) => b.t - a.t)
      .slice(0, 5);
    if (rows.length === 0) return null;
    const sum = rows.reduce((a, r) => a + r.t, 0) || 1;
    const enriched = rows.map((r, i) => ({
      name: r.c.customerName || "—",
      total: r.t,
      pct: Math.round((r.t / sum) * 100),
      color: SBC_COLORS[i % SBC_COLORS.length],
      sub: `Bedframe ${rm2(r.c.bedframeAvgSen)} · Sofa ${
        r.c.sofaSets > 0 ? rm2(r.c.sofaAvgSen) : "—"
      }`,
    }));
    // Donut conic-gradient over the top rows; top-3 share = first three pcts.
    let acc = 0;
    const donut = enriched
      .map((r) => {
        const seg = `${r.color} ${acc}% ${acc + r.pct}%`;
        acc += r.pct;
        return seg;
      })
      .join(", ");
    const top3 = enriched.slice(0, 3).reduce((a, r) => a + r.pct, 0);
    const company = overview?.aovCompany?.totalSen ?? sum;
    return { rows: enriched, donut: `conic-gradient(${donut})`, top3, total: company };
  }, [overview, sbcCat]);

  // ---- Top Sellers — BEDFRAME by units, SOFA by sets (code + qty + amount). ----
  const topSellers = useMemo(() => {
    const bed = (overview?.topSellers?.BEDFRAME ?? []).slice(0, 5).map((b) => ({
      code: b.productCode,
      qty: `×${b.qtySold}`,
      amt: formatCurrency(b.valueSen || 0),
    }));
    const sofa = (overview?.topSellers?.SOFA ?? []).slice(0, 5).map((s) => ({
      code: s.model,
      qty: `×${s.setsSold} sets`,
      amt: formatCurrency(s.valueSen || 0),
    }));
    if (bed.length === 0 && sofa.length === 0) return null;
    return { bed, sofa };
  }, [overview]);

  // ---- Fabric Usage — BEDFRAME + SOFA (code, metres used, avg cost/m). ----
  const fabricUsage = useMemo(() => {
    const f = overview?.fabric;
    const fc = overview?.fabricCostPerMeterSen;
    if (!f) return null;
    const mapRow = (r: { fabCode: string; meters: number; costSen?: number; buyAvgSen: number }) => ({
      code: r.fabCode,
      used: `${Math.round(r.meters || 0).toLocaleString()} m`,
      // avg cost/m = buyAvgSen, falling back to costSen/meters when present.
      avg: rm2(
        r.buyAvgSen ||
          (r.meters > 0 && r.costSen ? Math.round(r.costSen / r.meters) : 0),
      ),
    });
    const bed = (f.BEDFRAME?.list ?? []).slice(0, 5).map(mapRow);
    const sofa = (f.SOFA?.list ?? []).slice(0, 5).map(mapRow);
    if (bed.length === 0 && sofa.length === 0) return null;
    return {
      bed,
      sofa,
      bedAvg: fc?.bedframe ? rm2(fc.bedframe) : "—",
      sofaAvg: fc?.sofa ? rm2(fc.sofa) : "—",
    };
  }, [overview]);

  // ---- Department Backlog — per-dept days, bottleneck first. ----
  const deptBacklog = useMemo(() => {
    const depts = overview?.production?.backlogByDept ?? [];
    if (depts.length === 0) return null;
    // backlogDays === null = "stalled" (no completions in the window) — sorts
    // first as the loudest flag, rendered as text instead of a fake number.
    const sorted = depts
      .slice()
      .sort((a, b) => (b.backlogDays ?? Infinity) - (a.backlogDays ?? Infinity));
    const max = Math.max(...sorted.map((d) => d.backlogDays ?? 0), 1);
    return sorted.map((d, i) => ({
      dept: d.dept,
      days: d.backlogDays == null ? "stalled" : `${d.backlogDays.toFixed(1)}d`,
      pct: d.backlogDays == null ? 100 : Math.round((d.backlogDays / max) * 100),
      // Bottleneck (#1) red; hot (>20d) gold; rest brown — matches the design.
      color: i === 0 ? "#9A3A2D" : (d.backlogDays ?? Infinity) > 20 ? "#C9A961" : "#5E5129",
      dColor: i === 0 ? "#9A3A2D" : M.ink,
      // Raw days for the phone card's own palette (same >20d rule).
      raw: d.backlogDays,
    }));
  }, [overview]);

  // ---- Purchasing — open POs, spend/month, top suppliers. ----
  const purchasing = useMemo(() => {
    const p = overview?.purchasing;
    if (!p) return null;
    return {
      openPOs: p.openPOCount ?? 0,
      spend: formatCurrency(p.spendThisMonthSen ?? 0),
      suppliers: (p.topSuppliers ?? []).slice(0, 5).map((s) => ({
        name: s.name,
        amt: formatCurrency(s.spendSen || 0),
        // Raw sen for the phone card's relative bar.
        sen: s.spendSen || 0,
      })),
    };
  }, [overview]);

  // ---- Stock alerts (raw materials at or below reorder / low threshold) ----
  // Every low material, lowest first; the card lists the first five. The
  // phone heading counts all of them ("N low" used to count only the five).
  const lowStock = useMemo(() => {
    const rms = inventory?.data?.rawMaterials ?? [];
    return rms
      .filter((rm) => {
        if (rm.isActive === false) return false;
        const qty = Number(rm.balanceQty) || 0;
        const min = typeof rm.minStock === "number" ? rm.minStock : null;
        return min != null && min > 0 ? qty <= min : qty < 5;
      })
      .sort((a, b) => (Number(a.balanceQty) || 0) - (Number(b.balanceQty) || 0));
  }, [inventory]);
  const stockAlerts = useMemo(() => lowStock.slice(0, 5), [lowStock]);

  // ---- Phone presentation inputs (Claude Design, owner 2026-10-15). Only
  // labels and load states; every figure is one computed above. ----
  const statsState = loadState(stats, statsError);
  const soListState = loadState(soList, soListError);
  const inventoryState = loadState(inventory, inventoryError);
  const complianceState = loadState(complianceRaw, complianceError, pdEnabled);
  const isCurrentPeriod = period === CUR_YM;
  // The MoM deltas compare the LAST two months of monthlyRevenue, i.e. the
  // latest month with data, whatever period is picked. The hero shows a delta
  // only when that month IS the selected period; otherwise it is hidden.
  const revMonths = overview?.monthlyRevenue ?? [];
  const deltaMonth = revMonths[revMonths.length - 1]?.month;
  const heroDelta = (pct: number | null) =>
    pct == null || deltaMonth !== period
      ? null
      : { text: `${pct >= 0 ? "+" : ""}${pct}% MoM`, good: pct >= 0 };
  const overviewValue = (sen: number) =>
    overview ? formatCurrency(sen) : overviewError ? "—" : "…";
  const outstandingLive = !outTile.past && !stats;
  const opsHeroCells = [
    {
      icon: Package,
      label: "Made, Not Yet Delivered",
      value: tileValue(pdTile, pendingDeliveryLoading),
      note: pdTile.past ? pdTile.tag : undefined,
    },
    {
      icon: Clock,
      label: "Outstanding",
      value: outstandingLive ? (statsError ? "—" : "…") : tileValue(outTile, false),
      note: outTile.past ? outTile.tag : undefined,
    },
  ];
  const perfHeroCells = [
    {
      icon: DollarSign,
      // "This Month" only when the selected period is this month.
      label: isCurrentPeriod ? "This Month Sales" : "Sales",
      value: overviewValue(salesThisMonthSen),
      delta: heroDelta(salesDeltaPct),
    },
    {
      icon: FileText,
      label: isCurrentPeriod ? "This Month Invoices" : "Invoices",
      value: overviewValue(invoicesThisMonthSen),
      delta: heroDelta(invoiceDeltaPct),
    },
  ];
  // Plant Load tiles: same values as plant.rows; sub-labels say what each
  // number is. "Completed" is yesterday's count for the current month and the
  // month's LAST day for a past month (dashboard-overview.ts, completed widget).
  const lastDayLabel = (() => {
    const yr = Number(period.slice(0, 4));
    const mo = Number(period.slice(5, 7));
    return `${new Date(yr, mo, 0).getDate()} ${MONTHS_SHORT[mo - 1] ?? ""}`.trim();
  })();
  const phonePlantTiles = plant
    ? [
        { ...plant.rows[0], sub: isCurrentPeriod ? "12-day avg" : `${periodLabel(period)} avg` },
        { ...plant.rows[1], sub: "days · hours waiting" },
        { ...plant.rows[2], sub: "pending · bedframe / sofa" },
        { ...plant.rows[3], sub: `${isCurrentPeriod ? "yesterday" : lastDayLabel} · bedframe / sofa` },
      ]
    : [];

  // Header pieces, shared by the phone and tablet header layouts below.
  const greetingBlock = (
    <div style={{ flex: 1, minWidth: 0 }}>
      <div style={{ fontSize: 13, color: M.muted }}>{greeting()}</div>
      <div
        style={{
          fontSize: 18,
          fontWeight: 700,
          color: M.raisin,
          letterSpacing: "-0.3px",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {firstName}
      </div>
    </div>
  );
  const periodChip = isPhone ? (
    // Phone (Claude Design): 36px pill with a calendar icon, same sheet.
    <PhonePeriodPill label={periodLabel(period)} onClick={() => setPickerOpen(true)} />
  ) : (
    <>
      {/* Period chip — dc12 design v12: tap to pick last 12 months,
          re-fetches every analytics card under it. Defaults to current
          month so first paint matches the desktop Command Center. */}
      <button
        aria-label="Pick analytics period"
        onClick={() => setPickerOpen(true)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 5,
          flex: "none",
          height: 34,
          padding: "0 11px",
          borderRadius: 11,
          backgroundColor: M.card,
          border: `1px solid ${M.hairline}`,
          fontSize: 12,
          fontWeight: 700,
          color: M.taupe,
          cursor: "pointer",
          WebkitTapHighlightColor: "transparent",
        }}
      >
        {periodLabel(period)}
        <ChevronDown size={14} strokeWidth={1.75} color={M.taupe} />
      </button>
    </>
  );
  const headerActions = (
    <>
      {/* Global Search — CHANGELOG O.1. Opens GlobalSearchSheet which
          fans out across the preloaded localStorage cache (every
          endpoint in preload.ts). Searchable: customer / PO / SO /
          reference / doc number — across every module. */}
      <button
        onClick={() => setSearchOpen(true)}
        aria-label="Search"
        style={{
          width: 42,
          height: 42,
          borderRadius: "50%",
          backgroundColor: M.card,
          // Phone (Claude Design): borderless with a soft shadow.
          border: isPhone ? "none" : `1px solid ${M.hairline}`,
          boxShadow: isPhone ? SHADOW_HEADER_BTN : undefined,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flex: "none",
          cursor: "pointer",
          WebkitTapHighlightColor: "transparent",
        }}
      >
        <SearchIcon size={20} strokeWidth={1.75} color={M.ink} />
      </button>
      {/* Notification bell (round white button). The dot renders ONLY while a
          real notification is unread; it opens /m/updates (Notifications). */}
      <button
        aria-label={
          unreadNotifications > 0
            ? `Notifications, ${unreadNotifications} unread`
            : "Notifications"
        }
        onClick={() => navigate("/m/updates")}
        style={{
          width: 42,
          height: 42,
          borderRadius: "50%",
          backgroundColor: M.card,
          // Phone (Claude Design): borderless with a soft shadow.
          border: isPhone ? "none" : `1px solid ${M.hairline}`,
          boxShadow: isPhone ? SHADOW_HEADER_BTN : undefined,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          position: "relative",
          flex: "none",
          cursor: "pointer",
          WebkitTapHighlightColor: "transparent",
        }}
      >
        <Bell size={20} strokeWidth={1.75} color={M.ink} />
        {unreadNotifications > 0 ? (
          <span
            data-testid="mobile-notification-unread-dot"
            aria-hidden
            style={{
              position: "absolute",
              top: isPhone ? 9 : 8,
              right: isPhone ? 10 : 9,
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: isPhone ? "#9A3A2D" : "#C0463A",
              ...(isPhone
                ? { boxShadow: `0 0 0 2px ${M.card}` }
                : { border: `1.5px solid ${M.card}` }),
            }}
          />
        ) : null}
      </button>
    </>
  );

  // ---- Section blocks rendered in two places: their original slot on
  // tablets, and a different slot in a phone view. Moved here verbatim. ----
  // Mirrors dashboard KTile "This Month Sales" (overview.salesThisMonthSen).
  const salesKpi = (
        <KpiCard
          icon={DollarSign}
          accent="gold"
          label="This Month Sales"
          value={formatCurrency(salesThisMonthSen)}
          delta={
            salesDeltaPct == null
              ? null
              : {
                  text: `${salesDeltaPct >= 0 ? "+" : ""}${salesDeltaPct}% MoM`,
                  good: salesDeltaPct >= 0,
                }
          }
        />
  );
  // Mirrors dashboard KTile "This Month Invoices" (overview.invoicesThisMonthSen).
  const invoicesKpi = (
        <KpiCard
          icon={FileText}
          accent="info"
          label="This Month Invoices"
          value={formatCurrency(invoicesThisMonthSen)}
          delta={
            invoiceDeltaPct == null
              ? null
              : {
                  text: `${invoiceDeltaPct >= 0 ? "+" : ""}${invoiceDeltaPct}% MoM`,
                  good: invoiceDeltaPct >= 0,
                }
          }
        />
  );
  // Mirrors dashboard KTile "Pending Delivery" (consolidated live).
  const pendingKpi = (
        <KpiCard
          icon={Package}
          accent="moss"
          label="Made, Not Yet Delivered"
          note={pdTile.past ? pdTile.tag : undefined}
          // Lazy-loaded after first paint — show a placeholder until its two
          // deferred fetches resolve, then the real (dashboard-identical) value.
          value={tileValue(pdTile, pendingDeliveryLoading)}
          // Live point-in-time figure — no prior-period delta (as on desktop).
          delta={null}
        />
  );
  // Mirrors dashboard KTile "Outstanding" (stats.outstandingItemsSen).
  const outstandingKpi = (
        <KpiCard
          icon={Clock}
          accent="danger"
          label="Outstanding"
          note={outTile.past ? outTile.tag : undefined}
          value={tileValue(outTile, false)}
          // Live point-in-time figure — no prior-period delta (as on desktop).
          delta={null}
        />
  );
  const pipelineNote = pipeline.note;
  // ===== Order Pipeline — header + rate badge + bars + note =====
  // Phone: one stacked bar; /api/sales-orders/stats has no date filter, so
  // the phone card says "all months" (tablet keeps the month, WORK-TRACKER).
  const pipelineBlock = isPhone ? (
    <PhonePipeline
      confirmed={stats?.csRevenueSen ?? 0}
      delivered={stats?.deliveredItemsSen ?? 0}
      outstanding={stats?.outstandingItemsSen ?? 0}
      ratePct={pipeline.ratePct}
      note={pipeline.liveNote}
      state={statsState}
    />
  ) : (
    <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
        }}
      >
        <div>
          <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
            Order Pipeline · {periodLabel(period)}
          </div>
          <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
            shipped vs still to ship
          </div>
        </div>
        {pipeline.ratePct != null ? (
          <div style={{ textAlign: "right" }}>
            <div
              style={{
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: 0.5,
                color: "#A89F8D",
              }}
            >
              DELIVERED RATE
            </div>
            <div
              style={{
                fontSize: 17,
                fontWeight: 800,
                color: M_DELTA.up,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {Math.round(pipeline.ratePct)}%
            </div>
          </div>
        ) : null}
      </div>
      <div style={{ marginTop: 14 }}>
        {pipeline.bars.map((p) => (
          <div
            key={p.label}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              marginBottom: 10,
            }}
          >
            <span
              style={{
                width: 74,
                flex: "none",
                fontSize: 12,
                color: M.body,
                fontWeight: 600,
              }}
            >
              {p.label}
            </span>
            <span
              style={{
                flex: 1,
                height: 14,
                background: "#F0EBE0",
                borderRadius: 5,
                overflow: "hidden",
              }}
            >
              <span
                style={{
                  display: "block",
                  width: `${p.pct}%`,
                  height: "100%",
                  background: p.color,
                  borderRadius: 5,
                }}
              />
            </span>
            <span
              style={{
                width: 108,
                flex: "none",
                textAlign: "right",
                fontSize: 12,
                fontWeight: 700,
                color: M.raisin,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {formatCurrency(p.sen)}
            </span>
          </div>
        ))}
      </div>
      {pipelineNote ? (
        <div style={{ fontSize: 11, color: M.muted, marginTop: 6 }}>
          {pipelineNote}
        </div>
      ) : null}
    </MobileCard>
  );
  // ===== Stock alerts =====
  const stockAlertsBlock = isPhone ? (
    <PhoneStockAlerts
      total={lowStock.length}
      state={inventoryState}
      onOpen={() => navigate("/m/inventory")}
      rows={stockAlerts.map((rm) => {
        const qty = Number(rm.balanceQty) || 0;
        const min = typeof rm.minStock === "number" ? rm.minStock : null;
        return {
          id: rm.id,
          title: rm.description || rm.itemCode,
          code: `${rm.itemCode}${rm.itemGroup ? ` · ${rm.itemGroup}` : ""}`,
          qty,
          qtyText: `${qty} ${rm.baseUOM || ""}`.trim(),
          minText: min != null ? `min ${min}` : "low",
        };
      })}
    />
  ) : (
    <>
      <SectionHeader
        title="Stock alerts"
        right={
          stockAlerts.length > 0 ? (
            <span
              style={{
                background: M_ACCENT.danger.bg,
                color: M_ACCENT.danger.fg,
                fontSize: 11,
                fontWeight: 700,
                padding: "2px 9px",
                borderRadius: 20,
                border: "1px solid #E8B2A1",
              }}
            >
              {stockAlerts.length} low
            </span>
          ) : undefined
        }
      />
      <MobileCard padded={false} radius={16}>
        {stockAlerts.length === 0 ? (
          <EmptyRow text="No low-stock materials" />
        ) : (
          stockAlerts.map((rm, i) => {
            const qty = Number(rm.balanceQty) || 0;
            const min =
              typeof rm.minStock === "number" ? rm.minStock : null;
            const danger = qty === 0;
            const accent = danger ? M_ACCENT.danger : M_ACCENT.warning;
            const AlertIcon = danger ? CircleAlert : TriangleAlert;
            const last = i === stockAlerts.length - 1;
            return (
              <div
                key={rm.id}
                onClick={() => navigate("/m/inventory")}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    navigate("/m/inventory");
                  }
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: "13px 15px",
                  borderBottom: last
                    ? "none"
                    : `1px solid ${M.divider}`,
                  cursor: "pointer",
                  WebkitTapHighlightColor: "transparent",
                }}
              >
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: 34,
                    height: 34,
                    borderRadius: 10,
                    background: accent.bg,
                    flex: "none",
                  }}
                >
                  <AlertIcon size={17} strokeWidth={1.75} color={accent.fg} />
                </span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 13.5,
                      fontWeight: 600,
                      color: M.raisin,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {rm.description || rm.itemCode}
                  </div>
                  <div style={{ fontSize: 11.5, color: M.muted }}>
                    {rm.itemCode}
                    {rm.itemGroup ? ` · ${rm.itemGroup}` : ""}
                  </div>
                </div>
                <div style={{ textAlign: "right", flex: "none" }}>
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 700,
                      color: M_ACCENT.danger.fg,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {`${qty} ${rm.baseUOM || ""}`.trim()}
                  </div>
                  <div style={{ fontSize: 10.5, color: M.faint }}>
                    {min != null ? `min ${min}` : "low"}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </MobileCard>
    </>
  );
  // ===== Orders due =====
  // Phone title says what the list is: the six soonest open orders by
  // Expected DD (overdue included), not "this week". Tablet keeps its title.
  const ordersDueBlock = isPhone ? (
    <PhoneOrdersDue
      title="Orders due soonest"
      state={soListState}
      onOpen={() => navigate("/m/sales")}
      onSeeAll={() => navigate("/m/sales")}
      rows={ordersDue.map(({ so, overdue }) => ({
        id: so.id,
        so: soNumber(so),
        customer: so.customerName,
        status: so.status,
        dd: (so.hookkaExpectedDD || "").slice(0, 10),
        overdue,
        amount: formatCurrency(so.totalSen || 0),
      }))}
    />
  ) : (
    <>
      <SectionHeader
        title="Orders due this week"
        right={
          <button
            onClick={() => navigate("/m/sales")}
            style={{
              background: "none",
              border: "none",
              color: M.taupe,
              fontSize: 12.5,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            See all
          </button>
        }
      />
      <div style={{ display: "grid", gap: 10 }}>
        {ordersDue.length === 0 ? (
          <MobileCard padded={false} radius={16}>
            <EmptyRow text="No upcoming orders" />
          </MobileCard>
        ) : (
          ordersDue.map(({ so, overdue }) => (
            <OrderDueCard
              key={so.id}
              so={so}
              overdue={overdue}
              onClick={() => navigate("/m/sales")}
            />
          ))
        )}
      </div>
    </>
  );


  return (
    // Phones: MobileHeader owns the top safe-area inset; tablets keep the
    // original single-row header, which pads for it here.
    <div style={{ paddingTop: mode === "phone" ? 0 : "calc(env(safe-area-inset-top, 0px) + var(--review-strip, 0px))" }}>
      {mode === "phone" ? (
        <>
          {/* Phone (owner 2026-10-13, global header consistency): the shared
              sticky header row (hamburger | Home | search + bell), then a
              non-sticky row with the greeting and the period chip. */}
          <MobileHeader title="Home" menu trailing={headerActions} />
          <div style={{ display: "flex", alignItems: "flex-end", gap: 12, padding: "6px 18px 16px" }}>
            {greetingBlock}
            {periodChip}
          </div>
        </>
      ) : (
      /* ===== Tablet header — brand tile + greeting + period + search + bell ===== */
      <div style={{ padding: "12px 18px 16px" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}
        >
          {/* Brand tile — matches the ERP-mobile app icon (black bg, white "H",
              squircle corner). Owner 2026-06-28: use the erp-mobile logo, same
              rounding as the white-bg app icon. */}
          <div
            style={{
              width: 42,
              height: 42,
              borderRadius: 11,
              background: "#1F1D1B",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flex: "none",
            }}
          >
            <span style={{ fontWeight: 800, color: "#fff", fontSize: 19 }}>
              H
            </span>
          </div>
          {greetingBlock}
          {periodChip}
          {headerActions}
        </div>
      </div>
      )}

      <div style={{ padding: "0 18px" }}>
        {/* One-tap install offer (hidden once installed or dismissed). */}
        <InstallAppCard dismissible />
        {/* Phone only: Operations | Performance switch (owner 2026-10-13).
            Handoff style (owner 2026-10-21): wrapper 6px 18px 0 — this
            container already pads the 18px sides. */}
        {isPhone && (
          <div style={{ paddingTop: 6 }}>
            <SegmentedSwitch options={HOME_VIEWS} value={view} onChange={setView} ariaLabel="Home view" variant="prominent" />
          </div>
        )}
        {/* Phone (owner 2026-10-15, decision 2): the view's KPI hero comes
            BEFORE Quick Actions. Same values, notes and loading states as the
            tablet KpiCards below. */}
        {isPhone && (
          <PhoneHero
            eyebrow={view === "operations" ? "OPERATIONS" : "PERFORMANCE"}
            periodText={periodLabel(period)}
            cells={view === "operations" ? opsHeroCells : perfHeroCells}
            width={contentWidth}
          />
        )}
        {/* ===== Quick actions (FIRST per dc13 order on tablets) ===== */}
        {show("operations") && (
          isPhone ? (
            <PhoneQuickActions
              actions={[
                { icon: Plus, label: "New SO", hex: M_ACCENT.gold.fg, onClick: () => setFormSpec(newSalesOrderSpec()) },
                { icon: Truck, label: "Delivery", hex: M_ACCENT.info.fg, onClick: () => setFormSpec(newDeliveryOrderSpec()) },
                // Opens the New Purchase Order form, so it is labelled as one
                // (it used to read "Receive", which is goods receiving).
                { icon: ShoppingBag, label: "New PO", hex: M_ACCENT.moss.fg, onClick: () => setFormSpec(newPurchaseOrderSpec()) },
                { icon: HardHat, label: "Staff", hex: M_ACCENT.plum.fg, onClick: () => navigate("/m/employees") },
              ]}
            />
          ) : (
          <div style={{ display: "flex", gap: 9, marginTop: 14 }}>
            <QuickAction
              icon={Plus}
              accent="gold"
              label="New SO"
              onClick={() => setFormSpec(newSalesOrderSpec())}
            />
            <QuickAction
              icon={Truck}
              accent="info"
              label="Delivery"
              onClick={() => setFormSpec(newDeliveryOrderSpec())}
            />
            <QuickAction
              icon={PackageCheck}
              accent="moss"
              label="Receive"
              onClick={() => setFormSpec(newPurchaseOrderSpec())}
            />
            <QuickAction
              icon={HardHat}
              accent="plum"
              label="Staff"
              // No staff-create endpoint is in scope. Route to the directory.
              onClick={() => navigate("/m/employees")}
            />
          </div>
          )
        )}

        {/* ===== KPI grid — 2×2 on phone, 1×4 on fold (dc13 sizing — was
            too loose at 25px font, dc13 uses 18px + tighter padding). ===== */}
        {/* Tablets: all four, original order. Phones show the hero above. */}
        {!isPhone && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: expanded ? "repeat(4, minmax(0, 1fr))" : "1fr 1fr",
              gap: 9,
              marginTop: 11,
            }}
          >
            {salesKpi}
            {invoicesKpi}
            {pendingKpi}
            {outstandingKpi}
          </div>
        )}

        {/* ===== Daily Report — dc12: total + 4 chips (Overdue / SO no DO /
            PO not received / Low efficiency). Each chip taps through to the
            relevant module screen. Chips with 0 count hide. */}
        {show("operations") && (
          isPhone ? (
            <PhoneDailyReport
              total={dailyReportTotal}
              state={complianceState}
              chips={dailyChips.map((c) => ({
                label: c.label,
                count: c.count,
                dest: DAILY_DEST[c.to] ?? c.to,
                onClick: () => navigate(c.to),
              }))}
            />
          ) : (
          <MobileCard
            radius={16}
            style={{ padding: "15px 16px", marginTop: 14 }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
              <div
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 11,
                  background: M_ACCENT.gold.bg,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flex: "none",
                }}
              >
                <ClipboardCheck size={20} strokeWidth={1.75} color={M.taupe} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    letterSpacing: 1,
                    color: "#A89F8D",
                  }}
                >
                  DAILY REPORT
                </div>
                <div
                  style={{
                    fontSize: 22,
                    fontWeight: 800,
                    color: M.raisin,
                    letterSpacing: "-0.4px",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {dailyReportTotal}
                </div>
              </div>
            </div>
            <div style={{ fontSize: 11.5, color: M.muted, marginTop: 3 }}>
              process &amp; SOP exceptions to action today
            </div>
            {dailyChips.length > 0 ? (
              <div
                style={{ display: "flex", flexWrap: "wrap", gap: 7, marginTop: 11 }}
              >
                {dailyChips.map((c) => (
                  <span
                    key={c.label}
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(c.to);
                    }}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        navigate(c.to);
                      }
                    }}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: M_ACCENT.danger.fg,
                      background: M_ACCENT.danger.bg,
                      border: "1px solid #E8B2A1",
                      padding: "3px 9px",
                      borderRadius: 20,
                      cursor: "pointer",
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {c.label} <b>{c.count}</b>
                  </span>
                ))}
              </div>
            ) : null}
          </MobileCard>
          )
        )}

        {/* Phone Operations: Orders due, then Order Pipeline. */}
        {isPhone && view === "operations" && (
          <>
            {ordersDueBlock}
            {pipelineBlock}
          </>
        )}

        {/* ===== Revenue — 3-line area chart (per-day x-axis) ===== */}
        {show("performance") && revenue ? (
          isPhone ? (
            <PhoneRevenue
              periodText={periodLabel(period)}
              lines={revenue.lines}
              days={revenue.days}
              hidden={revHide}
              onToggle={(k) => setRevHide((p) => ({ ...p, [k]: !p[k] }))}
            />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Revenue · {periodLabel(period)}
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              Sales Orders · Invoices · Production · tap a name in the legend to show or hide it
            </div>
            <CatPills value={revCat} onChange={setRevCat} splitReady={!!split?.revenue} />
            <div style={{ display: "flex", gap: 14, margin: "12px 0 8px" }}>
              {revenue.lines.map((l) => {
                const hidden = !!revHide[l.key];
                return (
                  <span
                    key={l.key}
                    onClick={() =>
                      setRevHide((p) => ({ ...p, [l.key]: !p[l.key] }))
                    }
                    style={{
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 11,
                      color: hidden ? M.faint : M.body,
                      fontWeight: 600,
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: hidden ? "#E2DDD8" : l.color,
                      }}
                    />
                    {l.label}
                  </span>
                );
              })}
            </div>
            <svg
              viewBox={`0 0 ${REV_W} ${REV_H}`}
              width="100%"
              height="148"
              preserveAspectRatio="none"
            >
              {revenue.grid.map((g, i) => (
                <line
                  key={`g${i}`}
                  x1="0"
                  y1={g.y}
                  x2={REV_W}
                  y2={g.y}
                  stroke="#F2EEE6"
                  strokeWidth="1"
                />
              ))}
              {revenue.lines
                .filter((l) => !revHide[l.key])
                .map((l) => (
                  <polyline
                    key={l.key}
                    points={l.points}
                    fill="none"
                    stroke={l.color}
                    strokeWidth="2"
                    strokeDasharray={l.dash || undefined}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                ))}
            </svg>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                marginTop: 4,
              }}
            >
              {revenue.days.map((d, i) => (
                <span
                  key={`d${i}`}
                  style={{ fontSize: 8.5, color: "#A89F8D" }}
                >
                  {d.d}
                </span>
              ))}
            </div>
          </MobileCard>
          )
        ) : null}

        {/* Phone Operations: "Production" heading over Plant Load +
            Department Backlog (owner decision 5). */}
        {isPhone && view === "operations" && (plant || deptBacklog) ? (
          <PhoneSectionHeading icon={Factory} title="Production" />
        ) : null}

        {/* ===== Department Revenue — one bar per production department ===== */}
        {deptRev ? (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Department Revenue · {periodLabel(period)}
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              Full order value per department, same rule as Production · equal bars = balanced
            </div>
            <CatPills value={deptCat} onChange={setDeptCat} />
            <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 4 }}>
              {deptRev.rows.map((r) => (
                <div key={r.code}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: M.raisin }}>{r.label}</span>
                    <span style={{ fontSize: 12.5, fontWeight: 700, color: M.raisin, fontVariantNumeric: "tabular-nums" }}>
                      {formatCurrency(r.value)}
                    </span>
                  </div>
                  <div style={{ height: 6, borderRadius: 3, background: "#F2EEE6", marginTop: 4 }}>
                    <div
                      style={{
                        height: 6,
                        borderRadius: 3,
                        width: `${(r.value / deptRev.max) * 100}%`,
                        background: "#C9A961",
                      }}
                    />
                  </div>
                  {deptCat === "all" ? (
                    <div style={{ fontSize: 10.5, color: M.muted, marginTop: 3, fontVariantNumeric: "tabular-nums" }}>
                      Bedframe {formatCurrency(r.bedframe)} · Sofa {formatCurrency(r.sofa)}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </MobileCard>
        ) : null}

        {/* ===== Plant Load — gauge + workforce/queue-load + 4 rows ===== */}
        {show("operations") && plant ? (
          isPhone ? (
            <PhonePlantLoad
              queue={plant.queue}
              loadPct={plant.loadPct}
              workforce={plant.workforce}
              tiles={phonePlantTiles}
            />
          ) : (
          <MobileCard radius={16} style={{ padding: 16, marginTop: 14 }}>
            <div
              style={{
                textAlign: "center",
                fontSize: 14.5,
                fontWeight: 700,
                color: M.raisin,
              }}
            >
              Plant Load
            </div>
            <div
              style={{
                textAlign: "center",
                fontSize: 11,
                color: M.muted,
                marginTop: 2,
              }}
            >
              backlog vs daily capacity
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "center",
                margin: "16px 0",
              }}
            >
              <div style={{ position: "relative", width: 140, height: 140 }}>
                <div
                  style={{
                    width: 140,
                    height: 140,
                    borderRadius: "50%",
                    transform: "rotate(135deg)",
                    background: `conic-gradient(#9A3A2D 0% ${
                      plant.loadPct ?? 0
                    }%, #F0EBE0 ${plant.loadPct ?? 0}% 100%)`,
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    top: 18,
                    left: 18,
                    width: 104,
                    height: 104,
                    borderRadius: "50%",
                    background: "#fff",
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <span
                    style={{
                      fontSize: 28,
                      fontWeight: 800,
                      color: M.raisin,
                      letterSpacing: -1,
                    }}
                  >
                    {plant.queue}
                  </span>
                  <span
                    style={{
                      fontSize: 10,
                      fontWeight: 700,
                      letterSpacing: 1,
                      color: "#A89F8D",
                    }}
                  >
                    QUEUE
                  </span>
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, marginBottom: 6 }}>
              <PlantStat
                label="WORKFORCE"
                value={plant.workforce != null ? String(plant.workforce) : "—"}
              />
              <PlantStat
                label="QUEUE LOAD"
                value={plant.loadPct != null ? `${plant.loadPct}%` : "—"}
                color="#9A3A2D"
              />
            </div>
            {plant.rows.map((r, i) => {
              const Icon = r.icon;
              return (
                <div
                  key={`pr${i}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "10px 2px",
                    borderTop: `1px solid ${M.divider}`,
                  }}
                >
                  <Icon size={16} strokeWidth={1.75} color="#9A9082" />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 12.5,
                      color: M.body,
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.label}{" "}
                    <span style={{ color: "#A89F8D", fontWeight: 500 }}>
                      · {r.sub}
                    </span>
                  </span>
                  <span
                    style={{
                      flex: "none",
                      fontSize: 12.5,
                      fontWeight: 800,
                      color: M.raisin,
                      whiteSpace: "nowrap",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {r.value}
                  </span>
                </div>
              );
            })}
          </MobileCard>
          )
        ) : null}

        {/* ===== Order Pipeline ===== (phone: under Orders due) */}
        {!isPhone && pipelineBlock}

        {/* ===== Worker Efficiency — TOP 5 + LOWEST 5 ===== */}
        {show("performance") && workerEff ? (
          isPhone ? (
            <PhoneWorkerEfficiency periodText={periodLabel(period)} top={workerEff.top} low={workerEff.low} />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Worker Efficiency
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              production mins ÷ clocked hours · {periodLabel(period)}
            </div>
            <div
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: M_DELTA.up,
                margin: "13px 0 3px",
                letterSpacing: 0.5,
              }}
            >
              TOP 5
            </div>
            {workerEff.top.map((w, i) => (
              <WorkerRow key={`wt${i}`} w={w} first={i === 0} />
            ))}
            <div
              style={{
                fontSize: 11,
                fontWeight: 700,
                color: M_DELTA.down,
                margin: "14px 0 3px",
                letterSpacing: 0.5,
              }}
            >
              LOWEST 5
            </div>
            {workerEff.low.map((w, i) => (
              <WorkerRow key={`wl${i}`} w={w} first={i === 0} />
            ))}
          </MobileCard>
          )
        ) : null}

        {/* ===== Sales by Customer — category tabs + donut + rows ===== */}
        {show("performance") && salesByCustomer ? (
          isPhone ? (
            <PhoneSalesByCustomer
              cat={sbcCat}
              onCat={setSbcCat}
              rows={salesByCustomer.rows.map((r) => ({
                name: r.name,
                total: formatCurrency(r.total),
                pct: r.pct,
                sub: r.sub,
              }))}
              top3={salesByCustomer.top3}
              total={formatCurrency(salesByCustomer.total)}
            />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Sales by Customer
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              avg order value · bedframe/unit vs sofa/set
            </div>
            <div style={{ display: "flex", gap: 6, marginTop: 11 }}>
              {(["all", "bedframe", "sofa"] as const).map((k) => {
                const active = sbcCat === k;
                return (
                  <span
                    key={k}
                    onClick={() => setSbcCat(k)}
                    style={{
                      padding: "5px 12px",
                      borderRadius: 8,
                      fontSize: 11.5,
                      fontWeight: 700,
                      cursor: "pointer",
                      border: `1px solid ${active ? "#5E5129" : M.hairline}`,
                      background: active ? "#5E5129" : "#fff",
                      color: active ? "#fff" : M.body,
                      WebkitTapHighlightColor: "transparent",
                    }}
                  >
                    {k === "all" ? "All" : k === "bedframe" ? "Bedframe" : "Sofa"}
                  </span>
                );
              })}
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 14,
                margin: "15px 0",
              }}
            >
              <div
                style={{
                  position: "relative",
                  width: 104,
                  height: 104,
                  flex: "none",
                }}
              >
                <div
                  style={{
                    width: 104,
                    height: 104,
                    borderRadius: "50%",
                    background: salesByCustomer.donut,
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    top: 22,
                    left: 22,
                    width: 60,
                    height: 60,
                    borderRadius: "50%",
                    background: "#fff",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <span
                    style={{
                      fontSize: 9,
                      color: "#A89F8D",
                      fontWeight: 700,
                    }}
                  >
                    TOP 3
                  </span>
                  <span
                    style={{
                      fontSize: 16,
                      fontWeight: 800,
                      color: M.raisin,
                    }}
                  >
                    {salesByCustomer.top3}%
                  </span>
                </div>
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 11, color: M.muted }}>Total</div>
                <div
                  style={{
                    fontSize: 18,
                    fontWeight: 800,
                    color: M.raisin,
                    letterSpacing: -0.4,
                  }}
                >
                  {formatCurrency(salesByCustomer.total)}
                </div>
              </div>
            </div>
            {salesByCustomer.rows.map((r, i) => (
              <div
                key={`sbc${i}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  padding: "9px 0",
                  borderTop: i === 0 ? "none" : `1px solid ${M.divider}`,
                }}
              >
                <span
                  style={{
                    width: 9,
                    height: 9,
                    borderRadius: 2,
                    background: r.color,
                    flex: "none",
                  }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 12.5,
                      fontWeight: 700,
                      color: M.raisin,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.name}{" "}
                    <span style={{ color: "#A89F8D", fontWeight: 600 }}>
                      · {r.pct}%
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 10.5,
                      color: M.muted,
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {r.sub}
                  </div>
                </div>
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 800,
                    color: M.raisin,
                    flex: "none",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {formatCurrency(r.total)}
                </span>
              </div>
            ))}
          </MobileCard>
          )
        ) : null}

        {/* ===== Top Sellers — BEDFRAME by units · SOFA by sets ===== */}
        {show("performance") && topSellers ? (
          isPhone ? (
            <PhoneTopSellers bed={topSellers.bed} sofa={topSellers.sofa} />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Top Sellers
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              bedframe by units · sofa by sets
            </div>
            {topSellers.bed.length > 0 ? (
              <>
                <SubHead label="BEDFRAME" />
                {topSellers.bed.map((t, i) => (
                  <SellerRow key={`tb${i}`} t={t} first={i === 0} />
                ))}
              </>
            ) : null}
            {topSellers.sofa.length > 0 ? (
              <>
                <SubHead label="SOFA" />
                {topSellers.sofa.map((t, i) => (
                  <SellerRow key={`ts${i}`} t={t} first={i === 0} />
                ))}
              </>
            ) : null}
          </MobileCard>
          )
        ) : null}

        {/* ===== Fabric Usage — BEDFRAME + SOFA (code, metres, avg/m) ===== */}
        {show("performance") && fabricUsage ? (
          isPhone ? (
            <PhoneFabricUsage
              bedAvg={fabricUsage.bedAvg}
              sofaAvg={fabricUsage.sofaAvg}
              bed={fabricUsage.bed}
              sofa={fabricUsage.sofa}
            />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
                Fabric Usage
              </div>
              <div style={{ fontSize: 11, color: M.muted }}>avg cost /m</div>
            </div>
            {fabricUsage.bed.length > 0 ? (
              <>
                <SubHead label={`BEDFRAME · ${fabricUsage.bedAvg}`} />
                {fabricUsage.bed.map((f, i) => (
                  <FabricRow key={`fb${i}`} f={f} first={i === 0} />
                ))}
              </>
            ) : null}
            {fabricUsage.sofa.length > 0 ? (
              <>
                <SubHead label={`SOFA · ${fabricUsage.sofaAvg}`} />
                {fabricUsage.sofa.map((f, i) => (
                  <FabricRow key={`fs${i}`} f={f} first={i === 0} />
                ))}
              </>
            ) : null}
          </MobileCard>
          )
        ) : null}

        {/* ===== Department Backlog — bottleneck first ===== */}
        {show("operations") && deptBacklog ? (
          isPhone ? (
            <PhoneDeptBacklog rows={deptBacklog} />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Department Backlog
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              active work vs daily capacity · bottleneck first
            </div>
            <div style={{ marginTop: 13 }}>
              {deptBacklog.map((d, i) => (
                <div
                  key={`db${i}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    marginBottom: 9,
                  }}
                >
                  <span
                    style={{
                      width: 84,
                      flex: "none",
                      fontSize: 11.5,
                      color: M.body,
                      fontWeight: 600,
                    }}
                  >
                    {d.dept}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      height: 10,
                      background: "#F0EBE0",
                      borderRadius: 5,
                      overflow: "hidden",
                    }}
                  >
                    <span
                      style={{
                        display: "block",
                        width: `${d.pct}%`,
                        height: "100%",
                        background: d.color,
                        borderRadius: 4,
                      }}
                    />
                  </span>
                  <span
                    style={{
                      width: 42,
                      flex: "none",
                      textAlign: "right",
                      fontSize: 11.5,
                      fontWeight: 800,
                      color: d.dColor,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {d.days}
                  </span>
                </div>
              ))}
            </div>
          </MobileCard>
          )
        ) : null}

        {/* Phone Operations: Stock alerts sit above Purchasing. */}
        {isPhone && view === "operations" && stockAlertsBlock}

        {/* ===== Purchasing — open POs + month spend + top suppliers ===== */}
        {show("operations") && purchasing ? (
          isPhone ? (
            <PhonePurchasing
              openPOs={purchasing.openPOs}
              spend={purchasing.spend}
              suppliers={purchasing.suppliers}
            />
          ) : (
          <MobileCard radius={16} style={{ padding: "15px 16px", marginTop: 14 }}>
            <div style={{ fontSize: 14.5, fontWeight: 700, color: M.raisin }}>
              Purchasing
            </div>
            <div style={{ fontSize: 11, color: M.muted, marginTop: 2 }}>
              open POs · spend
            </div>
            <div style={{ display: "flex", gap: 10, margin: "13px 0" }}>
              <PlantStat label="OPEN POS" value={String(purchasing.openPOs)} />
              <PlantStat
                label="SPEND / MONTH"
                value={purchasing.spend}
                size="sm"
              />
            </div>
            {purchasing.suppliers.length > 0 ? (
              <>
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: "#A89F8D",
                    letterSpacing: 0.5,
                    marginBottom: 2,
                  }}
                >
                  TOP SUPPLIERS
                </div>
                {purchasing.suppliers.map((s, i) => (
                  <div
                    key={`sup${i}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "7px 0",
                      borderTop: i === 0 ? "none" : `1px solid ${M.divider}`,
                    }}
                  >
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 12,
                        fontWeight: 600,
                        color: M.raisin,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {s.name}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 800,
                        color: M.raisin,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {s.amt}
                    </span>
                  </div>
                ))}
              </>
            ) : null}
          </MobileCard>
          )
        ) : null}

        {/* ===== Stock alerts ===== (phone: above Purchasing) */}
        {!isPhone && stockAlertsBlock}

        {/* ===== Orders due ===== (phone: under Daily Report) */}
        {!isPhone && ordersDueBlock}
      </div>

      <div style={{ height: 8 }} />

      {/* Quick-action create forms. On save the sheet closes and we navigate
          to the new document's detail. */}
      <FormSheet
        open={formSpec != null}
        onClose={() => setFormSpec(null)}
        spec={formSpec}
        onSaved={(to) => {
          setFormSpec(null);
          if (to) navigate(to);
        }}
      />

      {/* Global search overlay (CHANGELOG O.1) — Home header's search icon. */}
      <GlobalSearchSheet open={searchOpen} onClose={() => setSearchOpen(false)} />

      {/* Period picker — dc12: pick from the last 12 months. Tapping a row
          updates `period`, refetches the 9 analytics cards, closes the sheet. */}
      <Sheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="Period"
      >
        {isPhone ? (
          <PhonePeriodList
            options={periodOptions}
            value={period}
            onPick={(ym) => {
              setPeriod(ym);
              setPickerOpen(false);
            }}
          />
        ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          {periodOptions.map((opt) => {
            const active = opt.ym === period;
            return (
              <button
                key={opt.ym}
                onClick={() => {
                  setPeriod(opt.ym);
                  setPickerOpen(false);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "13px 14px",
                  border: "none",
                  background: active ? M_ACCENT.gold.bg : "transparent",
                  borderRadius: 11,
                  cursor: "pointer",
                  fontFamily: "inherit",
                  WebkitTapHighlightColor: "transparent",
                }}
              >
                <span
                  style={{
                    fontSize: 14,
                    fontWeight: active ? 700 : 500,
                    color: active ? M.taupe : M.raisin,
                  }}
                >
                  {opt.label}
                </span>
                {active ? (
                  <Check size={17} strokeWidth={2} color={M.taupe} />
                ) : null}
              </button>
            );
          })}
        </div>
        )}
      </Sheet>
    </div>
  );
}

// --------------------------------------------------------------------------

type AccentKey = keyof typeof M_ACCENT;

function KpiCard({
  icon: Icon,
  accent,
  label,
  value,
  delta,
  note,
}: {
  icon: LucideIcon;
  accent: AccentKey;
  label: string;
  value: string;
  delta: { text: string; good: boolean } | null;
  /** Small muted line under the label, e.g. "as of 2026-09-30". */
  note?: string;
}) {
  // dc13 mobile tightening: 13×14 padding · 18px value · 11.5px label ·
  // delta on its own line under the label. Was 15×16 / 25px / 12px / delta
  // in the header row — owner flagged it as "松垮" (too loose).
  const c = M_ACCENT[accent];
  return (
    <MobileCard radius={14} style={{ padding: "13px 14px", minWidth: 0 }}>
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 30,
          height: 30,
          borderRadius: 9,
          background: c.bg,
        }}
      >
        <Icon size={16} strokeWidth={1.75} color={c.fg} />
      </span>
      <div
        style={{
          fontSize: 18,
          fontWeight: 800,
          letterSpacing: "-0.4px",
          color: M.raisin,
          marginTop: 9,
          lineHeight: 1.1,
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {value}
      </div>
      <div
        style={{
          fontSize: 11.5,
          color: M.ink,
          fontWeight: 600,
          marginTop: 3,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {label}
      </div>
      {delta ? (
        <div
          style={{
            fontSize: 10.5,
            fontWeight: 600,
            color: delta.good ? M_DELTA.up : M_DELTA.down,
            marginTop: 1,
          }}
        >
          {delta.text}
        </div>
      ) : null}
      {note ? (
        <div style={{ fontSize: 10.5, fontWeight: 600, color: M.muted, marginTop: 1 }}>{note}</div>
      ) : null}
    </MobileCard>
  );
}

function QuickAction({
  icon: Icon,
  accent,
  label,
  onClick,
}: {
  icon: LucideIcon;
  accent: AccentKey;
  label: string;
  onClick: () => void;
}) {
  const c = M_ACCENT[accent];
  return (
    <button
      onClick={onClick}
      style={{
        flex: 1,
        backgroundColor: M.card,
        border: `1px solid ${M.border}`,
        borderRadius: 14,
        padding: "13px 8px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 7,
        cursor: "pointer",
        WebkitTapHighlightColor: "transparent",
      }}
    >
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 38,
          height: 38,
          borderRadius: 12,
          background: c.bg,
        }}
      >
        <Icon size={20} strokeWidth={1.75} color={c.fg} />
      </span>
      <span style={{ fontSize: 11, fontWeight: 600, color: M.ink }}>
        {label}
      </span>
    </button>
  );
}

// All / Bedframe / Sofa pills for the revenue cards (owner 2026-10-15).
// Bedframe / Sofa read the split feed; until it has landed (`splitReady`
// false) only All can be picked, so the card never empties under the pills.
function CatPills({
  value,
  onChange,
  splitReady = true,
}: {
  value: RevCat;
  onChange: (v: RevCat) => void;
  splitReady?: boolean;
}) {
  return (
    <div style={{ display: "flex", gap: 6, margin: "10px 0 6px" }}>
      {(
        [
          ["all", "All"],
          ["bedframe", "Bedframe"],
          ["sofa", "Sofa"],
        ] as const
      ).map(([v, label]) => {
        const on = value === v;
        const disabled = v !== "all" && !splitReady;
        return (
          <button
            key={v}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            onClick={() => onChange(v)}
            style={{
              border: "none",
              borderRadius: 999,
              padding: "5px 12px",
              fontSize: 11.5,
              fontWeight: 600,
              background: on ? "#5E5129" : "#F5F2ED",
              color: on ? "#FFFFFF" : M.body,
              opacity: disabled ? 0.45 : 1,
              WebkitTapHighlightColor: "transparent",
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function SectionHeader({
  title,
  right,
}: {
  title: string;
  right?: React.ReactNode;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        margin: "22px 2px 11px",
      }}
    >
      <span style={{ fontSize: 16, fontWeight: 700, color: M.raisin }}>
        {title}
      </span>
      {right ?? null}
    </div>
  );
}

function OrderDueCard({
  so,
  overdue,
  onClick,
}: {
  so: OrderDueRow;
  overdue: boolean;
  onClick: () => void;
}) {
  const sem: SemanticStyle =
    SO_STATUS_COLOR[so.status as keyof typeof SO_STATUS_COLOR] ??
    SO_STATUS_COLOR.DRAFT;
  const dd = (so.hookkaExpectedDD || "").slice(0, 10);
  return (
    <MobileCard onClick={onClick} radius={15} style={{ padding: "14px 15px" }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <span
          style={{
            fontSize: 12,
            fontWeight: 700,
            color: M.taupe,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {soNumber(so)}
        </span>
        <StatusPill style={sem} label={so.status} size="sm" />
      </div>
      <div
        style={{
          fontSize: 14.5,
          fontWeight: 600,
          color: M.raisin,
          marginTop: 7,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {so.customerName}
      </div>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          marginTop: 10,
          paddingTop: 10,
          borderTop: `1px solid ${M.divider}`,
        }}
      >
        <span
          style={{
            fontSize: 11.5,
            color: overdue ? M_DELTA.down : M.muted,
            fontVariantNumeric: "tabular-nums",
            fontWeight: overdue ? 600 : 400,
          }}
        >
          Exp. DD {dd || "—"}
        </span>
        <span style={{ flex: 1 }} />
        <span
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: M.raisin,
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {formatCurrency(so.totalSen || 0)}
        </span>
      </div>
    </MobileCard>
  );
}

function EmptyRow({ text }: { text: string }) {
  return (
    <div
      style={{
        padding: "20px 14px",
        textAlign: "center",
        color: M.muted,
        fontSize: 13,
      }}
    >
      {text}
    </div>
  );
}

// ---- v12 dashboard card helpers ----------------------------------------------

/** Small stat tile used inside Plant Load + Purchasing cards. */
function PlantStat({
  label,
  value,
  color,
  size,
}: {
  label: string;
  value: string;
  color?: string;
  size?: "sm";
}) {
  return (
    <div
      style={{
        flex: 1,
        background: M.paper,
        border: `1px solid #EFE9DF`,
        borderRadius: 12,
        padding: 11,
        textAlign: "center",
      }}
    >
      <div
        style={{
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 0.5,
          color: "#A89F8D",
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: size === "sm" ? 15.5 : 18,
          fontWeight: 800,
          color: color ?? M.raisin,
          marginTop: 3,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {value}
      </div>
    </div>
  );
}

/** Tiny section subhead used inside Top Sellers + Fabric Usage cards. */
function SubHead({ label }: { label: string }) {
  return (
    <div
      style={{
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: 0.5,
        color: "#A89F8D",
        margin: "13px 0 2px",
      }}
    >
      {label}
    </div>
  );
}

/** Row in Worker Efficiency card (TOP / LOWEST 5). Colour by efficiency band. */
function WorkerRow({
  w,
  first,
}: {
  w: { name: string; dept: string; pct: number };
  first: boolean;
}) {
  const pctColor =
    w.pct >= 100 ? M_DELTA.up : w.pct >= 70 ? M.gold : M_DELTA.down;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "7px 0",
        borderTop: first ? "none" : `1px solid ${M.divider}`,
      }}
    >
      <span
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 12.5,
          fontWeight: 600,
          color: M.raisin,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {w.name}{" "}
        <span style={{ color: "#A89F8D", fontWeight: 500 }}>· {w.dept}</span>
      </span>
      <span
        style={{
          fontSize: 12.5,
          fontWeight: 800,
          color: pctColor,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {Math.round(w.pct)}%
      </span>
    </div>
  );
}

/** Row in Top Sellers card. */
function SellerRow({
  t,
  first,
}: {
  t: { code: string; qty: string; amt: string };
  first: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "7px 0",
        borderTop: first ? "none" : `1px solid ${M.divider}`,
      }}
    >
      <span style={{ fontSize: 12.5, fontWeight: 700, color: M.raisin }}>
        {t.code}
      </span>
      <span style={{ fontSize: 11, color: "#A89F8D" }}>{t.qty}</span>
      <span style={{ flex: 1 }} />
      <span
        style={{
          fontSize: 12.5,
          fontWeight: 800,
          color: M.raisin,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {t.amt}
      </span>
    </div>
  );
}

/** Row in Fabric Usage card. */
function FabricRow({
  f,
  first,
}: {
  f: { code: string; used: string; avg: string };
  first: boolean;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 0",
        borderTop: first ? "none" : `1px solid ${M.divider}`,
      }}
    >
      <span
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 12.5,
          fontWeight: 600,
          color: M.raisin,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {f.code}
      </span>
      <span style={{ fontSize: 11.5, color: "#9A9082" }}>{f.used}</span>
      <span
        style={{
          width: 74,
          textAlign: "right",
          fontSize: 12,
          fontWeight: 700,
          color: M.raisin,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {f.avg}
      </span>
    </div>
  );
}
