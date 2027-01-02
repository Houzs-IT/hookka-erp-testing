// ===========================================================================
// Dashboard B — experimental "Command" reporting view.
//
// Same data + same numbers as /dashboard (reuses the identical fetches +
// pending-delivery + efficiency computations) and the SAME visual language
// as the rest of the app (light theme, brand brown, app font, white rounded
// cards). The upgrade vs /dashboard is the layout + a real revenue chart,
// not a different skin. Self-contained & disposable: delete this folder,
// the /dashboard-b route line, and the sidebar line to remove it.
// ===========================================================================
import { useTodayMY, useMonthChoice } from "@/lib/use-today";
import { usePermissions } from "@/lib/use-permission";
import { CAT, NEUTRAL, STATUS } from "@/lib/chart-standard";
import { Suspense, useMemo, useState } from "react";
import { lazyPage as lazy } from "@/lib/missing-file";
import { categoryDays, FABRIC_ROWS_SHOWN } from "@/pages/dashboards/dashboard-widgets-lib";
import {
  backlogMonthKeys,
  deptMonthSegments,
  filterDeptByMonths,
  filterJobs,
  monthColor,
  shownBacklogMin,
  type JobsMonth,
  type MonthMin,
} from "@/pages/dashboards/backlog-months";
import { bucketLabel, NO_DATE, OVERDUE } from "@/lib/delivery-bucket";
import { toggleBacklogCategory, toggleBacklogMonth, useBacklogToggles } from "@/pages/dashboards/backlog-toggle-store";
import { CompletedDrill } from "./CompletedDrill";
import { InvoiceListDrill, OutstandingDrill, PendingDeliveryDrill, SoListDrill } from "./KpiDrills";
import { parseDashPeriod } from "../../api/lib/dash-period";
import { Link } from "react-router-dom";
import { Card, CardContent } from "@/components/ui/card";
import { formatCurrency } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { useCachedJson, isUnknownOutcome } from "@/lib/cached-fetch";
import { useRevalidateOnShow } from "@/pages/dashboards/keep-alive";
import { FrameCard, FrameTiles } from "@/components/ui/frame-card";
import { OcrAccuracyCard } from "./OcrAccuracyCard";
import { DeptRevenueCard, CatToggle } from "./DeptRevenueCard";
import { pickCat, type RevCat, type RevenueSplitResp } from "./revenue-split";
import { dropIdleSundays } from "@/lib/idle-sundays";
import { SO_STATUS_LABEL } from "@/lib/status-labels";
import { perWorkerMin } from "@/pages/m/screens/dashboard/ops-lib";
// recharts (~357 KB) is loaded lazily so the KPI numbers paint first; the
// chart code streams in behind a placeholder. See ./charts.tsx.
const RevenueChart = lazy(() =>
  import("./charts").then((m) => ({ default: m.RevenueChart })),
);
const CustomerPieChart = lazy(() =>
  import("./charts").then((m) => ({ default: m.CustomerPieChart })),
);
import {
  DollarSign,
  FileText,
  Clock,
  Package,
  Factory,
  CheckCircle2,
  X,
  ArrowUpRight,
  ArrowDownRight,
  Scissors,
  ClipboardCheck,
  Info,
} from "lucide-react";

// ---------- API response types (mirror /dashboard) ----------
type SoStats = {
  success?: boolean;
  total?: number;
  csRevenueSen?: number;
  deliveredItemsSen?: number;
  outstandingItemsSen?: number;
  byStatus?: Record<string, number>;
  revenueByStatus?: Record<string, number>;
};

// Order Pipeline's "by status" rows, in the order an SO moves through them.
const PIPELINE_STATUSES = ["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "SHIPPED", "DELIVERED", "INVOICED", "ON_HOLD"]
  .map((s) => [s, SO_STATUS_LABEL[s]] as const);
type JobsBreakdown = {
  bedframeUnits: number;
  sofaSets: number;
  byCustomer: { customer: string; bedframeUnits: number; sofaSets: number }[];
};
/**
 * One category's customer-revenue concentration, over ALL customers with
 * revenue in the period. `largestPct` / `top10Pct` are null — never 0 — when
 * the period has no revenue: 0% concentration reads as "perfectly spread",
 * which is a claim, and "no revenue observed" is not that claim.
 */
type ConcentrationSlice = {
  totalSen: number;
  customerCount: number;
  largestName: string | null;
  largestPct: number | null;
  largestSen: number;
  top10Pct: number | null;
  top10Sen: number;
};
type Overview = {
  success?: boolean;
  salesMonths?: string[];
  salesThisMonthSen?: number;
  deliveredThisMonthSen?: number;
  invoicesThisMonthSen?: number;
  deliveredOfMonthOrdersSen?: number;
  production?: {
    dailyCapacityMin: number;
    backlogMin: number;
    backlogDays: number;
    activeJobs: JobsBreakdown;
    completedYesterday: JobsBreakdown;
    completedLast7: { date: string; bedframeUnits: number; sofaSets: number }[];
    /** Whole-window totals, deduped — NOT the per-day series added up. */
    completedRange?: { bedframeUnits: number; sofaSets: number };
    capacityDays: { date: string; minutes: number; workers: number; picWorkers?: number; outsourceMinutes?: number; inHouseMinutes?: number }[];
    capacityWorkersSource?: "punch-in" | "job-card-pic";
    // backlogDays: null = "stalled" (zero completions in the rolling window —
    // no honest way to express the queue in days).
    backlogByDept: {
      dept: string;
      sofaMin: number;
      bedframeMin: number;
      totalMin: number;
      dailyCapMin: number;
      sofaCapMin?: number;
      bedframeCapMin?: number;
      sofaDays?: number | null;
      bedframeDays?: number | null;
      backlogDays: number | null;
      /** Open minutes per customer-delivery bucket (lib/delivery-bucket). */
      byMonth?: MonthMin[];
    }[];
    backlogGrandMin: number;
    /** Active Jobs per customer and delivery bucket; live feed only. */
    activeJobsByMonth?: JobsMonth[];
  };
  purchasing?: {
    openPOCount: number;
    spendThisMonthSen: number;
    outstandingPOValueSen: number;
    itemsPendingReceipt: number;
    grnsPendingQC: number;
    topSuppliers: { name: string; spendSen: number }[];
    /** Which month the money figures belong to; "all" for all-time. */
    period: string;
    /** The month before it, or "" on all-time. */
    prevPeriod: string;
    piSpendThisMonthSen: number;
    piSpendPrevMonthSen: number;
    topSuppliersByPi: { name: string; spendSen: number; invoices: number }[];
  };
  fabricCostPerMeterSen?: {
    total: number;
    exclBedframeSofa: number;
    bedframe: number;
    sofa: number;
  };
  aovByCustomer?: {
    customerName: string;
    bedframeAvgSen: number;
    bedframeUnits: number;
    sofaAvgSen: number;
    sofaSets: number;
    totalSen: number;
  }[];
  aovCompany?: {
    bedframeAvgSen: number;
    bedframeUnits: number;
    sofaAvgSen: number;
    sofaSets: number;
    totalSen: number;
  };
  /** Server-computed over ALL customers — see dashboard-overview.ts. */
  customerConcentration?: {
    all: ConcentrationSlice;
    bedframe: ConcentrationSlice;
    sofa: ConcentrationSlice;
    shownCount: number;
  };
  aovMonthlyByCustomer?: Record<
    string,
    {
      month: string;
      bedframeAvgSen: number;
      bedframeUnits: number;
      sofaAvgSen: number;
      sofaSets: number;
    }[]
  >;
  topSellers?: {
    BEDFRAME: { productCode: string; qtySold: number; valueSen: number }[];
    SOFA: { model: string; setsSold: number; valueSen: number }[];
  };
  topSellersByCustomer?: {
    BEDFRAME: Record<
      string,
      { customer: string; qty: number; valueSen: number }[]
    >;
    SOFA: Record<
      string,
      { customer: string; sets: number; valueSen: number }[]
    >;
  };
  monthlySalesByCustomer?: Record<
    string,
    { customer: string; bedframeUnits: number; sofaSets: number }[]
  >;
  monthlySales?: { month: string; bedframeUnits: number; sofaSets: number }[];
  fabric?: {
    BEDFRAME: {
      list: {
        fabCode: string;
        meters: number;
        past30Meters: number;
        next30Meters: number;
        costSen: number;
        fifoPerMeterSen: number;
      }[];
      monthly: { month: string; meters: number; pricedMeters?: number; costSen?: number }[];
    };
    SOFA: {
      list: {
        fabCode: string;
        meters: number;
        past30Meters: number;
        next30Meters: number;
        costSen: number;
        fifoPerMeterSen: number;
      }[];
      monthly: { month: string; meters: number; pricedMeters?: number; costSen?: number }[];
    };
  };
  monthlyRevenue?: {
    month: string;
    salesOrderSen: number;
    invoiceSen: number;
    productionSen: number;
  }[];
  weeklyRevenue?: {
    week: string; // ISO week-start date "YYYY-MM-DD" (Monday)
    salesOrderSen: number;
    invoiceSen: number;
    productionSen: number;
  }[];
  employee?: { activeHeadcount: number };
  // Command Center month-awareness. Describes whether the point-in-time
  // STATE widgets (Backlog, Active Jobs, Workforce) reflect a true
  // historical snapshot, the current live value, or a live value shown for
  // a past month with NO stored history (→ show a muted "live" tag).
  stateSnapshot?: {
    source: "live" | "snapshot" | "reconstructed";
    isHistorical: boolean; // true → past-month value (snapshot-less): live or reconstructed
    asOf: string | null; // snap_date (snapshot) or month-end (reconstructed)
  };
};
// Σ valueSen of every PO that is made-but-not-yet-on-a-DO, computed server-side
// by GET /api/delivery-orders/pending-value off the SAME buildReadyPlanning rows
// the Delivery page's Pending-Delivery tab lists. Integer sen.
type PendingValueResp = {
  success?: boolean;
  pendingDeliveryValueSen?: number;
  readyCount?: number;
};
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
    daysWithEntries: number;
  }[];
};
// Daily Report (process / SOP exceptions) summary — independent fetch, shown
// as its own card. Mirrors src/api/lib/compliance-report.ts counts.
type ComplianceResp = {
  success?: boolean;
  data?: {
    // BUG-2026-08-13-141: each per-check count is `number | null`, and `null`
    // means the check THREW. `0` now only ever means "looked, found nothing".
    counts: {
      total: number;
      /** Coverage of the sweep. `checksRun < checksTotal` ⇒ partial report. */
      checksRun?: number;
      checksTotal?: number;
      doPendingDispatch: number | null;
      doNotDelivered: number | null;
      doNotInvoiced: number | null;
      soNoDo: number | null;
      soNoInvoice: number | null;
      // The two biggest categories on prod (114 + 39 of 380) and absent from
      // this projection until 2026-08-05, which is why they never reached a chip.
      pricingIssues: number | null;
      cogsIssues: number | null;
      overdueOrders: number | null;
      poNotReceived: number | null;
      lowEfficiencyWorkers: number | null;
      processSkips: number | null;
      missingWipTimes: number | null;
      incompleteBoms: number | null;
      rdStalled: number | null;
    };
    unavailable?: { check: string; message: string }[];
  };
};


const PROD_DEPTS = new Set([
  "FAB_CUT",
  "FAB_SEW",
  "WOOD_CUT",
  "FOAM",
  "FRAMING",
  "WEBBING",
  "UPHOLSTERY",
  "PACKING",
]);
const DEPT_LABEL: Record<string, string> = {
  FAB_CUT: "Fabric Cutting",
  FAB_SEW: "Fabric Sewing",
  WOOD_CUT: "Wood Cutting",
  FOAM: "Foam Bonding",
  FRAMING: "Framing",
  WEBBING: "Webbing",
  UPHOLSTERY: "Upholstery",
  PACKING: "Packing",
};
function last7WorkingDays(): { from: string; to: string } {
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const days: string[] = [];
  const cur = new Date();
  cur.setHours(0, 0, 0, 0);
  cur.setDate(cur.getDate() - 1);
  while (days.length < 7) {
    if (cur.getDay() !== 0) days.push(iso(cur));
    cur.setDate(cur.getDate() - 1);
  }
  days.sort((a, b) => a.localeCompare(b));
  return { from: days[0], to: days[days.length - 1] };
}
// Date range for a selected "YYYY-MM": [1st .. month end]. The current
// month is capped at today; a past month runs to its last calendar day.
function monthWindow(key: string): { from: string; to: string } {
  // A month, quarter (YYYY-Qn) or year (YYYY): first day .. last day, capped
  // at today (owner 2026-10-17: quarter and year periods).
  const dp = parseDashPeriod(key);
  const iso = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const today = iso(new Date());
  const from = dp.startISO || today;
  const last = dp.lastDayISO || today;
  return { from, to: last > today ? today : last };
}

// ---------- helpers (same tokens as /dashboard) ----------
const rm = (sen: number | undefined) => formatCurrency(sen ?? 0);
const hrs = (min: number | undefined) =>
  `${Math.round((min ?? 0) / 60).toLocaleString()}h`;
const hm = (min: number | undefined) => {
  const m = Math.max(0, Math.round(min ?? 0));
  return `${Math.floor(m / 60).toLocaleString()}h ${m % 60}m`;
};

// Roll the last-12 monthly fabric series up into the last 8 quarters.
function toQuarterly(
  monthly: { month: string; meters: number; pricedMeters?: number; costSen?: number }[],
): { label: string; meters: number; pricedMeters: number; costSen: number }[] {
  const q = new Map<string, { meters: number; pricedMeters: number; costSen: number }>();
  for (const m of monthly) {
    const [y, mm] = m.month.split("-");
    const qn = Math.ceil((Number(mm) || 1) / 3);
    const key = `${y}-Q${qn}`;
    const e = q.get(key) ?? { meters: 0, pricedMeters: 0, costSen: 0 };
    e.meters += m.meters;
    e.pricedMeters += m.pricedMeters ?? 0;
    e.costSen += m.costSen ?? 0;
    q.set(key, e);
  }
  return [...q.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-8)
    .map(([label, v]) => ({ label, ...v }))
    .reverse();
}

// Chart colours — the house chart standard (owner 2026-11-19: every dashboard
// takes the Board Report look, src/lib/chart-standard.ts). Series in the house
// order; green / red for good / bad only. Page chrome (buttons, icons) keeps
// the app's own theme.
const PIE_COLORS = [...CAT, NEUTRAL];
const C_SO = CAT[0];
const C_PROD = CAT[1];
const C_INV = NEUTRAL;
const C_GREEN = STATUS.good;
const C_RED = STATUS.bad;

function Spark({ data, stroke }: { data: number[]; stroke: string }) {
  if (data.length < 2) return null;
  const w = 84;
  const h = 26;
  const max = Math.max(1, ...data);
  const min = Math.min(0, ...data);
  const span = max - min || 1;
  const pts = data.map((v, i) => {
    const x = (i / (data.length - 1)) * w;
    const y = h - ((v - min) / span) * h;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg width={w} height={h} aria-hidden>
      <polyline
        points={pts.join(" ")}
        fill="none"
        stroke={stroke}
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.85"
      />
    </svg>
  );
}

function DeltaChip({ pct }: { pct: number | null }) {
  if (pct === null || !isFinite(pct)) return null;
  const up = pct >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold"
      style={{
        color: up ? "#15803D" : "#DC2626",
        background: up ? "rgba(21,128,61,0.08)" : "rgba(220,38,38,0.08)",
      }}
    >
      <Icon className="h-3 w-3" />
      {Math.abs(pct).toFixed(0)}%
    </span>
  );
}

function KTile({
  label,
  value,
  sub,
  icon: Icon,
  accent = C_SO,
  spark,
  delta = null,
  onClick,
  loading = false,
  tag,
}: {
  label: string;
  value: string;
  sub: string;
  icon: React.ElementType;
  accent?: string;
  spark?: number[];
  delta?: number | null;
  onClick?: () => void;
  // Optional small badge after the label (e.g. "live" for point-in-time
  // state KPIs that do not move with the period selector).
  tag?: string;
  // When true the value slot shows a pulsing skeleton — used for tiles
  // backed by a slower live fetch while the snapshot-fast tiles are
  // already painted (progressive render).
  loading?: boolean;
}) {
  return (
    <Card
      onClick={onClick}
      className={`relative bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)] overflow-hidden ${
        onClick
          ? "cursor-pointer transition-shadow hover:shadow-[0_4px_14px_rgba(0,0,0,0.10)]"
          : ""
      }`}
    >
      <CardContent className="p-5 max-sm:p-3">
        <div className="flex items-start justify-between">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5A5550]">
            {label}
            {tag && (
              <span className="ml-1.5 rounded bg-[#EEF2F0] px-1.5 py-0.5 text-[9px] font-medium normal-case tracking-normal text-[#15803D] align-middle">
                {tag}
              </span>
            )}
            {onClick && (
              <span className="ml-1 text-[#C2BBAE] font-normal">›</span>
            )}
          </p>
          <div className="rounded-lg bg-[#F5F2ED] p-2">
            <Icon className="h-4 w-4 text-[#6B5C32]" />
          </div>
        </div>
        <div className="mt-3 flex items-end gap-2">
          {loading ? (
            <Skeleton height={26} width={96} />
          ) : (
            // Phone / tablet (owner 2026-10-23, -24): the 26px figure ran off the card
            // on narrow widths ("RM 469,588…"), so it scales with the window.
            <p className="text-[clamp(17px,calc(1.6vw+6px),26px)] font-[800] tracking-[-0.5px] text-[#1F1D1B] tabular-nums leading-none whitespace-nowrap">
              {value}
            </p>
          )}
          <DeltaChip pct={delta} />
        </div>
        <div className="mt-2 flex items-end justify-between">
          <p className="text-xs text-[#9CA3AF]">{sub}</p>
          {spark && spark.length > 1 && (
            <Spark data={spark} stroke={accent} />
          )}
        </div>
      </CardContent>
      <span
        className="absolute inset-x-0 bottom-0 h-[3px]"
        style={{ background: accent, opacity: 0.65 }}
      />
    </Card>
  );
}

// Skeleton placeholder for a card section whose own live fetch is still in
// flight — keeps the card at roughly its final height so the page doesn't
// jump when the real rows arrive (progressive render).
function SectionRowsSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="space-y-2 py-1">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton height={12} width={88} />
          <Skeleton height={12} className="flex-1" />
          <Skeleton height={12} width={56} />
        </div>
      ))}
    </div>
  );
}

// Centred modal for the drill-throughs (same UX as /dashboard).
function Modal({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 sm:p-8 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-xl shadow-xl w-full max-w-3xl my-8"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between border-b border-[#E2DDD8] px-6 py-4">
          <div>
            <h3 className="text-base font-bold text-[#1F1D1B]">{title}</h3>
            {subtitle && (
              <p className="text-xs text-[#9CA3AF] mt-0.5">{subtitle}</p>
            )}
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 hover:bg-[#F5F2ED] text-[#5A5550]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="px-6 py-4">{children}</div>
      </div>
    </div>
  );
}

// Simple two/three-column table used inside several drill-throughs.
function MiniTable({
  cols,
  rows,
}: {
  cols: string[];
  rows: (string | number)[][];
}) {
  if (rows.length === 0)
    return <p className="text-xs text-[#9CA3AF]">Nothing here.</p>;
  return (
    <div className="overflow-x-auto">
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-[#9CA3AF] border-b border-[#E2DDD8]">
          {cols.map((c, i) => (
            <th
              key={c}
              className={`py-1.5 font-medium ${i === 0 ? "" : "text-right"}`}
            >
              {c}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, ri) => (
          <tr key={ri} className="border-b border-[#F0ECE6]">
            {r.map((cell, ci) => (
              <td
                key={ci}
                className={`py-1.5 tabular-nums ${
                  ci === 0
                    ? "text-[#1F1D1B]"
                    : "text-right font-semibold text-[#1F1D1B]"
                }`}
              >
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}

function SectionTitle({
  title,
  sub,
  right,
}: {
  title: string;
  sub?: string;
  right?: React.ReactNode;
}) {
  return (
    <div className="flex items-end justify-between mb-3 flex-wrap gap-y-2">
      <div>
        <h3 className="text-sm font-bold text-[#1F1D1B] tracking-[-0.2px]">
          {title}
        </h3>
        {sub && <p className="text-xs text-[#9CA3AF] mt-0.5">{sub}</p>}
      </div>
      {right}
    </div>
  );
}

// RevTooltip + renderPieLabel moved to ./charts.tsx (lazy-loaded with recharts).

// Light radial gauge — track in brand cream, arc in accent.
function Gauge({
  value,
  big,
  cap,
  accent,
}: {
  value: number;
  big: string;
  cap: string;
  accent: string;
}) {
  const pct = Math.max(0, Math.min(1, value));
  const r = 60;
  const c = 2 * Math.PI * r;
  const arc = c * 0.75;
  return (
    <div className="relative flex items-center justify-center">
      <svg width="184" height="184" viewBox="0 0 184 184">
        <circle
          cx="92"
          cy="92"
          r={r}
          fill="none"
          stroke="#F0ECE6"
          strokeWidth="12"
          strokeDasharray={`${arc} ${c}`}
          strokeLinecap="round"
          transform="rotate(135 92 92)"
        />
        <circle
          cx="92"
          cy="92"
          r={r}
          fill="none"
          stroke={accent}
          strokeWidth="12"
          strokeDasharray={`${arc * pct} ${c}`}
          strokeLinecap="round"
          transform="rotate(135 92 92)"
        />
      </svg>
      <div className="absolute flex flex-col items-center">
        <span className="text-[28px] leading-none font-[800] text-[#1F1D1B] tabular-nums">
          {big}
        </span>
        <span className="mt-1 text-[10px] uppercase tracking-wider text-[#9CA3AF]">
          {cap}
        </span>
      </div>
    </div>
  );
}

// ---------- page ----------
/** The Command Center's sections, in page order. The merged dashboard embeds them by name. */
export type CommandCenterSection =
  | "kpis" | "dailyReport" | "revenue" | "plantLoad" | "deptRevenue" | "pipeline" | "efficiency"
  | "customers" | "topSellers" | "fabric" | "deptBacklog" | "purchasing" | "ocr";

const KPI_NAMES = ["Sales", "Invoices", "Made, Not Yet Delivered", "Outstanding"];
const SECTION_TITLES: Record<Exclude<CommandCenterSection, "kpis">, string> = {
  dailyReport: "Daily Report", revenue: "Revenue", plantLoad: "Plant Load", deptRevenue: "Department Revenue",
  pipeline: "Order Pipeline", efficiency: "Worker Efficiency", customers: "Sales by Customer & Month",
  topSellers: "Top Sellers", fabric: "Fabric Usage — Bedframe vs Sofa", deptBacklog: "Department Backlog", purchasing: "Purchasing", ocr: "OCR Accuracy",
};

/**
 * Merged dashboard (owner 2026-10-16/17): the owner's favourite cards are these
 * Command Center cards, so the tabbed dashboard embeds them as they are
 * instead of redrawing them. `embed` hides the page header and footer, takes
 * the period from the host page ("all" or "YYYY-MM") and renders only the
 * named sections. Without `embed` the page is unchanged.
 */
export default function DashboardBPage({ embed }: { embed?: { period: string; sections: readonly CommandCenterSection[]; day?: string; onPickDay?: (day: string | undefined) => void } } = {}) {
  // Open the Command Center on the CURRENT month by default (owner request) —
  // not all-time. It moves on with the calendar until another month is picked.
  const thisMonth = useTodayMY().slice(0, 7);
  const [periodState, setPeriod] = useMonthChoice();
  const period = embed?.period ?? periodState;
  const show = (s: CommandCenterSection): boolean => !embed || embed.sections.includes(s);
  const [hiddenSeries, setHiddenSeries] = useState<Set<string>>(new Set());
  const toggleSeries = (k: string) =>
    setHiddenSeries((prev) => {
      const n = new Set(prev);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  // Which fabric cards show every fabric, not the first 10 (owner 2026-12-31).
  const [fabAll, setFabAll] = useState<{ BEDFRAME?: boolean; SOFA?: boolean }>({});
  const [fabMode, setFabMode] = useState<"prev" | "next">("prev");
  const [fabGran, setFabGran] = useState<"month" | "quarter">("month");
  // Sofa / Bedframe + delivery-month toggles live in a page-wide store:
  // Operations mounts Department Backlog and Plant Load as separate instances
  // of this page, and both must follow the same legend (backlog-toggle-store).
  const { hiddenCat: hiddenDept, hiddenMonth } = useBacklogToggles();
  const toggleDept = toggleBacklogCategory;
  const toggleMonth = toggleBacklogMonth;
  const [drill, setDrill] = useState<{
    title: string;
    subtitle?: string;
    node: React.ReactNode;
    /** Drills that redraw with the Sofa / Bedframe / month toggles. */
    live?: "backlog" | "jobs";
  } | null>(null);
  // Embedded (merged dashboard): fetch only what the shown sections draw. A
  // tab used to embed this page several times and every copy fetched — and
  // crunched — the whole Command Center (owner 2026-10-17: "哪里卡顿").
  const needs = (...secs: CommandCenterSection[]) => secs.some(show);
  // The Daily Report is the `dashboard` permission's, as the server says.
  const canDaily = usePermissions().hasPermission("dashboard", "read");
  const showDaily = show("dailyReport") && canDaily;
  const { data: soRaw, loading: soL } =
    useCachedJson<SoStats>(needs("kpis", "pipeline") ? "/api/sales-orders/stats" : null);
  const { data: ovRaw, loading: ovL, error: ovError, refresh: ovRefresh } = useCachedJson<Overview>(
    `/api/dashboard/overview?period=${period}`,
    300,
    { retryStale: true },
  );
  // A kept-alive tab shown again with a dead overview retries, as a remount
  // did (shared in-flight dedupe keeps the several embeds to one request).
  useRevalidateOnShow(!ovRaw || !!ovError, ovRefresh);
  // Bedframe / Sofa split of the Revenue chart + Department Revenue (owner
  // 2026-10-15). Separate, fresh endpoint: the overview payload above is
  // snapshotted / frozen per month and has no split.
  const { data: splitRaw, loading: splitL } = useCachedJson<RevenueSplitResp>(
    needs("revenue", "deptRevenue") ? `/api/dashboard/overview/revenue-split?period=${period}` : null,
  );
  const [revCat, setRevCat] = useState<RevCat>("all");
  // Pending Delivery money — ONE small server-computed number.
  //
  // This tile used to assemble the figure in the browser from four whole-org
  // fetches: /api/production-orders?fields=minimal&include=jobCards (~2,500 POs
  // with every job card — megabytes), /po-values, /linked-po-ids and
  // /api/sales-orders?fields=price-index. Measured on prod 2026-08-13 the PO
  // fetch alone could exceed the 30s global abort in src/lib/api-client.ts; on
  // abort the loading flag never cleared and the tile spun FOREVER while every
  // other KPI painted. The server now runs the identical readiness predicate
  // (poReadyForDelivery, via buildReadyPlanning — the same rows the Delivery
  // page's Pending-Delivery tab lists) and returns just the sen total, so the
  // browser downloads a few dozen bytes instead of megabytes.
  const { data: pendingRaw, loading: pendingL } =
    useCachedJson<PendingValueResp>(needs("kpis", "pipeline") ? "/api/delivery-orders/pending-value" : null);
  // Whole-dataset per-status value sums (valueByStatus) — the SAME aggregate
  // the Delivery list page reads. The dispatch-chain KPIs (pending-dispatch /
  // in-transit) sum from this so they reflect ALL DOs, not the 200-row page.
  const { data: doStatsRaw, loading: doStatsL } = useCachedJson<{
    valueByStatus?: Record<string, number>;
  }>(needs("kpis", "pipeline") ? "/api/delivery-orders/stats" : null);
  // Worker-Efficiency window follows the selected month: a specific month →
  // [1st .. month end] (capped at today for the current month); All-time →
  // the rolling last 7 working days (unchanged).
  const effWin = useMemo(() => {
    if (period === "all") return last7WorkingDays();
    return monthWindow(period);
  }, [period]);
  const { data: jcSumRaw, loading: jcSumL } = useCachedJson<JcSummaryResp>(
    needs("efficiency") ? `/api/job-cards/summary?from=${effWin.from}&to=${effWin.to}` : null,
  );
  const { data: wheSumRaw, loading: wheSumL } = useCachedJson<WheSummaryResp>(
    needs("efficiency") ? `/api/working-hour-entries/summary?from=${effWin.from}&to=${effWin.to}` : null,
  );
  // Daily Report summary — independent fetch (own loading state), so it paints
  // the instant its data lands without blocking the rest of the dashboard.
  const {
    data: compRaw,
    loading: compL,
    failure: compFailure,
    refresh: compRefresh,
  } = useCachedJson<ComplianceResp>(showDaily ? "/api/reports/compliance.json" : null);
  const compCounts = compRaw?.data?.counts;
  // A dead read must not become a green "All clear". `compCounts?.total ?? 0`
  // printed a large green 0 under "All clear — nothing flagged today" whenever
  // the fetch timed out, 500'd or was aborted — the same state a genuinely
  // clean day produces, and the exact C15 shape /daily-report itself already
  // guards against ("Could not load the report"). Same data, two screens, and
  // only one of them was honest. Only a 2xx body licenses the words.
  const compFailed =
    !compCounts && compFailure != null && isUnknownOutcome(compFailure);
  // …and the SECOND way this tile could print a false all-clear: the fetch
  // succeeds, but some of the checks inside it did not run. Until
  // BUG-2026-08-13-141 every check swallowed its own error and reported `[]`,
  // so `total` could be a green 0 off a sweep that had partly not happened.
  // The server now publishes which checks failed; a partial sweep may not
  // borrow the words "All clear".
  const compUnavailable = compRaw?.data?.unavailable?.length ?? 0;
  const compChecksTotal = compCounts?.checksTotal ?? 15;
  const compPartial = !compFailed && compUnavailable > 0;
  // Progressive render — the page used to block on ALL nine fetches before
  // painting anything. Now it gates only on the overview fetch, which is
  // snapshot-accelerated (fast). Every other section renders the instant ITS
  // OWN data arrives; sections still waiting show a skeleton placeholder.
  //
  //   • ovL        → overview (KPI rail, Revenue, Plant Load, Sales by
  //                  Customer, Top Sellers, Fabric, Dept Backlog,
  //                  Purchasing). Snapshot-backed — resolves quickly.
  //   • soL        → Order Pipeline + the "Outstanding" KPI tile.
  //   • pendingL   → the "Pending Delivery" KPI tile (ONE small live fetch).
  //   • effL       → Worker Efficiency (2 live fetches).
  const overviewLoading = ovL && !ovRaw;
  const effL = jcSumL || wheSumL;

  // Pending Delivery — server-computed (see the fetch above). Integer sen.
  const pendingDeliveryValueSen = pendingRaw?.pendingDeliveryValueSen ?? 0;

  // Dispatch-chain fold (owner 2026-06-11: "Pending Dispatch 放入 Pending
  // Delivery,Dispatch 放进 Delivered"): value of DOs created but not yet
  // dispatched joins the PENDING DELIVERY card; value on the truck
  // (LOADED / IN_TRANSIT) joins the DELIVERED card. Read from the whole-
  // dataset /stats valueByStatus aggregate (same per-DO value resolver the
  // Delivery page tab strip uses), so both screens tie AND the values are
  // complete — the old 200-row page sum undercounted once DOs exceed 200.
  const dispatchChain = useMemo(() => {
    const v = doStatsRaw?.valueByStatus ?? {};
    const pendingDispatchSen = v.DRAFT ?? 0;
    const inTransitSen = (v.LOADED ?? 0) + (v.IN_TRANSIT ?? 0);
    return { pendingDispatchSen, inTransitSen };
  }, [doStatsRaw]);

  // Worker efficiency — identical computation to /dashboard.
  const efficiency = useMemo(() => {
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
    rows.sort((a, b) => b.pct - a.pct);
    return { top: rows.slice(0, 5), bottom: rows.slice(-5).reverse() };
  }, [jcSumRaw, wheSumRaw]);

  const so = soRaw ?? {};
  const ov = ovRaw ?? {};
  const prod = ov.production;
  const pur = ov.purchasing;
  const fc = ov.fabricCostPerMeterSen;
  const months = ov.salesMonths ?? [];

  const rev = useMemo(() => ov.monthlyRevenue ?? [], [ov.monthlyRevenue]);
  // The Revenue trend chart is weekly (last 12 weeks) for All-time, and DAILY
  // (one point per day of the month) when a month is selected — the backend
  // switches the bucket granularity and sends the matching `week` keys, so the
  // frontend just plots whatever points it gets. KPI sparklines / deltas below
  // stay month-over-month off `rev`. — Wei Siang 2026-05-29 / 2026-06-09.
  const weekRev = useMemo(() => ov.weeklyRevenue ?? [], [ov.weeklyRevenue]);
  const revChart = useMemo(
    () =>
      // All keeps the overview's own lines (frozen months stay as frozen);
      // Bedframe / Sofa come from the split endpoint on the same buckets.
      // Idle Sundays (every line 0) are left off the per-day axis; a Sunday
      // with any figure stays (owner 2026-10-15).
      revCat === "all"
        ? dropIdleSundays(weekRev, (r) => r.week, (r) => [r.salesOrderSen, r.invoiceSen, r.productionSen]).map((r) => ({
            // All-time → "MM-DD" of the week-start; month → "MM-DD" of the day.
            m: r.week.slice(5),
            // Exact ringgit (owner 2026-11-20: one rounding everywhere) — the
            // tooltip prints these to the sen; bar heights don't care.
            "Sales Orders": r.salesOrderSen / 100,
            Invoices: r.invoiceSen / 100,
            Production: r.productionSen / 100,
          }))
        : dropIdleSundays(
            splitRaw?.revenue ?? [],
            (r) => r.bucket,
            (r) => [pickCat(r.salesOrder, revCat), pickCat(r.invoice, revCat), pickCat(r.production, revCat)],
          ).map((r) => ({
            m: r.bucket.slice(5),
            "Sales Orders": pickCat(r.salesOrder, revCat) / 100,
            Invoices: pickCat(r.invoice, revCat) / 100,
            Production: pickCat(r.production, revCat) / 100,
          })),
    [weekRev, revCat, splitRaw],
  );
  // Sparkline for the Sales card — the monthly confirmed-SO trend.
  const soSpark = useMemo(() => rev.map((r) => r.salesOrderSen), [rev]);
  // Sparkline for the Invoices card — the monthly invoiced trend (same
  // invoice-date source as the card's headline value).
  const invSpark = useMemo(() => rev.map((r) => r.invoiceSen), [rev]);

  const delivered = so.deliveredItemsSen ?? 0;
  const outstanding = so.outstandingItemsSen ?? 0;
  const confirmed = so.csRevenueSen ?? delivered + outstanding;
  // Order Pipeline values. The /api/sales-orders/stats endpoint is NOT
  // period-aware (it only aggregates the whole table), so for a selected month
  // we use the month-scoped figures the dashboard-overview payload computes.
  //   • period === 'all' → original all-time so.* values (UNCHANGED).
  //   • a month          → SAME-COHORT funnel of the orders confirmed that
  //     month: confirmed = salesThisMonthSen, delivered = how much of THAT
  //     cohort has shipped (deliveredOfMonthOrdersSen), outstanding = the rest.
  // Note: the all-time "Outstanding" KPI tile above stays on so.* (the live
  // "orders still open" count) — a different lens from this funnel.
  const isMonthScoped = period !== "all";
  const pipeConfirmed = isMonthScoped ? (ov.salesThisMonthSen ?? 0) : confirmed;
  // Month pipeline is a SAME-COHORT funnel: of the orders CONFIRMED this month
  // (salesThisMonthSen), how much has shipped (deliveredOfMonthOrdersSen — the
  // SO's confirm-month, not the ship date). So delivered ≤ confirmed and
  // Outstanding = the rest is meaningful (≠ the dispatch-month "delivered this
  // month" KPI tile, which folds in prior-month backlog and can exceed 100%).
  const pipeDelivered = isMonthScoped
    ? (ov.deliveredOfMonthOrdersSen ?? 0)
    : delivered;
  const pipeOutstanding = isMonthScoped
    ? Math.max(0, pipeConfirmed - pipeDelivered)
    : outstanding;
  const pipeMax = Math.max(1, pipeConfirmed, pipeDelivered, pipeOutstanding);
  // Average per working day (owner 2026-10-18: "加个 average … 平均一天多少,
  // 要怎么去拉供需平衡"): orders in, production out, invoiced, over the
  // revenue chart's own buckets. A month's buckets are days (idle days left
  // out); quarter / year / all are weeks, counted as 6 working days each.
  const perDay = useMemo(() => {
    const daily = /^\d{4}-\d{2}$/.test(period);
    const live = weekRev.filter((r) => r.salesOrderSen || r.invoiceSen || r.productionSen);
    const days = daily ? live.length : live.length * 6;
    if (days === 0) return null;
    const sum = (f: (r: (typeof weekRev)[number]) => number) => live.reduce((a, r) => a + f(r), 0);
    return { days, orders: sum((r) => r.salesOrderSen) / days, production: sum((r) => r.productionSen) / days, invoiced: sum((r) => r.invoiceSen) / days };
  }, [period, weekRev]);
  // Sofa / Bedframe and delivery-month toggles (Department Backlog legend)
  // drive Plant Load, Total Backlog and Active Jobs too (owner 2026-11-22).
  const sofaOn = !hiddenDept.has("Sofa");
  const bedOn = !hiddenDept.has("Bedframe");
  const monthKeys = useMemo(
    () => backlogMonthKeys(prod?.backlogByDept ?? [], prod?.activeJobsByMonth),
    [prod],
  );
  const monthIdx = useMemo(
    () => new Map(monthKeys.filter((k) => k !== OVERDUE && k !== NO_DATE).map((k, i) => [k, i])),
    [monthKeys],
  );
  const colorOfMonth = (k: string) => monthColor(k, monthIdx.get(k) ?? 0);
  const backlogFiltered = hiddenMonth.size > 0 || !sofaOn || !bedOn;
  const shownMin = useMemo(
    () =>
      backlogFiltered
        ? shownBacklogMin(prod?.backlogByDept ?? [], hiddenMonth, sofaOn, bedOn)
        : (prod?.backlogMin ?? 0),
    [backlogFiltered, prod, hiddenMonth, sofaOn, bedOn],
  );
  // Same capacity as the API's headline (backlogMin ÷ backlogDays), so the
  // filtered days are the visible share of the same queue.
  const backlogDays =
    backlogFiltered && (prod?.backlogMin ?? 0) > 0
      ? Math.round(((prod?.backlogDays ?? 0) * shownMin) / (prod?.backlogMin ?? 1) * 10) / 10
      : (prod?.backlogDays ?? 0);
  const jobsShown = useMemo(
    () =>
      prod?.activeJobsByMonth
        ? filterJobs(prod.activeJobsByMonth, hiddenMonth, sofaOn, bedOn)
        : prod?.activeJobs
          ? {
              bedframeUnits: bedOn ? prod.activeJobs.bedframeUnits : 0,
              sofaSets: sofaOn ? prod.activeJobs.sofaSets : 0,
              byCustomer: prod.activeJobs.byCustomer
                .map((c) => ({ ...c, bedframeUnits: bedOn ? c.bedframeUnits : 0, sofaSets: sofaOn ? c.sofaSets : 0 }))
                .filter((c) => c.bedframeUnits || c.sofaSets),
            }
          : null,
    [prod, hiddenMonth, sofaOn, bedOn],
  );
  const showingLabel = `${sofaOn && bedOn ? "Sofa + Bedframe" : sofaOn ? "Sofa" : bedOn ? "Bedframe" : "nothing"} · ${
    hiddenMonth.size === 0 ? "all delivery months" : monthKeys.filter((k) => !hiddenMonth.has(k)).map(bucketLabel).join(", ") || "no month"
  }`;
  const util = Math.min(1, backlogDays / 14);
  // Sofa / Bedframe + delivery-month toggles — one legend, used on the card
  // and inside the Total Backlog / Active Jobs drills.
  const backlogLegend = (
    <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 text-xs">
      {(
        [
          ["Sofa", C_INV],
          ["Bedframe", C_SO],
        ] as const
      ).map(([k, c]) => {
        const off = hiddenDept.has(k);
        return (
          <button
            key={k}
            type="button"
            aria-pressed={!off}
            onClick={() => toggleDept(k)}
            className="inline-flex items-center gap-1 transition-opacity"
            style={{ color: off ? "#C2BBAE" : c, opacity: off ? 0.55 : 1, textDecoration: off ? "line-through" : "none" }}
          >
            ● {k}
          </button>
        );
      })}
      {monthKeys.length > 0 && <span aria-hidden="true" className="h-3 w-px bg-[#E2DDD8]" />}
      {monthKeys.map((k) => {
        const off = hiddenMonth.has(k);
        return (
          <button
            key={k}
            type="button"
            aria-pressed={!off}
            onClick={() => toggleMonth(k)}
            className="inline-flex items-center gap-1 transition-opacity"
            style={{ color: off ? "#C2BBAE" : "#1F1D1B", opacity: off ? 0.55 : 1, textDecoration: off ? "line-through" : "none" }}
          >
            <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: colorOfMonth(k) }} />
            {bucketLabel(k)}
          </button>
        );
      })}
    </div>
  );
  const gaugeAccent = backlogDays > 12 ? C_RED : backlogDays > 7 ? C_PROD : C_GREEN;
  // Month-awareness: the state widgets (Backlog / Active Jobs / Workforce)
  // are point-in-time counts. Three cases for a selected period:
  //   • source === "snapshot"      → a true captured daily snapshot for that
  //                                   past month. Show "as of <date>", no
  //                                   warning tag (it's real history).
  //   • source === "reconstructed" → no snapshot existed, so the backend
  //                                   rebuilt Backlog + Workforce as of the
  //                                   month's last day (best-effort estimate).
  //                                   Show a muted "≈ reconstructed" tag plus
  //                                   "as of <month-end>".
  //   • source === "live" + isHistorical → couldn't reconstruct; current live
  //                                   value shown for a past month. Muted
  //                                   "live (no history)" warning.
  //   • source === "live" (current/all) → no tag.
  const stateReconstructed = ov.stateSnapshot?.source === "reconstructed";
  const stateLiveTag =
    ov.stateSnapshot?.isHistorical === true && !stateReconstructed;
  const stateAsOf =
    ov.stateSnapshot?.source === "snapshot" || stateReconstructed
      ? ov.stateSnapshot?.asOf
      : null;

  // Department Backlog rows (bar widths scale by DAYS-to-clear — see the
  // comment at the card). This map+sort over every department used to run on
  // every render of every embedded instance of this page; memoised, same maths.
  const backlogRows = useMemo(() => {
    const rows = (prod?.backlogByDept ?? []).map((raw) => {
      // Delivery months switched off leave the row as if those
      // orders did not exist (backlog-months.filterDeptByMonths).
      const d = filterDeptByMonths(raw, hiddenMonth);
      const segs = deptMonthSegments(raw, hiddenMonth, sofaOn, bedOn);
      // Owner 2026-11-12: one category shown → its own capacity;
      // both shown → total / total (dashboard-widgets-lib categoryDays).
      const cat = categoryDays(d, sofaOn, bedOn);
      if (cat) return { d, segs, ...cat };
      // dailyCapMin === 0 → "stalled" (no completions in the rolling
      // window). Never divide by a 1-minute fallback — that painted
      // thousands of fake days (owner audit 2026-07-11).
      const stalled = !(d.dailyCapMin > 0);
      const cap = stalled ? 1 : d.dailyCapMin;
      const sofaDays = sofaOn && !stalled ? d.sofaMin / cap : 0;
      const bedDays = bedOn && !stalled ? d.bedframeMin / cap : 0;
      const filtered = !(sofaOn && bedOn);
      const showDays = stalled
        ? null
        : filtered
          ? sofaDays + bedDays
          : d.backlogDays;
      return { d, segs, sofaDays, bedDays, showDays };
    }).sort((a, b) => (b.showDays ?? Infinity) - (a.showDays ?? Infinity));
    const mxDays = Math.max(1, ...rows.map((r) => r.showDays ?? 0));
    return { rows, mxDays };
  }, [prod, hiddenMonth, sofaOn, bedOn]);

  // Fabric cards — the filter/sort of the whole fabric list ran on every
  // render for both categories; memoised on the data and the two pills.
  const fabricViews = useMemo(
    () =>
      (["BEDFRAME", "SOFA"] as const).map((cat) => {
        const blk = ov.fabric?.[cat];
        const trend =
          fabGran === "quarter"
            ? toQuarterly(blk?.monthly ?? [])
            : (blk?.monthly ?? [])
                .map((m) => ({
                  label: m.month,
                  meters: m.meters,
                  pricedMeters: m.pricedMeters ?? 0,
                  costSen: m.costSen ?? 0,
                }))
                // Newest at the top (owner 2026-08-05). The series arrives
                // oldest-first because that is the order a chart needs;
                // this list is read like a statement, not a chart.
                .reverse();
        const mMax = Math.max(1, ...trend.map((t) => t.meters));
        const fabRows =
          fabMode === "next"
            ? (blk?.list ?? [])
                .filter((f) => f.next30Meters > 0)
                .sort((a, b) => b.next30Meters - a.next30Meters)
            : (blk?.list ?? [])
                .filter((f) => f.meters > 0)
                .sort((a, b) => b.meters - a.meters);
        return { cat, trend, mMax, fabRows };
      }),
    [ov.fabric, fabGran, fabMode],
  );

  const [custCat, setCustCat] = useState<"all" | "bedframe" | "sofa">("all");

  const aovAll = useMemo(() => ov.aovByCustomer ?? [], [ov.aovByCustomer]);
  const topBed = ov.topSellers?.BEDFRAME ?? [];
  // Share of the period's confirmed sales (the Sales KPI), so a seller reads
  // as "x% of what we sold".
  const salesBase = ov.salesThisMonthSen ?? 0;
  const topSofa = ov.topSellers?.SOFA ?? [];

  // Period-over-period deltas (last vs previous month in the series) for the
  // Sales + Invoices cards — month-over-month, shown only on the All-time view.
  const pctDelta = (cur: number, prev: number): number | null =>
    prev > 0 ? ((cur - prev) / prev) * 100 : null;
  const lastR = rev[rev.length - 1];
  const prevR = rev[rev.length - 2];
  const salesDelta = lastR
    ? pctDelta(lastR.salesOrderSen, prevR?.salesOrderSen ?? 0)
    : null;
  const invoiceDelta = lastR
    ? pctDelta(lastR.invoiceSen, prevR?.invoiceSen ?? 0)
    : null;

  // Customer revenue concentration — top 6 + "Others" (financial-
  // report style: who is our revenue actually coming from?).
  // custCat toggle re-derives revenue per customer for bedframe/sofa slices.
  // Each item carries _catRev (category-scoped revenue in sen) for sorting,
  // donut, and Total column — always 0 when category has no activity.
  type AovWithCatRev = NonNullable<Overview["aovByCustomer"]>[number] & {
    _catRev: number;
  };
  const aovFiltered = useMemo<AovWithCatRev[]>(() => {
    return aovAll
      .map((a) => {
        const catRev =
          custCat === "bedframe"
            ? a.bedframeAvgSen * a.bedframeUnits
            : custCat === "sofa"
              ? a.sofaAvgSen * a.sofaSets
              : a.totalSen;
        return { ...a, _catRev: catRev };
      })
      .sort((a, b) =>
        custCat === "all" ? 0 : b._catRev - a._catRev,
      );
  }, [aovAll, custCat]);

  // Σ of the rows this browser actually holds — the TOP TWELVE customers only
  // (`dashboard-overview.ts` slices `aovByCustomer` to 12). It is a leaderboard
  // subtotal, NOT the period's revenue, and it must never be a denominator: a
  // share taken over it moves with its own numerator and can never fall.
  // Kept solely as the pre-`customerConcentration` fallback below.
  const shownCustRev = useMemo(
    () => aovFiltered.reduce((s, a) => s + a._catRev, 0),
    [aovFiltered],
  );

  // BUG-2026-08-13-142 — the denominator every share on this card divides by:
  // TOTAL revenue for the period across ALL customers, computed server-side
  // because the browser cannot see past the top 12.
  const conc = useMemo(
    () => ov.customerConcentration?.[custCat] ?? null,
    [ov.customerConcentration, custCat],
  );
  const concShown = ov.customerConcentration?.shownCount ?? null;
  const concTotalSen = conc ? conc.totalSen : shownCustRev;

  const pieData = useMemo(() => {
    const src = (custCat === "all" ? aovFiltered : aovFiltered.filter((a) => a._catRev > 0))
      .map((a) => ({ name: a.customerName, value: a._catRev }));
    const top6 = src.slice(0, 6);
    // "Others" spans EVERY customer outside the top 6 — including the ones past
    // the 12 this page received — so the ring is a composition of the period's
    // whole revenue rather than of a leaderboard. Clamped at 0 because the
    // pre-fix fallback total cannot be smaller than its own top 6, but a stale
    // payload could still disagree by a rounding sen.
    const top6Sen = top6.reduce((s, a) => s + a.value, 0);
    const othersRev = Math.max(0, concTotalSen - top6Sen);
    return othersRev > 0
      ? [...top6, { name: "Others", value: othersRev }]
      : top6;
  }, [aovFiltered, custCat, concTotalSen]);

  // Pipeline conversion rate — follows the same period-scoped values as the
  // Order Pipeline widget (month figures for a month, all-time otherwise).
  const deliveredRate =
    pipeConfirmed > 0 ? (pipeDelivered / pipeConfirmed) * 100 : 0;

  // Per-customer monthly AOV (drill-through for Customer Value rows).
  const aovMonthly = ov.aovMonthlyByCustomer ?? {};
  const tsByCust = ov.topSellersByCustomer;

  // Only the overview fetch gates the first paint — it is snapshot-backed
  // and fast. While it resolves, show a layout-shaped skeleton instead of a
  // bare centred string, so the page never flashes empty.
  if (overviewLoading) {
    // Embedded: each asked-for card with its real title, not a whole page per embed.
    if (embed) {
      return (
        <div className="space-y-5">
          {embed.sections.map((s) =>
            s === "kpis" ? (
              <FrameTiles key={s} labels={KPI_NAMES} className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 max-[360px]:grid-cols-1" />
            ) : (
              <FrameCard key={s} title={SECTION_TITLES[s]} />
            ),
          )}
        </div>
      );
    }
    // The frame and the tile names are real text; only the figures are grey.
    return (
      <div className="space-y-5">
        <p className="sr-only" role="status">Loading Dashboard</p>
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#6B5C32]">Operations Intelligence</p>
          <h1 className="text-[26px] font-[800] tracking-[-0.5px] text-[#1F1D1B] mt-1">Command Center</h1>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 max-[360px]:grid-cols-1">
          {KPI_NAMES.map((label) => (
            <div key={label} className="rounded-xl border border-[#E2DDD8] bg-white p-4 space-y-3">
              <p className="text-xs font-semibold text-[#6B7280]">{label}</p>
              <Skeleton height={28} width="55%" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Flow-KPI labels follow the selected period: All-time → cumulative total,
  // current month → "This Month", a past month → that month. The state KPIs
  // (Outstanding / Pending Delivery) are point-in-time and carry a "live" tag.
  const isAllTime = period === "all";
  const isCurrentMonth = period === thisMonth;
  // This Month Sales — confirmed-SO value for the selected month (all-time =
  // cumulative). Owner 2026-06-12 kept this card alongside Invoices.
  const salesLabel = isAllTime
    ? "Total Sales"
    : isCurrentMonth
      ? "This Month Sales"
      : `Sales · ${period}`;
  const salesSub = isAllTime
    ? "all-time · confirmed SO"
    : isCurrentMonth
      ? "confirmed SO · current month"
      : `${period} · confirmed SO`;
  // This Month Invoices — invoice-sourced (Σ invoice totals by invoice date),
  // not DO/shipped-value. Owner 2026-06-12: "it captures straight from
  // Invoices — when I deliver, the invoice is issued." Replaces the old
  // delivered/shipped-value card.
  const invoicesLabel = isAllTime
    ? "Total Invoices"
    : isCurrentMonth
      ? "This Month Invoices"
      : `Invoices · ${period}`;
  const invoicesSub = isAllTime
    ? "all-time · issued (by invoice date)"
    : isCurrentMonth
      ? "issued this month"
      : `${period} · issued (by invoice date)`;

  // Labels for the month-aware ROLLING widgets (Revenue, Daily Capacity,
  // Completed, Worker Efficiency). All-time keeps each widget's original
  // rolling phrase; a selected month shows the month string.
  const revTitle = isAllTime ? "Revenue — last 12 weeks" : `Revenue — ${period}`;
  const capacityWindowLabel = isAllTime ? "12-day avg" : `${period} avg`;
  const capacityDrillTitle = isAllTime
    ? "Daily Capacity — Past 7 Working Days"
    : `Daily Capacity — ${period}`;
  const completedDrillTitle = isAllTime
    ? "Completed — last 7 days"
    : `Completed — ${period}`;
  // Completed headline: all-time shows yesterday's live pulse; a selected month
  // (current or past) shows that month's RUNNING TOTAL, summed from the per-day
  // series the backend already returns for the whole month range.
  // Take the server's whole-window total. Adding up the per-day series
  // double-counts sofa sets, which are a DISTINCT count of sales orders — an
  // order finishing across two days appears in both. Falls back to the sum
  // only if an older payload has no range total.
  const completedMonthBf =
    prod?.completedRange?.bedframeUnits ??
    (prod?.completedLast7 ?? []).reduce((s, d) => s + (d.bedframeUnits || 0), 0);
  const completedMonthSofa =
    prod?.completedRange?.sofaSets ??
    (prod?.completedLast7 ?? []).reduce((s, d) => s + (d.sofaSets || 0), 0);
  const completedHeadBf = isAllTime
    ? (prod?.completedYesterday?.bedframeUnits ?? 0)
    : completedMonthBf;
  const completedHeadSofa = isAllTime
    ? (prod?.completedYesterday?.sofaSets ?? 0)
    : completedMonthSofa;
  const completedHeadlineLabel = isAllTime
    ? "Completed yest."
    // Labelled with its DEFINITION. This counts a production order on the day
    // its LAST job card closes, not when someone sets the order to COMPLETED —
    // which is the right call (the status depends on a human remembering to
    // click, and 59 orders on prod prove how that goes) but it makes the tile
    // disagree with the order list by ~14%. Owner 2026-08-05: keep the number,
    // explain it.
    : `Completed · ${period} (all job cards done)`;
  const completedHintLabel = isAllTime ? "· view 7d" : "· view days";
  const effSub = isAllTime
    ? "production mins ÷ clocked hours · last 7 working days"
    : `production mins ÷ clocked hours · ${period}`;

  return (
    <div className="space-y-5">
      {/* Header */}
      {!embed && (
      <div className="flex items-end justify-between flex-wrap gap-y-2">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#6B5C32]">
            Operations Intelligence
          </p>
          <h1 className="text-[26px] font-[800] tracking-[-0.5px] text-[#1F1D1B] mt-1">
            Command Center
          </h1>
        </div>
        <select
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
          className="text-xs rounded-md border border-[#E2DDD8] bg-[#F5F2ED] px-2.5 py-1.5 font-medium text-[#5A5550] focus:outline-none focus:ring-1 focus:ring-[#6B5C32]"
        >
          <option value="all">All-time</option>
          {(months.includes(thisMonth) ? months : [thisMonth, ...months]).map((m) => (
            <option key={m} value={m}>
              {m === thisMonth ? `This month (${m})` : m}
            </option>
          ))}
        </select>
      </div>
      )}

      {/* KPI rail — four cards: This Month Sales · This Month Invoices ·
          Pending Delivery (consolidated) · Outstanding. Sales = confirmed-SO
          value; Invoices = invoice-sourced (owner 2026-06-12: "it captures
          straight from Invoices — when I deliver, the invoice is issued"), which
          replaced the old shipped-value Delivered card. */}
      {show("kpis") && (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4 max-[360px]:grid-cols-1">
        {/* This Month Sales — confirmed-SO value for the selected month
            (all-time = cumulative). Owner 2026-06-12 kept this alongside the
            Invoices card. */}
        <KTile
          label={salesLabel}
          value={rm(ov.salesThisMonthSen)}
          sub={salesSub}
          icon={DollarSign}
          accent={C_SO}
          spark={soSpark}
          delta={isMonthScoped ? null : salesDelta}
          onClick={() => setDrill({ title: `${salesLabel} — orders`, subtitle: "Confirmed sales orders by SO date", node: <SoListDrill period={period} kind="sales" /> })}
        />
        {/* This Month Invoices — Σ invoice totals (excl. cancelled) by invoice
            date for the selected month (all-time = cumulative). Invoice-sourced,
            not DO/shipped-value. Responds to the month selector like the rest. */}
        <KTile
          label={invoicesLabel}
          value={rm(ov.invoicesThisMonthSen)}
          sub={invoicesSub}
          icon={FileText}
          accent={C_PROD}
          spark={invSpark}
          delta={isMonthScoped ? null : invoiceDelta}
          onClick={() => setDrill({ title: `${invoicesLabel} — invoices`, subtitle: "Invoices by invoice date, cancelled excluded", node: <InvoiceListDrill period={period} /> })}
        />
        {/* Pending Delivery (consolidated) — one card for everything made but
            not yet delivered: pending delivery (made, not on a dispatched DO)
            + pending dispatch (DRAFT DOs) + dispatched / in-transit (on the
            road). A live as-of-now figure (the DO fetch is not period-scoped),
            so it folds the live dispatch-chain money for every selected period.
            Owner 2026-06-12. */}
        <KTile
          label="Made, Not Yet Delivered"
          value={rm(
            pendingDeliveryValueSen +
              dispatchChain.pendingDispatchSen +
              dispatchChain.inTransitSen,
          )}
          sub="made / on DO, not yet delivered"
          icon={Package}
          accent={C_GREEN}
          // The DO money (pending dispatch + on the road) is part of this sum —
          // a dash until it is here too, not a part-total (review pass 2 C1-11).
          loading={pendingL || (doStatsL && !doStatsRaw)}
          tag="live"
          onClick={() => setDrill({ title: "Made, Not Yet Delivered — by stage", subtitle: "Live: everything made but not yet delivered", node: <PendingDeliveryDrill pendingSen={pendingDeliveryValueSen} dispatchSen={dispatchChain.pendingDispatchSen} transitSen={dispatchChain.inTransitSen} /> })}
        />
        <KTile
          label="Outstanding"
          value={rm(outstanding)}
          sub="confirmed · not yet delivered"
          icon={Clock}
          accent={C_INV}
          loading={soL}
          tag="live"
          onClick={() => setDrill({ title: "Outstanding — how it adds up", subtitle: "Confirmed order value minus value delivered (live)", node: <OutstandingDrill /> })}
        />
      </div>
      )}

      {/* Daily Report — process / SOP exceptions summary. Independent fetch;
          links to the full /daily-report page. */}
      {showDaily && (
      <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
        <CardContent className="p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4">
              <div className="rounded-xl bg-[#F5F2ED] p-3">
                <ClipboardCheck className="h-6 w-6 text-[#6B5C32]" />
              </div>
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5A5550]">
                  Daily Report
                </p>
                {compL && !compCounts ? (
                  <Skeleton height={30} width={64} className="mt-1" />
                ) : compFailed ? (
                  <p className="mt-0.5 text-3xl font-[800] tabular-nums leading-none text-[#9CA3AF]">
                    —
                  </p>
                ) : (
                  <p
                    className={`mt-0.5 text-3xl font-[800] tabular-nums leading-none ${
                      (compCounts?.total ?? 0) === 0 && !compPartial
                        ? "text-[#15803D]"
                        : compPartial
                          ? "text-[#71717A]"
                          : "text-[#1F1D1B]"
                    }`}
                  >
                    {compCounts?.total ?? 0}
                    {compPartial ? "+" : ""}
                  </p>
                )}
                <p className="text-xs text-[#9CA3AF] mt-1">
                  {compFailed
                    ? "Couldn't load — this is not a clean day, it is an unknown one"
                    : compPartial
                      ? `${compUnavailable} of ${compChecksTotal} checks couldn't run — this count is a floor, not a total`
                      : (compCounts?.total ?? 0) === 0
                        ? "All clear — nothing flagged today"
                        : "process & SOP exceptions to action today"}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {compFailed && (
                <button
                  type="button"
                  onClick={compRefresh}
                  className="inline-flex items-center gap-1 rounded-full border border-[#FDBA74] bg-[#FFF7ED] px-2.5 py-1 text-[11px] font-semibold text-[#C2410C]"
                >
                  Retry
                </button>
              )}
              {compPartial && (
                <span className="inline-flex items-center gap-1 rounded-full border border-[#D4D4D8] bg-[#F4F4F5] px-2.5 py-1 text-[11px] font-semibold text-[#52525B]">
                  Couldn&apos;t check
                  <span className="tabular-nums">{compUnavailable}</span>
                </span>
              )}
              {compCounts &&
                (
                  // Every category behind the headline, biggest first.
                  //
                  // This list used to omit five of the fourteen — including the
                  // three LARGEST (SO not invoiced 139, pricing issues 114,
                  // COGS issues 39). With `.slice(0,4)` taking the first four in
                  // declaration order rather than by size, the chips added up to
                  // 35 under a headline of 380: 9% of it, and none of the parts
                  // anyone would act on first.
                  [
                    ["Overdue", compCounts.overdueOrders],
                    ["SO not invoiced", compCounts.soNoInvoice],
                    ["Pricing issues", compCounts.pricingIssues],
                    ["COGS issues", compCounts.cogsIssues],
                    ["DO not invoiced", compCounts.doNotInvoiced],
                    ["DO pending dispatch", compCounts.doPendingDispatch],
                    ["DO not delivered", compCounts.doNotDelivered],
                    ["SO no DO", compCounts.soNoDo],
                    ["PO not received", compCounts.poNotReceived],
                    ["Low efficiency", compCounts.lowEfficiencyWorkers],
                    ["Process skips", compCounts.processSkips],
                    ["Missing WIP times", compCounts.missingWipTimes],
                    ["Incomplete BOMs", compCounts.incompleteBoms],
                    ["R&D stalled", compCounts.rdStalled],
                  ] as const
                )
                  .filter(([, n]) => (n ?? 0) > 0)
                  .slice()
                  .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
                  .slice(0, 4)
                  .map(([label, n]) => (
                    <span
                      key={label}
                      className="inline-flex items-center gap-1 rounded-full border border-[#FCA5A5] bg-[#FEE2E2] px-2.5 py-1 text-[11px] font-semibold text-[#B91C1C]"
                    >
                      {label}
                      <span className="tabular-nums">{n}</span>
                    </span>
                  ))}
              <Link
                to="/daily-report"
                className="inline-flex items-center gap-1 rounded-md bg-[#6B5C32] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#4D4224]"
              >
                View Daily Report
                <ArrowUpRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
        </CardContent>
      </Card>
      )}

      {/* The Morning Brief · CNC Queue card was removed on 2026-08-05 at the
          owner's instruction ("CNCQ remove 掉"). The brief itself still exists
          and still raises a notice at 07:00 MYT — `/api/reports/brief` is unchanged
          — it is the dashboard TILE that is gone. Its headline was a queue in
          CNC minutes with drift pills reading "BEDFRAME speed +466%", which is
          not a number anyone could act on from here. */}

      {/* Revenue + Plant load */}
      {(show("revenue") || show("plantLoad")) && (
      <div className={show("revenue") && show("plantLoad") ? "grid grid-cols-1 lg:grid-cols-3 gap-4" : "grid grid-cols-1 gap-4"}>
        {show("revenue") && (
        <Card className="lg:col-span-2 bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5">
            <SectionTitle
              title={revTitle}
              sub={`Sales Orders · Invoices · Production${revCat === "all" ? "" : ` · ${revCat === "sofa" ? "Sofa" : "Bedframe"} only`} · click a name in the legend to show or hide it`}
              right={
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <CatToggle value={revCat} onChange={setRevCat} />
                  {(
                    [
                      ["Sales Orders", C_SO],
                      ["Production", C_PROD],
                      ["Invoices", C_INV],
                    ] as const
                  ).map(([k, c]) => {
                    const off = hiddenSeries.has(k);
                    return (
                      <button
                        key={k}
                        type="button"
                        onClick={() => toggleSeries(k)}
                        className="inline-flex items-center gap-1 transition-opacity"
                        style={{
                          color: off ? "#C2BBAE" : c,
                          opacity: off ? 0.55 : 1,
                          textDecoration: off ? "line-through" : "none",
                        }}
                      >
                        ● {k}
                      </button>
                    );
                  })}
                </div>
              }
            />
            <div className="min-w-0" style={{ width: "100%", height: 260 }}>
              {revChart.length === 0 ? (
                <div className="flex items-center justify-center h-full text-xs text-[#9CA3AF]">
                  {revCat !== "all" && splitL ? "Loading…" : "No revenue data."}
                </div>
              ) : (
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center h-full text-xs text-[#9CA3AF]">
                      Loading chart…
                    </div>
                  }
                >
                  <RevenueChart
                    data={revChart}
                    hiddenSeries={hiddenSeries}
                    cSO={C_SO}
                    cProd={C_PROD}
                    cInv={C_INV}
                  />
                </Suspense>
              )}
            </div>
          </CardContent>
        </Card>
        )}

        {show("plantLoad") && (
        <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5 flex flex-col items-center">
            <div className="w-full">
              <SectionTitle title="Plant Load" sub="backlog vs daily capacity" />
            </div>
            {stateLiveTag && (
              <span
                title="Backlog, Active Jobs and Workforce are counts as they are now. Nobody saved that month's numbers day by day, so today's numbers are shown."
                className="mt-1 inline-flex items-center gap-1 rounded-full bg-[#FBF3E2] px-2 py-0.5 text-[10px] font-medium text-[#9A7B2E]"
              >
                <Info className="h-3 w-3" />
                live (no history before today)
              </span>
            )}
            {stateReconstructed && (
              <span
                title="Nobody saved that month's numbers day by day. Backlog and Workforce are worked out from the job cards and staff records as at the month's last day, so they are an estimate. (Active Jobs shows today's number.)"
                className="mt-1 inline-flex items-center gap-1 rounded-full bg-[#EEF1F4] px-2 py-0.5 text-[10px] font-medium text-[#5B6675]"
              >
                <Info className="h-3 w-3" />
                ≈ reconstructed (month-end est.)
              </span>
            )}
            {stateAsOf && (
              <span className="mt-1 inline-flex items-center gap-1 rounded-full bg-[#EEF3EE] px-2 py-0.5 text-[10px] font-medium text-[#4B7A52]">
                <Info className="h-3 w-3" />
                as of {stateAsOf}
              </span>
            )}
            <Gauge
              value={util}
              big={`${backlogDays.toLocaleString()}d`}
              cap="queue"
              accent={gaugeAccent}
            />
            <div className="mt-4 grid w-full grid-cols-2 gap-3 text-center">
              <div className="rounded-lg bg-[#F7F4EF] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                  Workforce
                </p>
                <p className="text-lg font-bold text-[#1F1D1B] tabular-nums">
                  {ov.employee?.activeHeadcount ?? 0}
                </p>
              </div>
              <div
                className="rounded-lg bg-[#F7F4EF] px-3 py-2"
                title="Work waiting as a share of two weeks (14 days): 100% means two full weeks of work are waiting. It does not show how busy machines or workers are."
              >
                <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                  Queue vs 14d
                </p>
                <p
                  className="text-lg font-bold tabular-nums"
                  style={{ color: gaugeAccent }}
                >
                  {Math.round(util * 100)}%
                </p>
              </div>
            </div>
            <div className="mt-4 w-full border-t border-[#F0ECE6] pt-3 space-y-2">
              <button
                type="button"
                disabled={!prod?.capacityDays}
                onClick={() => {
                  if (!prod?.capacityDays) return;
                  const days = prod.capacityDays;
                  // 7-day average capacity per worker — avg daily capacity
                  // ÷ avg workers/day. Days with zero credited workers are
                  // left out so they don't distort the average.
                  const wDays = days.filter((d) => (d.workers ?? 0) > 0);
                  const avgWorkers = wDays.length
                    ? wDays.reduce((s, d) => s + (d.workers ?? 0), 0) /
                      wDays.length
                    : 0;
                  // Per worker = IN-HOUSE minutes ÷ punched-in staff: outsource
                  // are not counted as workers, so their minutes come off too
                  // (owner 2026-11-18). perWorkerMin is shared with /m.
                  const perWorkerMinAvg = perWorkerMin(days, prod.dailyCapacityMin);
                  const perWorkerAvg = perWorkerMinAvg != null && avgWorkers > 0 ? hm(perWorkerMinAvg) : "—";
                  setDrill({
                    title: capacityDrillTitle,
                    subtitle: `Average ${hm(prod.dailyCapacityMin)}/day · ${perWorkerAvg}/worker across all production depts · ${prod.capacityWorkersSource === "job-card-pic" ? "Workers = people named on the cards finished that day" : "Workers = everyone who punched in that day, helpers included, outsource excluded; Per Worker leaves out the outsource minutes"}`,
                    node: (
                      <MiniTable
                        cols={[
                          "Date",
                          "Production time",
                          "Outsource",
                          "Workers",
                          "Per Worker",
                          "vs Avg",
                        ]}
                        rows={[...days]
                          .sort((a, b) => a.date.localeCompare(b.date))
                          .map((d) => {
                            const diff = d.minutes - prod.dailyCapacityMin;
                            const w = d.workers ?? 0;
                            const inHouse = d.inHouseMinutes ?? d.minutes - (d.outsourceMinutes ?? 0);
                            return [
                              d.date,
                              hm(d.minutes),
                              d.outsourceMinutes ? hm(d.outsourceMinutes) : "—",
                              w > 0 ? String(w) : "—",
                              w > 0 ? hm(Math.round(inHouse / w)) : "—",
                              `${diff >= 0 ? "+" : "−"}${hm(Math.abs(diff))}`,
                            ];
                          })}
                      />
                    ),
                  });
                }}
                className="w-full flex items-center justify-between gap-2 rounded-lg bg-[#F7F4EF] hover:bg-[#F0ECE6] px-3 py-2 text-left transition-colors"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Factory className="h-4 w-4 text-[#6B5C32]" />
                  <span className="min-w-0 text-xs leading-snug text-[#5A5550]">
                    Daily Capacity{" "}
                    <span className="text-[#C2BBAE]">· {capacityWindowLabel}</span>
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap pl-2 text-[13px] font-bold text-[#1F1D1B] tabular-nums">
                  {hrs(prod?.dailyCapacityMin)}
                </span>
              </button>
              <button
                type="button"
                disabled={!prod?.backlogByDept}
                onClick={() =>
                  prod?.backlogByDept &&
                  setDrill({ title: "Total Backlog — per Department", node: null, live: "backlog" })
                }
                className="w-full flex items-center justify-between gap-2 rounded-lg bg-[#F7F4EF] hover:bg-[#F0ECE6] px-3 py-2 text-left transition-colors"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Clock className="h-4 w-4 text-[#DC2626]" />
                  <span className="min-w-0 text-xs leading-snug text-[#5A5550]">
                    Total Backlog{" "}
                    <span className="text-[#C2BBAE]">· per dept</span>
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap pl-2 text-[13px] font-bold text-[#1F1D1B] tabular-nums">
                  {backlogDays.toLocaleString()}d ·{" "}
                  {hrs(shownMin)}
                </span>
              </button>
              <button
                type="button"
                disabled={!prod?.activeJobs}
                onClick={() => prod?.activeJobs && setDrill({ title: "Active Jobs — pending by customer", node: null, live: "jobs" })}
                className="w-full flex items-center justify-between gap-2 rounded-lg bg-[#F7F4EF] hover:bg-[#F0ECE6] px-3 py-2 text-left transition-colors"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Package className="h-4 w-4 text-[#6B5C32]" />
                  <span className="min-w-0 text-xs leading-snug text-[#5A5550]">
                    Active Jobs{" "}
                    <span className="text-[#C2BBAE]">· pending</span>
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap pl-2 text-[13px] font-bold text-[#1F1D1B] tabular-nums">
                  {(jobsShown?.bedframeUnits ?? 0).toLocaleString()} /{" "}
                  {(jobsShown?.sofaSets ?? 0).toLocaleString()}
                </span>
              </button>
              <button
                type="button"
                disabled={!prod?.completedLast7}
                onClick={() =>
                  prod?.completedLast7 &&
                  setDrill({
                    title: completedDrillTitle,
                    subtitle:
                      "Production finished per day (last upholstery completed)",
                    node: (
                      <CompletedDrill
                        days={prod.completedLast7}
                        totalBf={completedHeadBf}
                        totalSofa={completedHeadSofa}
                      />
                    ),
                  })
                }
                className="w-full flex items-center justify-between gap-2 rounded-lg bg-[#F7F4EF] hover:bg-[#F0ECE6] px-3 py-2 text-left transition-colors"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-[#15803D]" />
                  <span className="min-w-0 text-xs leading-snug text-[#5A5550]">
                    {completedHeadlineLabel}{" "}
                    <span className="text-[#C2BBAE]">{completedHintLabel}</span>
                  </span>
                </span>
                <span className="shrink-0 whitespace-nowrap pl-2 text-[13px] font-bold text-[#1F1D1B] tabular-nums">
                  {completedHeadBf.toLocaleString()} /{" "}
                  {completedHeadSofa.toLocaleString()}
                </span>
              </button>
            </div>
          </CardContent>
        </Card>
        )}
      </div>
      )}

      {/* Department Revenue (owner 2026-10-15) */}
      {show("deptRevenue") && (
      <DeptRevenueCard
        data={splitRaw}
        loading={splitL}
        periodLabel={isAllTime ? "last 12 weeks" : period}
        day={embed?.day}
        onPickDay={embed?.onPickDay}
      />
      )}

      {/* Pipeline + Worker efficiency */}
      {(show("pipeline") || show("efficiency")) && (
      <div className={show("pipeline") && show("efficiency") ? "grid grid-cols-1 lg:grid-cols-2 gap-4" : "grid grid-cols-1 gap-4"}>
        {show("pipeline") && (
        <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5">
            <SectionTitle
              title={isMonthScoped ? `Order Pipeline — ${period}` : "Order Pipeline"}
              sub={
                isMonthScoped
                  ? `${period} orders — shipped vs still to ship`
                  : "confirmed → outstanding → delivered"
              }
              right={
                <div className="text-right">
                  <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                    Delivered rate
                  </p>
                  {soL ? (
                    <Skeleton height={20} width={56} className="ml-auto" />
                  ) : (
                    <p className="text-base font-bold text-[#15803D]">
                      {deliveredRate.toFixed(1)}%
                    </p>
                  )}
                </div>
              }
            />
            {soL ? (
              <SectionRowsSkeleton rows={3} />
            ) : (
              <>
                {[
                  { k: "Confirmed", v: pipeConfirmed, c: C_SO, pct: 100 },
                  {
                    k: "Outstanding",
                    v: pipeOutstanding,
                    c: C_PROD,
                    pct:
                      pipeConfirmed > 0
                        ? (pipeOutstanding / pipeConfirmed) * 100
                        : 0,
                  },
                  {
                    k: "Delivered",
                    v: pipeDelivered,
                    c: C_GREEN,
                    pct: deliveredRate,
                  },
                ].map((s) => (
                  <div key={s.k} className="flex items-center gap-3 max-sm:gap-2 py-1.5">
                    <span className="w-24 max-sm:w-20 shrink-0 text-xs text-[#5A5550]">{s.k}</span>
                    <div className="flex-1 h-3 rounded-full bg-[#F5F2ED] overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all"
                        style={{
                          width: `${Math.max(3, (s.v / pipeMax) * 100)}%`,
                          background: s.c,
                        }}
                      />
                    </div>
                    <span className="w-12 max-sm:w-8 shrink-0 text-right text-[11px] text-[#9CA3AF] tabular-nums">
                      {s.pct.toFixed(0)}%
                    </span>
                    <span className="w-24 shrink-0 whitespace-nowrap text-right text-xs font-semibold text-[#1F1D1B] tabular-nums">
                      {rm(s.v)}
                    </span>
                  </div>
                ))}
                <p className="mt-2 text-[11px] text-[#9CA3AF]">
                  {rm(pipeOutstanding)} still to ship of {rm(pipeConfirmed)}{" "}
                  confirmed{isMonthScoped ? ` · ${period}` : ""}.
                </p>
              </>
            )}
            {/* Merged dashboard (owner 2026-10-17): the experimental
                "Fulfillment pipeline" folded in here — where every order
                stands right now, by status (count · value, all orders, live). */}
            {so.byStatus && (
              <div className="mt-4 border-t border-[#F0ECE6] pt-3">
                <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#9CA3AF]">
                  By status · live, all orders
                </p>
                {(() => {
                  const maxN = Math.max(1, ...PIPELINE_STATUSES.map(([k]) => so.byStatus?.[k] ?? 0));
                  // How many days of the current pace each stage holds:
                  // in production ÷ production per day, ready to ship ÷
                  // invoiced per day (what leaves the factory).
                  const daysOf = (k: string, sen: number) => {
                    const rate = k === "IN_PRODUCTION" ? perDay?.production : k === "READY_TO_SHIP" ? perDay?.invoiced : null;
                    return rate && rate > 0 ? sen / rate : null;
                  };
                  return PIPELINE_STATUSES.map(([k, label]) => {
                    const n = so.byStatus?.[k] ?? 0;
                    if (n === 0) return null;
                    const sen = so.revenueByStatus?.[k] ?? 0;
                    const d = daysOf(k, sen);
                    return (
                      <div key={k} className="flex items-center gap-3 max-sm:gap-2 py-1">
                        <span className="w-24 max-sm:w-20 shrink-0 text-xs text-[#5A5550]">
                          {label}
                          {/* phone: the count and days sit under the label */}
                          <span className="hidden max-sm:block text-[10.5px] text-[#9CA3AF] tabular-nums">{n.toLocaleString()} SO{d == null ? "" : ` · ≈ ${d.toFixed(1)} d`}</span>
                        </span>
                        <div className="h-2 flex-1 overflow-hidden rounded-full bg-[#F5F2ED]">
                          <div className="h-full rounded-full" style={{ width: `${Math.max(3, (n / maxN) * 100)}%`, background: k === "ON_HOLD" ? C_RED : C_PROD }} />
                        </div>
                        <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-[#9CA3AF] max-sm:hidden">{n.toLocaleString()} SO</span>
                        <span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-[#9C6F1E] max-sm:hidden" title={d == null ? undefined : k === "IN_PRODUCTION" ? "Days of production at the current pace" : "Days of invoicing at the current pace"}>
                          {d == null ? "" : `≈ ${d.toFixed(1)} d`}
                        </span>
                        <span className="w-28 max-sm:w-auto shrink-0 whitespace-nowrap text-right text-xs font-semibold tabular-nums text-[#1F1D1B]">{rm(sen)}</span>
                      </div>
                    );
                  });
                })()}
                {perDay && (
                  <div className="mt-3 rounded-lg bg-[#F7F4EF] px-3 py-2">
                    <p className="text-[10.5px] uppercase tracking-wide text-[#9CA3AF]">
                      Average per working day · {perDay.days} working day{perDay.days === 1 ? "" : "s"}
                    </p>
                    <div className="mt-1 grid grid-cols-3 gap-2 text-center">
                      {[
                        ["Orders in", perDay.orders, C_SO],
                        ["Production", perDay.production, C_PROD],
                        ["Invoiced", perDay.invoiced, C_INV],
                      ].map(([k, v, c]) => (
                        <div key={k as string} className="min-w-0">
                          <p className="truncate text-[11px] text-[#6B7280]">{k as string}</p>
                          <p className="text-sm max-sm:text-[12px] font-bold tabular-nums whitespace-nowrap" style={{ color: c as string }}>{rm(Math.round(v as number))}</p>
                        </div>
                      ))}
                    </div>
                    <p className="mt-1 text-[11px] text-[#6B7280]">
                      {perDay.production > 0
                        ? perDay.orders > perDay.production
                          ? `Orders arrive ${(((perDay.orders - perDay.production) / perDay.production) * 100).toFixed(0)}% faster than we produce — the waiting work grows by about ${rm(Math.round(perDay.orders - perDay.production))} a day.`
                          : `We produce ${(((perDay.production - perDay.orders) / perDay.production) * 100).toFixed(0)}% more than comes in — the waiting work shrinks by about ${rm(Math.round(perDay.production - perDay.orders))} a day.`
                        : "No production recorded in this period yet."}
                    </p>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
        )}

        {show("efficiency") && (
        <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5">
            <SectionTitle
              title="Worker Efficiency"
              sub={effSub}
            />
            {effL ? (
              <SectionRowsSkeleton rows={5} />
            ) : (
            <div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
              <div>
                <p className="text-[11px] font-semibold text-[#15803D] mb-1.5">
                  Top 5
                </p>
                {efficiency.top.map((r) => (
                  <div
                    key={`t-${r.name}`}
                    className="flex items-center justify-between text-sm py-0.5"
                  >
                    <span className="truncate pr-2">
                      <span className="text-[#5A5550]">{r.name}</span>
                      {r.dept && (
                        <span className="text-[10px] text-[#9CA3AF]">
                          {" "}
                          · {r.dept}
                        </span>
                      )}
                    </span>
                    <span className="font-semibold text-[#15803D] tabular-nums">
                      {Math.round(r.pct)}%
                    </span>
                  </div>
                ))}
              </div>
              <div className="border-l border-[#F0ECE6] pl-5">
                <p className="text-[11px] font-semibold text-[#DC2626] mb-1.5">
                  Lowest 5
                </p>
                {efficiency.bottom.map((r) => (
                  <div
                    key={`b-${r.name}`}
                    className="flex items-center justify-between text-sm py-0.5"
                  >
                    <span className="truncate pr-2">
                      <span className="text-[#5A5550]">{r.name}</span>
                      {r.dept && (
                        <span className="text-[10px] text-[#9CA3AF]">
                          {" "}
                          · {r.dept}
                        </span>
                      )}
                    </span>
                    <span className="font-semibold text-[#DC2626] tabular-nums">
                      {Math.round(r.pct)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
            )}
          </CardContent>
        </Card>
        )}
      </div>
      )}

      {/* Revenue by Customer — financial-report concentration exhibit */}
      {show("customers") && (
      <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
        <CardContent className="p-5">
          <SectionTitle
            title="Sales by Customer & Month"
            sub={
              custCat === "all"
                ? "avg order value — bedframe (per unit) vs sofa (per set) · click a customer for the monthly breakdown"
                : custCat === "bedframe"
                  ? "bedframe only — avg per unit · click a customer for the monthly breakdown"
                  : "sofa only — avg per set · click a customer for the monthly breakdown"
            }
            right={
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-1">
                  {(
                    [
                      ["all", "All"],
                      ["bedframe", "Bedframe"],
                      ["sofa", "Sofa"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setCustCat(v)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                        custCat === v
                          ? "bg-[#6B5C32] text-white"
                          : "bg-[#F5F2ED] text-[#5A5550] hover:bg-[#EAE5DC]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <span className="text-[11px] text-[#9CA3AF]">
                  Total{" "}
                  <span className="font-semibold text-[#1F1D1B]">
                    {rm(concTotalSen)}
                  </span>
                </span>
              </div>
            }
          />
          {pieData.length === 0 ? (
            <p className="text-xs text-[#9CA3AF] py-6 text-center">
              No customer revenue.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 items-center">
                <div
                  className="lg:col-span-2 relative min-w-0"
                  style={{ width: "100%", height: 340 }}
                >
                  <Suspense
                    fallback={
                      <div className="flex items-center justify-center h-full text-xs text-[#9CA3AF]">
                        Loading chart…
                      </div>
                    }
                  >
                    <CustomerPieChart
                      data={pieData}
                      pieColors={PIE_COLORS}
                      totalCustRev={concTotalSen}
                    />
                  </Suspense>
                  {/* The ring's headline is the single largest customer's share
                      of TOTAL revenue — the standard concentration read, and the
                      one number on this card that can actually rise into a risk.
                      It used to be "Top 3" over the top-12 subtotal, which was
                      ~100% by construction. */}
                  <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                    <span className="text-[11px] uppercase tracking-wider text-[#9CA3AF]">
                      Largest customer
                    </span>
                    <span className="text-3xl font-[800] text-[#1F1D1B]">
                      {conc == null || conc.largestPct == null
                        ? "—"
                        : `${conc.largestPct.toFixed(1)}%`}
                    </span>
                    <span className="text-[10px] text-[#9CA3AF]">
                      of total revenue
                    </span>
                  </div>
                </div>
                <div className="lg:col-span-3 overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-[11px] text-[#9CA3AF] border-b border-[#E2DDD8]">
                        <th className="py-1.5 font-medium">Customer</th>
                        {custCat !== "sofa" && (
                          <>
                            <th className="py-1.5 font-medium text-right max-sm:hidden">
                              Bedframe AOV
                            </th>
                            <th className="py-1.5 font-medium text-right max-sm:hidden">
                              Units
                            </th>
                          </>
                        )}
                        {custCat !== "bedframe" && (
                          <>
                            <th className="py-1.5 font-medium text-right max-sm:hidden">
                              Sofa AOV
                            </th>
                            <th className="py-1.5 font-medium text-right max-sm:hidden">
                              Sets
                            </th>
                          </>
                        )}
                        <th className="py-1.5 font-medium text-right">
                          Total
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {ov.aovCompany && (
                        <tr className="border-b-2 border-[#E2DDD8] bg-[#FAF8F4]">
                          <td className="py-1.5 font-bold text-[#1F1D1B]">
                            All customers
                          </td>
                          {custCat !== "sofa" && (
                            <>
                              <td className="py-1.5 text-right font-semibold text-[#1F1D1B] tabular-nums max-sm:hidden">
                                {ov.aovCompany.bedframeUnits
                                  ? rm(ov.aovCompany.bedframeAvgSen)
                                  : "—"}
                              </td>
                              <td className="py-1.5 text-right text-[#9CA3AF] tabular-nums max-sm:hidden">
                                {ov.aovCompany.bedframeUnits
                                  ? ov.aovCompany.bedframeUnits.toLocaleString()
                                  : "—"}
                              </td>
                            </>
                          )}
                          {custCat !== "bedframe" && (
                            <>
                              <td className="py-1.5 text-right font-semibold text-[#1F1D1B] tabular-nums max-sm:hidden">
                                {ov.aovCompany.sofaSets
                                  ? rm(ov.aovCompany.sofaAvgSen)
                                  : "—"}
                              </td>
                              <td className="py-1.5 text-right text-[#9CA3AF] tabular-nums max-sm:hidden">
                                {ov.aovCompany.sofaSets
                                  ? ov.aovCompany.sofaSets.toLocaleString()
                                  : "—"}
                              </td>
                            </>
                          )}
                          <td className="py-1.5 pl-2 text-right font-bold text-[#1F1D1B] tabular-nums whitespace-nowrap">
                            {/* The all-customer total for the active category —
                                the SAME figure as the header Total chip and the
                                concentration denominator below, so the card no
                                longer carries two different "totals". */}
                            {rm(concTotalSen)}
                          </td>
                        </tr>
                      )}
                      {aovFiltered.slice(0, 10).map((a, i) => {
                        const monthly = aovMonthly[a.customerName];
                        const hasMonthly = !!(
                          monthly && monthly.length > 0
                        );
                        // Monthly drill-down: aovMonthlyByCustomer has
                        // per-category fields so we can filter them. The
                        // "Total" column in the drill modal always shows the
                        // blended monthly total because the monthly payload
                        // does not include a totalSen field — only
                        // bedframeAvgSen*units and sofaAvgSen*sets.
                        const drillRows =
                          hasMonthly && monthly
                            ? monthly.map((m) => [
                                m.month,
                                m.bedframeUnits
                                  ? rm(m.bedframeAvgSen)
                                  : "—",
                                m.bedframeUnits || "—",
                                m.sofaSets ? rm(m.sofaAvgSen) : "—",
                                m.sofaSets || "—",
                              ])
                            : [
                                [
                                  "All-time",
                                  a.bedframeUnits
                                    ? rm(a.bedframeAvgSen)
                                    : "—",
                                  a.bedframeUnits || "—",
                                  a.sofaSets ? rm(a.sofaAvgSen) : "—",
                                  a.sofaSets || "—",
                                ],
                              ];
                        // Row total follows the selected category (_catRev
                        // equals totalSen when custCat === "all").
                        const rowTotal = a._catRev;
                        return (
                          <tr
                            key={a.customerName}
                            onClick={() =>
                              setDrill({
                                title: `${a.customerName} — monthly AOV`,
                                subtitle: hasMonthly
                                  ? "Average per month, by SO date. Bedframe per unit · Sofa per set."
                                  : "No monthly split — all-time average. Bedframe per unit · Sofa per set.",
                                node: (
                                  <MiniTable
                                    cols={[
                                      "Month",
                                      "Bedframe AOV",
                                      "Units",
                                      "Sofa AOV",
                                      "Sets",
                                    ]}
                                    rows={drillRows}
                                  />
                                ),
                              })
                            }
                            className="border-b border-[#F0ECE6] cursor-pointer hover:bg-[#FAF8F4]"
                          >
                            <td className="py-1.5 text-[#1F1D1B]">
                              <span
                                className="inline-block h-2 w-2 rounded-sm mr-2 align-middle"
                                style={{
                                  background:
                                    PIE_COLORS[i % PIE_COLORS.length],
                                }}
                              />
                              {a.customerName}
                              <span className="text-[10px] text-[#9CA3AF] max-sm:hidden">
                                {" "}
                                · monthly
                              </span>
                              <span className="text-[#C2BBAE]"> ›</span>
                              {/* Phone (owner 2026-10-24): the AOV columns fold
                                  into one line under the name. */}
                              <span className="hidden max-sm:block text-[11px] text-[#9CA3AF] tabular-nums">
                                {[
                                  custCat !== "sofa" && a.bedframeUnits ? `Bedframe ${rm(a.bedframeAvgSen)} × ${a.bedframeUnits}` : null,
                                  custCat !== "bedframe" && a.sofaSets ? `Sofa ${rm(a.sofaAvgSen)} × ${a.sofaSets}` : null,
                                ].filter(Boolean).join(" · ") || "—"}
                              </span>
                            </td>
                            {custCat !== "sofa" && (
                              <>
                                <td className="py-1.5 text-right text-[#1F1D1B] tabular-nums max-sm:hidden">
                                  {a.bedframeUnits
                                    ? rm(a.bedframeAvgSen)
                                    : "—"}
                                </td>
                                <td className="py-1.5 text-right text-[#9CA3AF] tabular-nums max-sm:hidden">
                                  {a.bedframeUnits
                                    ? a.bedframeUnits.toLocaleString()
                                    : "—"}
                                </td>
                              </>
                            )}
                            {custCat !== "bedframe" && (
                              <>
                                <td className="py-1.5 text-right text-[#1F1D1B] tabular-nums max-sm:hidden">
                                  {a.sofaSets ? rm(a.sofaAvgSen) : "—"}
                                </td>
                                <td className="py-1.5 text-right text-[#9CA3AF] tabular-nums max-sm:hidden">
                                  {a.sofaSets
                                    ? a.sofaSets.toLocaleString()
                                    : "—"}
                                </td>
                              </>
                            )}
                            <td className="py-1.5 pl-2 text-right font-semibold text-[#1F1D1B] tabular-nums whitespace-nowrap">
                              {rm(rowTotal)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
              {/* Monthly multi-month bedframe/sofa strip removed 2026-06-05 —
                  owner views one month at a time and doesn't need the
                  cross-month breakdown here. */}
              {/* Concentration — denominator is TOTAL revenue for the period
                  across ALL customers, computed on the server (the browser only
                  ever holds the top 12 rows). Rendering "—" rather than a
                  percentage when the payload predates this field, or when the
                  period carries no revenue, keeps a missing figure from reading
                  as a diversified book. */}
              <p className="mt-3 text-[11px] text-[#9CA3AF]">
                Concentration:{" "}
                {conc == null || conc.largestPct == null ? (
                  <>
                    <span className="font-semibold text-[#1F1D1B]">—</span> no{" "}
                    {custCat !== "all" ? `${custCat} ` : ""}revenue observed in
                    this period, so no share of it can be stated.
                  </>
                ) : (
                  <>
                    <span className="font-semibold text-[#1F1D1B]">
                      Largest customer = {conc.largestPct.toFixed(1)}%
                    </span>
                    {conc.largestName ? ` (${conc.largestName})` : ""} ·{" "}
                    <span className="font-semibold text-[#1F1D1B]">
                      Top 10 ={" "}
                      {conc.top10Pct == null
                        ? "—"
                        : `${conc.top10Pct.toFixed(1)}%`}
                    </span>{" "}
                    of TOTAL {custCat !== "all" ? `${custCat} ` : ""}revenue (
                    {rm(conc.totalSen)}) across all {conc.customerCount}{" "}
                    customers
                    {concShown != null && concShown < conc.customerCount
                      ? ` — the table above lists the top ${concShown}`
                      : ""}
                    .
                  </>
                )}
              </p>
            </>
          )}
        </CardContent>
      </Card>
      )}

      {/* Top sellers */}
      {show("topSellers") && (
      <div>

        <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5">
            <SectionTitle
              title="Top Sellers"
              sub="top 10 · bedframe by units · sofa by sets · % = share of the period's sales"
            />
            <div className="grid grid-cols-2 gap-5 max-sm:grid-cols-1">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5A5550] mb-1.5">
                  Bedframe
                </p>
                {topBed.slice(0, 10).map((p) => {
                  const cr = tsByCust?.BEDFRAME?.[p.productCode] ?? [];
                  return (
                    <div
                      key={p.productCode}
                      onClick={
                        cr.length
                          ? () =>
                              setDrill({
                                title: `${p.productCode} — by customer`,
                                subtitle: `${p.qtySold.toLocaleString()} units · ${rm(p.valueSen)}`,
                                node: (
                                  <MiniTable
                                    cols={["Customer", "Units", "Value"]}
                                    rows={cr.map((c) => [
                                      c.customer,
                                      c.qty.toLocaleString(),
                                      rm(c.valueSen),
                                    ])}
                                  />
                                ),
                              })
                          : undefined
                      }
                      className={`flex items-center justify-between text-sm py-0.5 rounded ${
                        cr.length
                          ? "cursor-pointer hover:bg-[#FAF8F4] -mx-1 px-1"
                          : ""
                      }`}
                    >
                      <span className="text-[#5A5550] truncate pr-2">
                        <span className="font-medium text-[#1F1D1B]">
                          {p.productCode}
                        </span>{" "}
                        <span className="text-xs text-[#9CA3AF]">
                          ×{p.qtySold}
                        </span>
                      </span>
                      <span className="text-xs font-semibold text-[#1F1D1B] tabular-nums">
                        {rm(p.valueSen)}
                        <span className="ml-1.5 font-normal text-[#9CA3AF]">{salesBase > 0 ? `${((p.valueSen / salesBase) * 100).toFixed(1)}%` : ""}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="border-l border-[#F0ECE6] pl-5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#5A5550] mb-1.5">
                  Sofa
                </p>
                {topSofa.slice(0, 10).map((p) => {
                  const cr = tsByCust?.SOFA?.[p.model] ?? [];
                  return (
                    <div
                      key={p.model}
                      onClick={
                        cr.length
                          ? () =>
                              setDrill({
                                title: `Sofa ${p.model} — by customer`,
                                subtitle: `${p.setsSold.toLocaleString()} sets · ${rm(p.valueSen)}`,
                                node: (
                                  <MiniTable
                                    cols={["Customer", "Sets", "Value"]}
                                    rows={cr.map((c) => [
                                      c.customer,
                                      c.sets.toLocaleString(),
                                      rm(c.valueSen),
                                    ])}
                                  />
                                ),
                              })
                          : undefined
                      }
                      className={`flex items-center justify-between text-sm py-0.5 rounded ${
                        cr.length
                          ? "cursor-pointer hover:bg-[#FAF8F4] -mx-1 px-1"
                          : ""
                      }`}
                    >
                      <span className="text-[#5A5550] truncate pr-2">
                        <span className="font-medium text-[#1F1D1B]">
                          {p.model}
                        </span>{" "}
                        <span className="text-xs text-[#9CA3AF]">
                          ×{p.setsSold} sets
                        </span>
                      </span>
                      <span className="text-xs font-semibold text-[#1F1D1B] tabular-nums">
                        {rm(p.valueSen)}
                        <span className="ml-1.5 font-normal text-[#9CA3AF]">{salesBase > 0 ? `${((p.valueSen / salesBase) * 100).toFixed(1)}%` : ""}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
      )}

      {/* Fabric */}
      {show("fabric") && (
      <div>
        <div className="flex items-end justify-between mb-3 flex-wrap gap-y-2">
          <div>
            <h3 className="text-sm font-bold text-[#1F1D1B] tracking-[-0.2px]">
              Fabric Usage — Bedframe vs Sofa
            </h3>
            <p className="text-xs text-[#9CA3AF] mt-0.5">
              {fabMode === "next"
                ? "forecast — fabric needed next 30 days"
                : "history — fabric used to date"}{" "}
              · {fabGran === "quarter" ? "quarterly trend" : "monthly trend"}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1">
              {(["prev", "next"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setFabMode(m)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                    fabMode === m
                      ? "bg-[#6B5C32] text-white"
                      : "bg-[#F5F2ED] text-[#5A5550] hover:bg-[#EAE5DC]"
                  }`}
                >
                  {m === "prev" ? "Previous" : "Next"}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1">
              {(["month", "quarter"] as const).map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setFabGran(g)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                    fabGran === g
                      ? "bg-[#6B5C32] text-white"
                      : "bg-[#F5F2ED] text-[#5A5550] hover:bg-[#EAE5DC]"
                  }`}
                >
                  {g === "month" ? "Monthly" : "Quarterly"}
                </button>
              ))}
            </div>
          </div>
        </div>
        {fc && (
          <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)] mb-4">
            <CardContent className="py-4 px-5 flex flex-wrap items-center gap-x-10 gap-y-3">
              <div className="flex items-center gap-2">
                <Scissors className="h-4 w-4 text-[#6B5C32]" />
                <span className="text-xs font-semibold text-[#5A5550]">
                  Fabric Cost / Meter
                </span>
              </div>
              <div>
                <p className="text-[11px] text-[#9CA3AF]">
                  Overall (all issued)
                </p>
                <p className="text-xl font-bold text-[#1F1D1B] tabular-nums">
                  {rm(fc.total)}
                </p>
              </div>
              <div>
                <p className="text-[11px] text-[#9CA3AF]">
                  Excl. Bedframe &amp; Sofa
                </p>
                {/* Zero here means "no fabric was issued to anything other
                    than bedframe or sofa in this period", not "it cost
                    nothing". RM 0.00 read as a broken figure. */}
                <p className="text-xl font-bold text-[#1F1D1B] tabular-nums">
                  {fc.exclBedframeSofa > 0 ? rm(fc.exclBedframeSofa) : "—"}
                </p>
              </div>
              <p className="text-[10px] text-[#9CA3AF] max-w-[16rem]">
                Weighted avg of fabric actually issued to production
                (consumption).
              </p>
            </CardContent>
          </Card>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {fabricViews.map(({ cat, trend, mMax, fabRows }) => {
            return (
              <Card
                key={cat}
                className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]"
              >
                <CardContent className="p-5">
                  <SectionTitle
                    title={`${cat === "BEDFRAME" ? "Bedframe" : "Sofa"} Fabric`}
                    sub={
                      fabMode === "next"
                        ? "forecast — next 30 days · purchase price /m"
                        : `used in ${period === "all" ? "all time" : period} · from Fabric Usage on cut orders · FIFO cost`
                    }
                    right={
                      <div className="text-right">
                        <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                          FIFO cost /m
                        </p>
                        <p className="text-sm font-bold text-[#1F1D1B] tabular-nums">
                          {rm(cat === "BEDFRAME" ? fc?.bedframe : fc?.sofa)}
                        </p>
                      </div>
                    }
                  />
                  {fabRows.length === 0 ? (
                    <p className="text-xs text-[#9CA3AF] py-3">
                      {fabMode === "next"
                        ? "No upcoming fabric demand."
                        : "No fabric issued."}
                    </p>
                  ) : (
                    <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="text-left text-[10px] text-[#9CA3AF] border-b border-[#F0ECE6]">
                          <th className="font-medium pb-1.5">Fabric</th>
                          <th className="font-medium pb-1.5 text-right">
                            {fabMode === "next" ? "Next 30d" : "Used"}
                            {/* Next-30d is a rolling window anchored to TODAY, not
                                the selected month — tag it live so a past-month
                                view isn't misread (owner 2026-06-27). "Used" IS
                                month-scoped, so it stays untagged. */}
                            {fabMode === "next" && (
                              <span className="ml-1 text-[8px] uppercase tracking-wide text-[#C9A961]">
                                live
                              </span>
                            )}
                          </th>
                          <th className="font-medium pb-1.5 text-right">
                            Past 30d
                            <span className="ml-1 text-[8px] uppercase tracking-wide text-[#C9A961]">
                              live
                            </span>
                          </th>
                          <th
                            className="font-medium pb-1.5 text-right"
                            title="First-in-first-out cost per metre of what this fabric used in the selected period."
                          >
                            FIFO /m
                          </th>
                          <th className="font-medium pb-1.5 text-right">
                            FIFO cost
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {(fabAll[cat] ? fabRows : fabRows.slice(0, FABRIC_ROWS_SHOWN)).map((f) => (
                          <tr
                            key={f.fabCode}
                            className="border-b border-[#F7F4EF]"
                          >
                            <td className="py-1 font-medium text-[#1F1D1B]">
                              {f.fabCode}
                            </td>
                            <td
                              className={`py-1 text-right tabular-nums font-semibold ${
                                fabMode === "next"
                                  ? "text-[#6B5C32]"
                                  : "text-[#1F1D1B]"
                              }`}
                            >
                              {fabMode === "next"
                                ? `${f.next30Meters.toLocaleString()} m`
                                : `${Math.round(
                                    f.meters,
                                  ).toLocaleString()} m`}
                            </td>
                            <td className="py-1 text-right tabular-nums text-[#5A5550]">
                              {f.past30Meters.toLocaleString()} m
                            </td>
                            <td className="py-1 text-right tabular-nums text-[#1F1D1B]">
                              {f.fifoPerMeterSen ? rm(f.fifoPerMeterSen) : "—"}
                            </td>
                            <td className="py-1 text-right tabular-nums text-[#9CA3AF]">
                              {f.costSen ? rm(f.costSen) : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      {fabAll[cat] && (
                        <tfoot>
                          <tr className="font-semibold text-[#1F1D1B]">
                            <td className="py-1.5">Total · {fabRows.length} fabrics</td>
                            <td className="py-1.5 text-right tabular-nums">
                              {Math.round(fabRows.reduce((a, f) => a + (fabMode === "next" ? f.next30Meters : f.meters), 0)).toLocaleString()} m
                            </td>
                            <td className="py-1.5 text-right tabular-nums">
                              {Math.round(fabRows.reduce((a, f) => a + f.past30Meters, 0)).toLocaleString()} m
                            </td>
                            <td />
                            <td className="py-1.5 text-right tabular-nums">
                              {rm(fabRows.reduce((a, f) => a + (f.costSen ?? 0), 0))}
                            </td>
                          </tr>
                        </tfoot>
                      )}
                    </table>
                    </div>
                  )}
                  {fabRows.length > FABRIC_ROWS_SHOWN && (
                    <button
                      type="button"
                      aria-expanded={!!fabAll[cat]}
                      onClick={() => setFabAll((v) => ({ ...v, [cat]: !v[cat] }))}
                      className="mt-2 w-full rounded-md bg-[#F5F2ED] py-1.5 text-xs font-medium text-[#5A5550] transition-colors hover:bg-[#EAE5DC]"
                    >
                      {fabAll[cat] ? "Show fewer" : `Show more · all ${fabRows.length} fabrics`}
                    </button>
                  )}
                  <div className="mt-3 border-t border-[#F0ECE6] pt-2 space-y-1">
                    <p className="text-[11px] font-semibold text-[#5A5550] mb-1">
                      {fabGran === "quarter"
                        ? "Quarterly meters used — last 8"
                        : "Monthly meters used — last 12"}
                      <span className="float-right font-normal text-[#9CA3AF]">FIFO cost / m</span>
                    </p>
                    {trend.length === 0 ? (
                      <p className="text-xs text-[#9CA3AF]">No data.</p>
                    ) : (
                      trend.map((t) => (
                        <div
                          key={t.label}
                          className="flex items-center gap-2"
                        >
                          <span className="w-14 shrink-0 text-[11px] text-[#9CA3AF] tabular-nums">
                            {t.label}
                          </span>
                          <div className="flex-1 h-2.5 rounded bg-[#F5F2ED] overflow-hidden">
                            <div
                              className="h-full rounded"
                              style={{
                                width: `${Math.max(
                                  2,
                                  (t.meters / mMax) * 100,
                                )}%`,
                                background: C_SO,
                                opacity: 0.7,
                              }}
                            />
                          </div>
                          <span className="w-16 text-right text-[11px] font-semibold text-[#1F1D1B] tabular-nums">
                            {Math.round(t.meters).toLocaleString()} m
                          </span>
                          {/* That month's average cost per metre (owner 2026-10-17). */}
                          <span className="w-20 text-right text-[11px] text-[#6B5C32] tabular-nums" title="FIFO cost ÷ the meters that have a receipt behind them">
                            {t.pricedMeters > 0 ? `${rm(Math.round(t.costSen / t.pricedMeters))}/m` : "—"}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                  <p className="text-[10px] text-[#9CA3AF] mt-2">
                    Meters = Fabric Usage on the{" "}
                    {cat === "BEDFRAME" ? "bedframe" : "sofa"} orders cut that
                    month. Cost is first-in-first-out, with the latest stock
                    take as closing stock. Meters with no receipt behind them
                    carry no cost.
                  </p>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>
      )}

      {/* Department backlog + Purchasing */}
      {(show("deptBacklog") || show("purchasing")) && (
      <div className={show("deptBacklog") && show("purchasing") ? "grid grid-cols-1 lg:grid-cols-3 gap-4" : "grid grid-cols-1 gap-4"}>
        {show("deptBacklog") && (
        <Card className="lg:col-span-2 bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5 flex h-full flex-col">
            {stateLiveTag && (
              <span
                title="Backlog is a count as it is now. Nobody saved that month's numbers day by day, so today's numbers are shown."
                className="mb-2 inline-flex items-center gap-1 rounded-full bg-[#FBF3E2] px-2 py-0.5 text-[10px] font-medium text-[#9A7B2E]"
              >
                <Info className="h-3 w-3" />
                live (no history before today)
              </span>
            )}
            {stateReconstructed && (
              <span
                title="Nobody saved that month's numbers day by day. This backlog is worked out from the job cards as at the month's last day, so it is an estimate."
                className="mb-2 inline-flex items-center gap-1 rounded-full bg-[#EEF1F4] px-2 py-0.5 text-[10px] font-medium text-[#5B6675]"
              >
                <Info className="h-3 w-3" />
                ≈ reconstructed (month-end est.)
              </span>
            )}
            {stateAsOf && (
              <span className="mb-2 inline-flex items-center gap-1 rounded-full bg-[#EEF3EE] px-2 py-0.5 text-[10px] font-medium text-[#4B7A52]">
                <Info className="h-3 w-3" />
                as of {stateAsOf}
              </span>
            )}
            <SectionTitle
              title="Department Backlog"
              sub="active work vs daily capacity — bottleneck first · click a name in the legend to show or hide it"
              right={backlogLegend}
            />
            {(() => {
              // 2026-05-25: bar widths now scale by DAYS-to-clear, not by
              // raw work minutes. Wei Siang reported: "22.8d 的 bar 比 8.7d
              // 还短" — because Fabric Sewing had high work-minutes (long
              // bar) but ALSO high capacity (low days), while Foam Bonding
              // had less work-minutes (short bar) but tiny capacity (high
              // days). The right-side label is days, so the operator
              // intuitively expects bar length to match. Per-segment days
              // = segment minutes / dept's daily capacity; the bar's two
              // segments now sum to `showDays` and each row's total bar
              // width is proportional to the biggest dept's wait days.
              const { rows, mxDays } = backlogRows;
              // Rows spread over the card's height (it stretches to Plant
              // Load beside it); each row also says what the days are made of.
              return (
                <div className="flex flex-1 flex-col justify-evenly">
                  <div className="flex items-center gap-3 pb-1 text-[10px] uppercase tracking-wide text-[#9CA3AF]">
                    <span className="w-28 shrink-0">Department</span>
                    <span className="flex-1">Days to clear</span>
                    <span className="hidden w-32 shrink-0 text-right sm:block">Queued · capacity</span>
                    <span className="w-12 shrink-0 text-right">Days</span>
                  </div>
                  {rows.map(({ d, segs, sofaDays, bedDays, showDays }) => (
                <div
                  key={d.dept}
                  className="flex items-center gap-3 py-1.5 border-b border-[#F7F4EF] last:border-0"
                >
                  <span className="w-28 shrink-0 truncate text-xs text-[#1F1D1B]" title={d.dept}>
                    {d.dept}
                  </span>
                  <div className="flex-1 h-3 rounded bg-[#F5F2ED] overflow-hidden flex">
                    {/* With the delivery-month split the bar is coloured by
                        month (owner 2026-11-22); an older feed keeps the
                        Sofa / Bedframe colours. */}
                    {segs.length > 0 && segs.map((sg) => (
                      <div
                        key={sg.month}
                        className="h-full"
                        title={`${bucketLabel(sg.month)} · ${sg.days.toFixed(1)}d`}
                        style={{ width: `${(sg.days / mxDays) * 100}%`, background: colorOfMonth(sg.month) }}
                      />
                    ))}
                    {segs.length === 0 && sofaOn && (
                      <div
                        className="h-full"
                        style={{
                          width: `${(sofaDays / mxDays) * 100}%`,
                          background: C_INV,
                        }}
                      />
                    )}
                    {segs.length === 0 && bedOn && (
                      <div
                        className="h-full"
                        style={{
                          width: `${(bedDays / mxDays) * 100}%`,
                          background: C_SO,
                        }}
                      />
                    )}
                  </div>
                  <span className="hidden w-32 shrink-0 text-right text-[11px] text-[#9CA3AF] tabular-nums sm:block">
                    {/* Queued · capacity of the categories shown (owner 2026-11-12:
                        the hours must follow the Sofa / Bedframe toggle). */}
                    {d.sofaCapMin !== undefined && sofaOn !== bedOn
                      ? `${hrs(sofaOn ? d.sofaMin : d.bedframeMin)} · ${hrs((sofaOn ? d.sofaCapMin : d.bedframeCapMin) ?? 0)}/d`
                      : `${hrs(d.totalMin)} · ${hrs(d.dailyCapMin)}/d`}
                  </span>
                  <span className="w-12 shrink-0 text-right text-xs font-semibold text-[#DC2626] tabular-nums" title={showDays == null ? "Nothing was finished in the last 12 working days, so the days of waiting work cannot be worked out" : undefined}>
                    {showDays == null ? "stalled" : `${showDays.toFixed(1)}d`}
                  </span>
                </div>
                  ))}
                </div>
              );
            })()}
          </CardContent>
        </Card>
        )}

        {show("purchasing") && (
        <Card className="bg-white rounded-xl shadow-[0_1px_3px_rgba(0,0,0,0.08)]">
          <CardContent className="p-5">
            <SectionTitle
              title="Purchasing"
              sub="open POs · invoiced spend (by supplier invoice date)"
            />
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div>
                <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                  Open POs
                </p>
                <p className="text-lg font-bold text-[#1F1D1B]">
                  {pur?.openPOCount ?? 0}
                </p>
                {/* Not month-scoped, and it never said so. It used to sit
                    beside a month-only spend figure with neither labelled —
                    owner 2026-08-05: "你这个最新数据到底是几月份的？" */}
                <p className="text-[10px] text-[#9CA3AF]">all open</p>
              </div>
              <div>
                {/* By INVOICE DATE, not by when the PI was keyed in. The two
                    differ a lot: 13 PIs were entered in August 2026 but only
                    one carries an August invoice date — the other 12 are July's
                    (and one September's) bills, captured late. The list page
                    numbers PIs by entry month, so without this line the two
                    screens look like they disagree. Owner 2026-08-05. */}
                <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                  PI spend
                </p>
                <p className="text-lg font-bold text-[#1F1D1B]">
                  {rm(pur?.piSpendThisMonthSen)}
                </p>
                <p className="text-[10px] text-[#9CA3AF]">
                  {pur?.period && pur.period !== "all" ? pur.period : "all time"}
                  <span className="block">by invoice date</span>
                </p>
              </div>
              <div>
                <p className="text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                  Prev month
                </p>
                <p className="text-lg font-bold text-[#5A5550]">
                  {pur?.prevPeriod ? rm(pur?.piSpendPrevMonthSen) : "—"}
                </p>
                <p className="text-[10px] text-[#9CA3AF]">
                  {pur?.prevPeriod || "—"}
                </p>
              </div>
            </div>
            {/* Ordered by what was INVOICED, not what was ordered. A purchase
                order is a commitment; the invoice is the bill. The two diverge
                badly month to month — August has RM 99,665 of orders against a
                single RM 4,800 invoice — so the two figures answer different
                questions and the card now says which one it is showing. */}
            <p className="text-[11px] font-semibold text-[#5A5550] mb-1">
              Top suppliers by PI amount
              {pur?.period && pur.period !== "all" ? ` · ${pur.period}` : ""}
            </p>
            {(pur?.topSuppliersByPi ?? []).length === 0 ? (
              <p className="text-xs text-[#9CA3AF]">
                No purchase invoices in this period.
              </p>
            ) : (
              (pur?.topSuppliersByPi ?? []).slice(0, 5).map((s) => (
                <div
                  key={s.name}
                  className="flex items-center justify-between text-xs py-0.5"
                >
                  <span className="text-[#5A5550] truncate pr-2">
                    {s.name}
                    <span className="text-[#9CA3AF]"> · {s.invoices} PI</span>
                  </span>
                  <span className="font-semibold text-[#1F1D1B] tabular-nums">
                    {rm(s.spendSen)}
                  </span>
                </div>
              ))
            )}
          </CardContent>
        </Card>
        )}
      </div>
      )}

      {/* OCR accuracy — automation-readiness gauge (owner 2026-07-04, placed
          at the bottom of the dashboard). Follows the same `period` dropdown as
          the rest of the Command Center (owner: pick a month → OCR for that month). */}
      {show("ocr") && (
      <OcrAccuracyCard period={period} range={period === "all" ? null : monthWindow(period)} />
      )}

      {!embed && (
      <p className="text-center text-[11px] text-[#9CA3AF] pt-2">
        Hookka Command Center
      </p>
      )}

      {drill && (
        <Modal
          title={drill.title}
          subtitle={drill.subtitle}
          onClose={() => setDrill(null)}
        >
          {drill.live ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-[#5A5550]">Showing <b>{showingLabel}</b></span>
                {backlogLegend}
              </div>
              {drill.live === "backlog" ? (
                <MiniTable
                  cols={["Department", "Sofa", "Bedframe", "Total", "Daily cap", "Backlog"]}
                  rows={(prod?.backlogByDept ?? [])
                    .map((raw) => filterDeptByMonths(raw, hiddenMonth))
                    .map((d) => {
                      const cat = categoryDays(d, sofaOn, bedOn);
                      const days = cat ? cat.showDays : sofaOn && bedOn ? d.backlogDays : 0;
                      const q = (sofaOn ? d.sofaMin : 0) + (bedOn ? d.bedframeMin : 0);
                      return { d, days, q };
                    })
                    .filter((r) => r.q > 0 || r.d.dailyCapMin > 0)
                    .sort((a, b) => (b.days ?? Infinity) - (a.days ?? Infinity))
                    .map(({ d, days, q }) => [
                      d.dept,
                      sofaOn ? hm(d.sofaMin) : "—",
                      bedOn ? hm(d.bedframeMin) : "—",
                      hm(q),
                      `${hm(d.dailyCapMin)}/d`,
                      days == null ? "stalled" : `${days.toLocaleString()}d`,
                    ])}
                />
              ) : (
                <>
                  <p className="text-xs text-[#9CA3AF]">
                    Bedframe = pieces in production · Sofa = sets (1 order = 1 set, consignment included)
                    {!prod?.activeJobsByMonth && hiddenMonth.size > 0 ? " · this view is not split by delivery month, so the month buttons change nothing here" : ""}
                  </p>
                  <MiniTable
                    cols={["Customer", "Bedframe units", "Sofa sets"]}
                    rows={(jobsShown?.byCustomer ?? []).map((c) => [
                      c.customer,
                      c.bedframeUnits ? c.bedframeUnits.toLocaleString() : "—",
                      c.sofaSets ? c.sofaSets.toLocaleString() : "—",
                    ])}
                  />
                </>
              )}
            </div>
          ) : (
            drill.node
          )}
        </Modal>
      )}
    </div>
  );
}
