// ---------------------------------------------------------------------------
// Financial Dashboard (owner 2026-07-29) — the stock-app style read of the
// company's own numbers: four cards, each a tabbed bar chart with a line
// overlay, monthly or CALENDAR-quarterly.
//
//   Income statement — actual bars + the owner's Forecast P&L as a dashed
//                      line (future months show forecast only), plus MoM %.
//   Cash flow        — operating / investing / financing / free cash flow.
//   Balance sheet    — total assets & liabilities bars + debt-to-asset line.
//   Ratios           — gross & net margin, current & quick, ROE, ROA.
//
// Everything comes from GET /api/accounting/dashboard, which computes each
// figure with the SAME engines the reports use, so a card can never disagree
// with its report. Partial buckets (the running month / a half quarter) are
// marked so a stub is never read as a trend.
//
// The look is the owner's design (2026-10-20 「先把dashboard 那边做好，就是我
// 设计稿那边的动画，颜色，曲线」): its palette and chart (src/lib/finance-chart-
// look.ts, src/components/finance/chart-look.tsx), only the periods that have
// happened, 6 months by default (from July) or 12.
// ---------------------------------------------------------------------------
import { useOnNewDay } from "@/lib/use-today";
import { deptLabel } from "@/lib/status-labels";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  Bar,
  Cell,
  ComposedChart,
  LabelList,
  Line,
  Tooltip,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";
import { Card, CardContent } from "@/components/ui/card";
import { FinancePageTitle } from "@/components/finance/page-title";
import { SegmentedSwitch } from "@/components/finance/report-shell";
import { chartTipRows } from "@/lib/finance-reports";
// The salary and cost-structure figures — shared with the phone's dashboard
// (owner 2026-10-19 「要」), so both show the same numbers.
import {
  pctOf,
  csCategories,
  csAmount as csAmountOf,
  csLineProdRev as csLineProdRevOf,
  csLineSales as csLineSalesOf,
  csForecastSales as csForecastSalesOf,
  csForecastAmt as csForecastAmtOf,
  salaryDeptSplit,
} from "@/lib/finance-dashboard-calc";
import { BarChart3, ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { askAndKeep, keepAnswer, peekCache } from "@/lib/cached-fetch";
import { NO_STALE_RUN, planStaleRetry } from "@/lib/stale-refresh";
import { SLOW_AFTER_MS, reportStamp } from "@/lib/report-loader";
import { CH, CS_COLOURS, FORECAST_DASH, dashBucketStartYm, dashPeriodBefore, dashPeriodLabel, dashPeriods, dashRowLabel, periodStartYm, ratioTick, yAxisWidthFor, type DashSpan } from "@/lib/finance-chart-look";
import { ChartFrame } from "@/components/finance/chart-frame";
import { pictureOf } from "@/components/finance/chart-picture";
import { activeDotOf, anim, dotOf, gridProps, liftBar, useChartHover, xAxisProps, yAxisProps } from "@/components/finance/chart-look";
// Cash Flow and Balance Sheet forecasts on their cards (owner 2026-11-23).
import {
  bsForecastByBucket, cashDetailSections, dashForecastRatios, quarterActualPlusForecast, cashForecastByBucket, cashLinesByBucket, dashBsForecast, dashCashForecast, dashCashForecastLines, dashCashLineGroups,
  type DashBsFigures, type DashCashForecast, type DashCashLines, type DashLineGroups, type DetailCell,
} from "@/lib/dashboard-forecast";
import type { BsForecastPayload } from "@/lib/forecast-bs";
import type { BsMonthEntry } from "@/lib/bs-monthly";
import type { CfStatementRow } from "@/lib/cashflow-card";

type Slice = {
  sales: number; cogs: number; gross: number; otherIncome: number; expenses: number; net: number;
  materials: number; labour: number; overhead: number; stockMovement: number;
  staffCost: number; otherOpex: number;
};
// The API's slice also says how much of it is running-month estimate for
// recurring costs not yet recorded (2026-10-13) — read apart from the chart keys.
const estimatedOf = (s: Slice | null | undefined): number => (s as (Slice & { estimated?: number }) | null | undefined)?.estimated ?? 0;
// Income-card tabs (owner 2026-07-29: not just sales — break the cost side
// down). materials + labour + overhead + stock movement = COGS;
// staff cost + other opex = operating expenses.
// The answers this page asks for, as they are kept on the device.
type DashAnswer = { success?: boolean; data?: { rows: Row[] }; stale?: unknown; builtAt?: string; error?: string };
type CashAnswer = { success?: boolean; stale?: unknown; builtAt?: string; data?: { columns: { key: string }[]; rows: CfStatementRow[] } };
type BsAnswer = { success?: boolean; stale?: unknown; builtAt?: string; data?: BsForecastPayload };
type MonthEndAnswer = { success?: boolean; data?: { balanceSheet?: BsMonthEntry[] } };
// The Forecast Balance Sheet is worked out from two answers. The figures are kept, not the
// month's whole books: those would push other pages' copies off the device.
type KeptBs = { figures: Record<string, DashBsFigures>; builtAt: string | null };
const keptBsKey = (startYm = "") => `/api/accounting/bs-forecast${startYm ? `?start=${startYm}` : ""}#finance-dashboard`;
const PL_TABS: { key: keyof Slice; label: string }[] = [
  { key: "sales", label: "Revenue" },
  { key: "cogs", label: "COGS" },
  { key: "materials", label: "Raw Material" },
  { key: "labour", label: "Production Salary" },
  { key: "overhead", label: "Factory Overhead" },
  { key: "stockMovement", label: "Stock Movement" },
  { key: "gross", label: "Gross Profit" },
  { key: "staffCost", label: "Staff Cost" },
  { key: "otherOpex", label: "Other Expenses" },
  { key: "net", label: "Net Profit" },
];
type CsCat = { name: string; line: "bedframe" | "sofa" | "shared"; spend: number; purchase: number; closing: number };
type Row = {
  key: string;
  label: string;
  partial: boolean;
  actual: Slice | null;
  forecast: Slice | null;
  costStructure?: {
    salesSplit: { bedframe: number; sofa: number };
    forecast?: Record<string, number>;
    categories: CsCat[];
  };
  /** Denominators for the Production Salary card: heads on the payroll and
      units completed in the period. unitsCompleted is known to run high. */
  labourBase?: { headcount: number | null; unitsCompleted: number | null };
  /** Wage bill per department (payslips-sourced) for the stacked salary card,
      with each department's forecast (dept: rows) beside it. */
  salaryByDept?: { dept: string; costSen: number; forecastSen?: number; nonProd?: boolean }[];
  /** Production Revenue (owner 2026-10-12): orders whose last upholstery piece
      completed in the period, at selling price — the Employees › Labor Cost vs
      Revenue page's Total Revenue. null for a period wholly ahead. */
  productionRevenue?: { bedframe: number; sofa: number; accessory: number; total: number } | null;
  cashFlow: {
    operating: number; investing: number; financing: number; net: number; freeCashFlow: number;
    inflow?: number; outflow?: number;
    lines?: { label: string; section: string; value: number }[];
  };
  balanceSheet: { assets: number; liabilities: number; equity: number; currentAssets: number; currentLiabilities: number; inventory: number } | null;
  ratios: {
    grossMarginPct: number | null; netMarginPct: number | null;
    currentRatio: number | null; quickRatio: number | null;
    debtToAssetPct: number | null; roePct: number | null; roaPct: number | null;
  };
};

const ratioCell = (v: number | null | undefined, isPct: boolean) =>
  v === null || v === undefined ? "-" : `${v.toFixed(2)}${isPct ? "%" : ""}`;
const rm = (sen: number | null | undefined) =>
  sen === null || sen === undefined ? "-" : (sen / 100).toLocaleString("en-MY", { maximumFractionDigits: 0 });
const rm2 = (sen: number | null | undefined) =>
  sen === null || sen === undefined ? "-" : (sen / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Stack colours (CS_COLOURS, the design's categorical palette) are indexed by
// the department's / material's position, so a Show chip paints itself the
// colour of the band it toggles — a chip whose swatch didn't match its band
// would be worse than no swatch at all.

/** A department is stored as a code; anything already written as a name is left alone. */
const nameOf = (n: string) => (/^[A-Z][A-Z0-9_]+$/.test(n) ? deptLabel(n) : n);

// The Show chips (design): a white pill with its band's colour while drawn, a
// hollow ring once hidden; Show all / Clear beside them.
function ShowChips({ names, hidden, onToggle, onShowAll, onClear }: {
  names: string[];
  hidden: Set<string>;
  onToggle: (name: string) => void;
  onShowAll: () => void;
  onClear: () => void;
}) {
  if (!names.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[11px] text-[#6B7280] mr-0.5">Show</span>
      {names.map((name, i) => {
        const on = !hidden.has(name);
        return (
          <button
            key={name}
            onClick={() => onToggle(name)}
            className={`flex items-center gap-1.5 rounded-full border border-[#E5E7EB] px-2.5 py-0.5 text-[11px] cursor-pointer transition-colors duration-200 ${
              on ? "bg-white text-[#1F1D1B] shadow-[0_1px_2px_rgba(31,42,68,.08)]" : "bg-transparent text-[#9CA3AF]"
            }`}
            title={on ? `Hide ${nameOf(name)} from the chart` : `Show ${nameOf(name)} on the chart`}
          >
            <span className="h-2 w-2 rounded-sm" style={on ? { backgroundColor: CS_COLOURS[i % CS_COLOURS.length] } : { boxShadow: "inset 0 0 0 1.5px #CBD5E1" }} />
            {nameOf(name)}
          </button>
        );
      })}
      {hidden.size > 0 && (
        <button onClick={onShowAll}
          className="rounded-full border border-[#E5E7EB] px-2.5 py-0.5 text-[11px] text-[#2F6E7C] cursor-pointer hover:bg-[#F3F4F6]">
          Show all
        </button>
      )}
      {hidden.size < names.length && (
        <button onClick={onClear}
          className="rounded-full border border-[#E5E7EB] px-2.5 py-0.5 text-[11px] text-[#6B7280] cursor-pointer hover:bg-[#F3F4F6]">
          Clear
        </button>
      )}
    </div>
  );
}
const toggled = (set: Set<string>, name: string) => {
  const next = new Set(set);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  return next;
};


// "share of sales / share of production revenue" (owner 2026-10-12: 「每个 cost
// 也要除 production revenue，可以用 "/" 分辨」). The first keeps the card's colour
// rule against the forecast share; the second has no plan to be read against.
function PctPair({ p, pp, className }: { p: number | null; pp: number | null; className: string }) {
  if (p === null && pp === null) return null;
  return (
    <span className="ml-1.5 text-[10px]">
      <span className={className}>{p === null ? "-" : `${p.toFixed(2)}%`}</span>
      <span className="text-[#6B7280]"> / {pp === null ? "-" : `${pp.toFixed(2)}%`}</span>
    </span>
  );
}

function ChartTip(props: {
  active?: boolean;
  label?: string | number;
  payload?: {
    name?: string;
    value?: number | string;
    color?: string;
    dataKey?: string;
    payload?: Record<string, unknown>;
  }[];
  money?: boolean;
  /** Show each series' share of sales beside its amount (cost-structure chart). */
  shares?: boolean;
  /** Series drawn as lines (the forecast, per head / per unit, ratios): listed
   *  after the bars under a rule and never added into the Total. */
  lineKeys?: string[];
  /** Stacked bars: list them top band first and add a bold Total of the bars shown. */
  stackTotal?: boolean;
  /** Dashed series (forecasts): their swatch is a dashed stroke. */
  dashKeys?: string[];
}) {
  if (!props.active || !props.payload?.length) return null;
  const point = props.payload[0]?.payload ?? {};
  const shareOf = (dataKey: string): number | null => {
    if (!props.shares) return null;
    const key = dataKey === "__fctotal__" ? "__fctotalpct__" : `__pct__${dataKey}`;
    const v = point[key];
    return typeof v === "number" ? v : null;
  };
  const fmt = (name: string, v: unknown) =>
    typeof v === "number"
      ? props.money !== false && !/%|Ratio/i.test(name)
        ? rm2(v)
        : `${v.toFixed(2)}${/%/.test(name) ? "%" : ""}`
      : String(v ?? "-");
  // Finance v2 (design): three aligned columns — name / amount / % of sales.
  const { bars, lines, total, counted } = chartTipRows(props.payload, props.lineKeys ?? [], !!props.stackTotal);
  const showTotal = total !== null;
  const countedShares = counted.map((p) => shareOf(String(p.dataKey)));
  const totalShare = countedShares.every((x) => x !== null) ? countedShares.reduce((sum: number, x) => sum + (x as number), 0) : null;
  const dashed = new Set(props.dashKeys ?? ["forecast", "__cardfc__", "__fctotal__"]);
  const swatch = (key: string, color: string | undefined) =>
    color === undefined ? <span className="w-2" /> : dashed.has(key)
      ? <span className="w-2.5 shrink-0" style={{ borderTop: `2px dashed ${color}` }} />
      : <span className="h-2 w-2 shrink-0 rounded-[2px]" style={{ backgroundColor: color }} />;
  const row = (key: string, name: React.ReactNode, color: string | undefined, value: string, pct: number | null, bold = false) => (
    <Fragment key={key}>
      <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-[#374151] ${bold ? "font-semibold" : ""}`}>{swatch(key, color)}{name}</span>
      <span className={`text-right text-[#1F1D1B] ${bold ? "font-semibold" : "font-medium"}`}>{value}</span>
      <span className="text-right text-[11px] text-[#6B7280]">{pct !== null ? `${pct.toFixed(2)}%` : ""}</span>
    </Fragment>
  );
  return (
    <div className="rounded-[10px] border border-[#E7E2DC] bg-white/95 px-3 py-2.5 text-xs shadow-[0_10px_24px_-8px_rgba(31,42,68,.25)]">
      <div className="mb-1.5 flex items-baseline justify-between gap-4 border-b border-[#EEE9E3] pb-1.5">
        <span className="text-[13px] font-bold text-[#1F1D1B]">{props.label}</span>
        <span className="text-[10px] text-[#9CA3AF]">{props.shares ? "RM · % sales" : "RM"}</span>
      </div>
      <div className="grid grid-cols-[auto_auto_auto] gap-x-3.5 gap-y-[3px] tabular-nums items-center">
        {bars.map((p) => row(String(p.dataKey), p.name, p.color, fmt(String(p.name), p.value), shareOf(String(p.dataKey))))}
        {showTotal && <span className="col-span-3 my-0.5 border-t border-[#EEE9E3]" />}
        {showTotal && row("__total__", "Total", undefined, fmt("Total", total), totalShare, true)}
        {lines.length > 0 && bars.length > 0 && <span className="col-span-3 my-0.5 border-t border-dashed border-[#EEE9E3]" />}
        {lines.map((p) => row(String(p.dataKey), p.name, p.color, fmt(String(p.name), p.value), shareOf(String(p.dataKey))))}
      </div>
    </div>
  );
}

// ---- Production / Non-Production salary card (owner 2026-08-31: 「dashboard
// 多一个non production 的，和production 一模一样，只是变成non production 的
// 数据，然后拿forecast 的 non production」). One component, two instances —
// `depts` decides which departments it draws, and every total / forecast /
// percentage on the card is the sum of ITS OWN departments. Where a period has
// no dept data at all it falls back to the `base` row (the production card
// passes the P&L labour bucket so pre-payroll months stay alive; the
// non-production card passes nulls so it shows "-", never borrowed figures).
type SalCardBase = {
  label: string; amount: number | null; forecast: number | null;
  pct: number | null; forecastPct: number | null;
  headcount: number | null; units: number | null; perHead: number | null; perUnit: number | null;
};
function SalaryDeptCard({
  title,
  subtitle,
  depts,
  data,
  base,
  showDenominators,
}: {
  title: string;
  subtitle: string;
  depts: string[];
  data: Record<string, number | string | null>[];
  base: SalCardBase[];
  showDenominators: boolean;
}) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const { hover, chartProps } = useChartHover();
  const shownCount = depts.filter((d) => !hidden.has(d)).length;
  const tdc = "px-2 py-1 text-right tabular-nums text-[12px] whitespace-nowrap";
  const rowsData = useMemo(
    () =>
      data.map((rec, i) => {
        const sales = (rec.__sales__ as number | null) ?? null;
        const fcSales = (rec.__fcsales__ as number | null) ?? null;
        let amt: number | null = null;
        let fc: number | null = null;
        let drawn = 0;
        const ahead = rec.__ahead__ === 1;
        const bars: Record<string, number | null> = {};
        for (const d of depts) {
          const v = rec[d];
          if (typeof v === "number") {
            amt = (amt ?? 0) + v;
            if (!hidden.has(d) && !ahead) drawn += v;
          }
          const f = rec[`__fc__${d}`];
          if (typeof f === "number") fc = (fc ?? 0) + f;
          // The bar: the actual, or for a period ahead the forecast (faded).
          const b = ahead ? (typeof f === "number" ? f : null) : typeof v === "number" ? v : null;
          bars[`__bar__${d}`] = b;
          if (ahead && b !== null && !hidden.has(d)) drawn += b;
        }
        const b = base[i];
        const amount = amt === null && fc === null ? (b?.amount ?? null) : amt;
        const forecast = amt === null && fc === null ? (b?.forecast ?? null) : fc;
        const prod = (rec.__prod__ as number | null) ?? null;
        return {
          ...rec,
          ...bars,
          __cardamt__: amount,
          __cardfc__: forecast,
          __cardpct__: pctOf(amount, sales),
          __cardppct__: pctOf(amount, prod),
          __cardfcpct__: pctOf(forecast, fcSales),
          __drawnpct__: sales && sales !== 0 ? Math.round((drawn / sales) * 10000) / 100 : null,
        } as Record<string, number | string | null>;
      }),
    [data, base, depts, hidden],
  );
  if (!rowsData.length) return null;
  const amtWidth = yAxisWidthFor(rowsData.flatMap((d) => [d.__cardamt__ as number | null, d.__cardfc__ as number | null]), rm);
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-baseline gap-2">
          <h3 className="text-sm font-semibold text-[#1F1D1B] mr-2">{title}</h3>
          <span className="text-[11px] text-[#9CA3AF]">{subtitle}</span>
          <span className="ml-1 text-[11px] text-[#9CA3AF]">RM · % of sales / % of production</span>
        </div>
        <ShowChips names={depts} hidden={hidden} onToggle={(d) => setHidden((prev) => toggled(prev, d))}
          onShowAll={() => setHidden(new Set())} onClear={() => setHidden(new Set(depts))} />
        <div className="h-64">
          <ChartFrame height={256} picture={pictureOf(rowsData, depts, hidden, hover, amtWidth, title, showDenominators)}>
            <ComposedChart data={rowsData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} {...chartProps}>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="label" {...xAxisProps} />
              <YAxis yAxisId="amt" {...yAxisProps} width={amtWidth} tickFormatter={(v: number) => rm(v)} />
              {showDenominators && (
                <YAxis yAxisId="unit" orientation="right" {...yAxisProps} tick={{ ...yAxisProps.tick, fill: "#6B7280" }}
                  tickFormatter={(v: number) => rm(v)} />
              )}
              <Tooltip cursor={false} content={<ChartTip shares stackTotal lineKeys={["__cardfc__", "perHead", "perUnit"]} />} />
              {depts.length === 0 ? (
                <Bar yAxisId="amt" dataKey="__cardamt__" name={title} fill={CH.actual} maxBarSize={38} shape={liftBar(hover)} {...anim} />
              ) : (
                depts.map((dept, i) =>
                  hidden.has(dept) ? null : (
                    <Bar key={dept} yAxisId="amt" dataKey={`__bar__${dept}`} name={nameOf(dept)} stackId="sal" maxBarSize={38}
                      fill={CS_COLOURS[i % CS_COLOURS.length]} shape={liftBar(hover, { stacked: true })} {...anim}>
                      {rowsData.map((r, k) => <Cell key={k} fillOpacity={r.__ahead__ === 1 ? 0.4 : 1} />)}
                      {shownCount === 1 && (
                        <LabelList dataKey="__drawnpct__" position="top" offset={6}
                          formatter={(v: unknown) => (typeof v === "number" ? `${v.toFixed(2)}%` : "")}
                          style={{ fontSize: 10, fill: "#374151" }} />
                      )}
                    </Bar>
                  ),
                )
              )}
              <Line yAxisId="amt" type="monotone" dataKey="__cardfc__" name="Forecast" stroke={CH.fc}
                strokeWidth={2} strokeDasharray={FORECAST_DASH} strokeLinecap="round" dot={dotOf(CH.fc)} activeDot={activeDotOf(CH.fc)} connectNulls={false} {...anim} />
              {showDenominators && (
                <Line yAxisId="unit" type="monotone" dataKey="perHead" name="RM / head" stroke={CH.teal}
                  strokeWidth={2} strokeLinecap="round" dot={dotOf(CH.teal)} activeDot={activeDotOf(CH.teal)} connectNulls={false} {...anim} />
              )}
              {showDenominators && (
                <Line yAxisId="unit" type="monotone" dataKey="perUnit" name="RM / unit" stroke={CH.green}
                  strokeWidth={2} strokeLinecap="round" dot={dotOf(CH.green)} activeDot={activeDotOf(CH.green)} connectNulls={false} {...anim} />
              )}
            </ComposedChart>
          </ChartFrame>
        </div>
        <div className="overflow-x-auto">
          <table data-fin-list data-fin-stick className="w-full">
            <thead>
              <tr className="border-b border-[#E2DDD8] bg-[#F7F4EF]">
                <th className="px-2 py-1.5 text-left text-[11px] font-bold text-[#374151] tracking-wide">PERIOD</th>
                {rowsData.map((d) => (
                  <th key={String(d.label)} colSpan={2}
                    className="px-2 py-1.5 text-center text-[12px] font-bold text-[#1F1D1B] whitespace-nowrap border-l border-[#E2DDD8]">
                    {String(d.label)}
                  </th>
                ))}
              </tr>
              <tr className="border-b-2 border-[#E2DDD8] bg-[#F7F4EF]">
                <th className="px-2 py-1 text-left text-[10px] text-[#9CA3AF]"></th>
                {rowsData.map((d) => (
                  <Fragment key={String(d.label)}>
                    <th className="px-2 py-1 text-right text-[10px] font-semibold border-l border-[#E2DDD8]" style={{ color: "#374151" }}>Actual</th>
                    <th className="px-2 py-1 text-right text-[10px] font-semibold" style={{ color: "#5B6270" }}>Forecast</th>
                  </Fragment>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-[#E2DDD8] bg-[#F2F5F9]">
                <td className={`${tdc} text-left font-semibold`}>SALES REVENUE</td>
                {rowsData.map((d) => (
                  <Fragment key={String(d.label)}>
                    <td className={`${tdc} font-semibold border-l border-[#E2DDD8]`}>{rm(d.__sales__ as number | null)}</td>
                    <td className={`${tdc} font-semibold text-[#5B6270]`}>{rm(d.__fcsales__ as number | null)}</td>
                  </Fragment>
                ))}
              </tr>
              {/* Owner 2026-10-12: what production finished in the period, at
                  selling price — no plan exists for it, so its Forecast is "-". */}
              <tr className="border-b border-[#E2DDD8] bg-[#F2F5F9]">
                <td className={`${tdc} text-left font-semibold`}>PRODUCTION REVENUE</td>
                {rowsData.map((d) => (
                  <Fragment key={String(d.label)}>
                    <td className={`${tdc} font-semibold border-l border-[#E2DDD8]`}>{rm(d.__prod__ as number | null)}</td>
                    <td className={`${tdc} font-semibold text-[#5B6270]`}>-</td>
                  </Fragment>
                ))}
              </tr>
              {depts.map((dept) => (
                <tr key={dept} className="border-b border-[#F0ECE9]">
                  <td className={`${tdc} text-left font-medium`}>{nameOf(dept)}</td>
                  {rowsData.map((d) => {
                    const amt = (d[dept] as number | null) ?? null;
                    const p = (d[`__pct__${dept}`] as number | null) ?? null;
                    const pp = (d[`__ppct__${dept}`] as number | null) ?? null;
                    const fc = (d[`__fc__${dept}`] as number | null) ?? null;
                    const fp = (d[`__fcpct__${dept}`] as number | null) ?? null;
                    const over = p !== null && fp !== null && p > fp;
                    return (
                      <Fragment key={String(d.label)}>
                        <td className={`${tdc} border-l border-[#E2DDD8]`}>
                          {amt === null || amt === 0 ? "-" : (
                            <>
                              {rm(amt)}
                              <PctPair p={p} pp={pp} className={fp === null ? "text-[#374151]" : over ? "text-[#B4452F]" : "text-[#2F7A3B]"} />
                            </>
                          )}
                        </td>
                        <td className={`${tdc} text-[#5B6270]`}>
                          {fc === null ? "-" : (
                            <>
                              {rm(fc)}
                              <span className="ml-1.5 text-[10px]">{fp === null ? "" : `${fp.toFixed(2)}%`}</span>
                            </>
                          )}
                        </td>
                      </Fragment>
                    );
                  })}
                </tr>
              ))}
              <tr className="border-b border-[#E2DDD8] bg-[#E9F2F1] font-semibold">
                <td className={`${tdc} text-left`}>TOTAL</td>
                {rowsData.map((d) => (
                  <Fragment key={String(d.label)}>
                    <td className={`${tdc} border-l border-[#E2DDD8]`}>
                      {rm(d.__cardamt__ as number | null)}
                      <PctPair p={d.__cardpct__ as number | null} pp={d.__cardppct__ as number | null} className="text-[#374151]" />
                    </td>
                    <td className={`${tdc} text-[#5B6270]`}>
                      {rm(d.__cardfc__ as number | null)}
                      {d.__cardfcpct__ !== null && <span className="ml-1.5 text-[10px]">{(d.__cardfcpct__ as number).toFixed(2)}%</span>}
                    </td>
                  </Fragment>
                ))}
              </tr>
              {showDenominators && (
                <>
                  <tr className="border-b border-[#F0ECE9]">
                    <td className={`${tdc} text-left font-medium text-[#1F9E89]`}>Headcount</td>
                    {base.map((d) => (
                      <td key={d.label} colSpan={2} className={`${tdc} text-[#1F9E89] border-l border-[#E2DDD8]`}>{d.headcount ?? "-"}</td>
                    ))}
                  </tr>
                  <tr className="border-b border-[#F0ECE9]">
                    <td className={`${tdc} text-left font-medium text-[#1F9E89]`}>RM / head</td>
                    {base.map((d) => (
                      <td key={d.label} colSpan={2} className={`${tdc} text-[#1F9E89] border-l border-[#E2DDD8]`}>{rm(d.perHead)}</td>
                    ))}
                  </tr>
                  <tr className="border-b border-[#F0ECE9]">
                    <td className={`${tdc} text-left font-medium text-[#2F7A3B]`}>Units completed</td>
                    {base.map((d) => (
                      <td key={d.label} colSpan={2} className={`${tdc} text-[#2F7A3B] border-l border-[#E2DDD8]`}>{d.units ?? "-"}</td>
                    ))}
                  </tr>
                  <tr>
                    <td className={`${tdc} text-left font-medium text-[#2F7A3B]`}>RM / unit</td>
                    {base.map((d) => (
                      <td key={d.label} colSpan={2} className={`${tdc} text-[#2F7A3B] border-l border-[#E2DDD8]`}>{rm(d.perUnit)}</td>
                    ))}
                  </tr>
                </>
              )}
            </tbody>
          </table>
        </div>
        {showDenominators && (
          <p className="text-[11px] text-[#B4452F]">
            ⚠ RM / unit uses completed-batch quantities, which are known to double-count some
            completions — the unit count runs high, so this cost runs low. RM / head is unaffected.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// One card = tab strip + chart + the figures table underneath (the stock-app
// layout the owner asked for).
// One period of the Cash Flow Detail table: Actual, then Forecast (muted).
// null = nothing to show for that side (a period ahead has no actual; a period
// the forecast does not reach has no forecast).
function DetailPair({ c, strong }: { c: DetailCell; strong?: boolean }) {
  const cell = (v: number | null, muted: boolean, first: boolean) => (
    <td className={`px-2 py-1.5 text-right tabular-nums whitespace-nowrap text-[12px] ${first ? "border-l border-[#F0ECE9]" : ""} ${strong ? "font-medium" : ""} ${
      v === null || v === 0 ? "text-[#9CA3AF]" : v < 0 ? "text-[#B4452F]" : muted ? "text-[#5B6270]" : "text-[#2F7A3B]"}`}>
      {v === null || v === 0 ? "-" : rm(v)}
    </td>
  );
  return (
    <>
      {cell(c.actual, false, true)}
      {cell(c.forecast, true, false)}
    </>
  );
}

// The Cash Flow card's tabs by name: the chart's solid line, its two dashed
// forecast lines and the table's forecast rows all read the tab picked.
const CF_TAB_LABEL = { operating: "Operating", investing: "Investing", financing: "Financing", freeCashFlow: "Free cash flow" } as const;

function ChartCard({
  title,
  tabs,
  active,
  onTab,
  data,
  bars,
  line,
  extraLines,
  fadeKey,
  footer,
  yFormat,
}: {
  title: string;
  tabs: { key: string; label: string }[];
  active: string;
  onTab: (k: string) => void;
  data: Record<string, number | string | null>[];
  bars: { key: string; name: string; color: string }[];
  line?: { key: string; name: string; color: string; dashed?: boolean; axis?: "left" | "right" };
  /** More lines on the left axis (the Cash Flow card's two forecasts). */
  extraLines?: { key: string; name: string; color: string; dashed?: boolean }[];
  /** A point whose `fadeKey` is truthy draws its bars faded (a forecast-only period). */
  fadeKey?: string;
  footer: React.ReactNode;
  /** The left axis's labels — money (RM, no decimals) unless a card says
   *  otherwise (Financial Ratios: a percentage or a multiple). */
  yFormat?: (v: number) => string;
}) {
  const { hover, chartProps } = useChartHover();
  const fmtY = yFormat ?? ((v: number) => rm(v));
  const leftKeys = [...bars.map((b) => b.key), ...(line && line.axis !== "right" ? [line.key] : []), ...(extraLines ?? []).map((l) => l.key)];
  const allLines = [...(line ? [line] : []), ...(extraLines ?? [])];
  const leftWidth = yAxisWidthFor(data.flatMap((d) => leftKeys.map((k) => d[k] as number | null)), fmtY);
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-[#1F1D1B] mr-2">{title}</h3>
          {/* No tabs (Balance Sheet), no empty track (BUG-2026-10-24-391). */}
          {tabs.length > 0 && (
            <SegmentedSwitch tone="pill" label={title} options={tabs} value={active} onChange={onTab} />
          )}
        </div>
        <div className="h-56">
          <ChartFrame height={224} picture={pictureOf(data, bars, line, extraLines, fadeKey, hover, leftWidth, fmtY(1))}>
            <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} {...chartProps}>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="label" {...xAxisProps} />
              <YAxis {...yAxisProps} width={leftWidth} tickFormatter={fmtY} />
              {line?.axis === "right" && (
                <YAxis yAxisId="right" orientation="right" {...yAxisProps} tick={{ ...yAxisProps.tick, fill: "#6B7280" }} />
              )}
              <Tooltip cursor={false} content={<ChartTip lineKeys={allLines.map((l) => l.key)} dashKeys={allLines.filter((l) => l.dashed).map((l) => l.key)} />} />
              {bars.map((b) => (
                <Bar key={b.key} dataKey={b.key} name={b.name} fill={b.color} maxBarSize={38} shape={liftBar(hover)} {...anim}>
                  {fadeKey ? data.map((d, i) => <Cell key={i} fill={b.color} fillOpacity={d[fadeKey] ? 0.4 : 1} />) : null}
                </Bar>
              ))}
              {line && (
                <Line
                  type="monotone"
                  dataKey={line.key}
                  name={line.name}
                  stroke={line.color}
                  strokeWidth={2}
                  strokeDasharray={line.dashed ? FORECAST_DASH : undefined}
                  strokeLinecap="round"
                  dot={dotOf(line.color)}
                  activeDot={activeDotOf(line.color)}
                  yAxisId={line.axis === "right" ? "right" : undefined}
                  connectNulls
                  {...anim}
                />
              )}
              {(extraLines ?? []).map((l) => (
                <Line
                  key={l.key}
                  type="monotone"
                  dataKey={l.key}
                  name={l.name}
                  stroke={l.color}
                  strokeWidth={2}
                  strokeDasharray={l.dashed ? FORECAST_DASH : undefined}
                  strokeLinecap="round"
                  dot={dotOf(l.color)}
                  activeDot={activeDotOf(l.color)}
                  connectNulls
                  {...anim}
                />
              ))}
            </ComposedChart>
          </ChartFrame>
        </div>
        <div className="overflow-x-auto">{footer}</div>
      </CardContent>
    </Card>
  );
}

export default function FinanceDashboardPage() {
  const [granularity, setGranularity] = useState<"month" | "quarter">("month");
  const [rows, setRows] = useState<Row[] | null>(null);
  // How many months the rolling view shows (the owner's design: 6 by default,
  // starting no earlier than July; or 12). An explicit From / To overrides it.
  const [span, setSpan] = useState<DashSpan>(6);
  const [plTab, setPlTab] = useState<keyof Slice>("sales");
  const [cfTab, setCfTab] = useState<"operating" | "investing" | "financing" | "freeCashFlow">("operating");
  const [cfView, setCfView] = useState<"summary" | "detail">("summary");
  // Explicit window (owner 2026-08-05). Blank = the rolling default: last 12
  // periods plus however far the forecast reaches.
  const [fromYm, setFromYm] = useState("");
  const [toYm, setToYm] = useState("");
  // Cash-flow detail is grouped by section and opens one section at a time —
  // the flat every-account list was unreadable (owner: 太复杂了).
  const [cfOpenSection, setCfOpenSection] = useState<string | null>(null);
  const [ratioTab, setRatioTab] = useState<
    "grossMarginPct" | "netMarginPct" | "currentRatio" | "quickRatio" | "roePct" | "roaPct"
  >("grossMarginPct");
  // Cost-structure card controls: which measure, which product line, amount
  // or share of sales, and which single material the trend card focuses on.
  const [csMeasure, setCsMeasure] = useState<"spend" | "purchase" | "closing">("spend");
  const [csLine, setCsLine] = useState<"all" | "bedframe" | "sofa">("all");
  const [csFocus, setCsFocus] = useState<string>("");
  // Which materials the CHART draws (owner 2026-08-06: 「我想把 cost structure
  // 的 diagram 做成我勾选我要看的」). Held as the HIDDEN set, not the shown one,
  // so a material that appears in a later period is visible by default instead
  // of silently missing from a stack the operator believes is complete.
  // The table below stays complete — it is the record; the chart is the view.
  const [csHidden, setCsHidden] = useState<Set<string>>(new Set());
  const csHover = useChartHover();

  // The loading state is cleared by the toggle handler (a user action), not
  // here — setting state synchronously inside an effect cascades renders.
  // When the server answers with its older copy (it rebuilds the snapshot
  // behind; owner 2026-11-10: the first open after a Forecast save showed the
  // old figures), those stay up with "Updating…" and the page asks again on
  // the shared schedule until the new figures arrive (src/lib/stale-refresh.ts).
  const [updating, setUpdating] = useState(false);
  // Why the figures could not be loaded, when they were built, and Try again.
  const [failure, setFailure] = useState({ asked: "", message: "" });
  const [builtAt, setBuiltAt] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [round, setRound] = useState(0);
  // Left open over midnight: the new month is in the server's list, not in the one kept here.
  useOnNewDay(() => setRound((n) => n + 1));
  // An error belongs to the range it was asked for, not to the next one.
  const asked = `${granularity} ${fromYm} ${toYm} ${round}`;
  const loadError = failure.asked === asked ? failure.message : "";
  useEffect(() => {
    // eslint-disable-next-line no-restricted-syntax -- a one-shot "Still working" note, cleared in this effect's cleanup
    const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => { clearTimeout(t); setSlow(false); };
  }, [granularity, fromYm, toYm, round]);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let run = NO_STALE_RUN;
    const fail = (message: string) => setFailure({ asked: `${granularity} ${fromYm} ${toYm} ${round}`, message });
    const range = fromYm && toYm && fromYm <= toYm ? `&from=${dashPeriodBefore(fromYm, granularity)}&to=${toYm}` : "";
    const url = `/api/accounting/dashboard?granularity=${granularity}&periods=${granularity === "quarter" ? 8 : 12}${range}`;
    const kept = peekCache<DashAnswer>(url);
    if (kept?.success && kept.data) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the copy this device kept, until the answer comes
      setRows(kept.data.rows); setBuiltAt(kept.builtAt ?? null); setUpdating(true);
    }
    const load = () => {
      askAndKeep<DashAnswer>(url)
        .then((j) => {
          if (cancelled) return;
          if (j?.success && j.data) { setRows(j.data.rows); setBuiltAt(j.builtAt ?? null); fail(""); }
          else fail(j?.error || "The server could not answer.");
          const next = planStaleRetry(run, j);
          run = next.run;
          setUpdating(next.retryInMs !== null);
          // eslint-disable-next-line no-restricted-syntax -- one-shot retry scheduled from a fetch callback (no hook possible here); cleared in this effect's cleanup
          if (next.retryInMs !== null) timer = setTimeout(load, next.retryInMs);
        })
        .catch(() => {
          if (cancelled) return;
          // A failed retry keeps the figures already on screen.
          fail("The server did not answer.");
          setUpdating(false);
        });
    };
    load();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [granularity, fromYm, toYm, round]);

  // Quarterly view: the monthly rows, so the running quarter can read
  // "actual so far + forecast for the rest" (A+F) (owner 2026-11-24).
  const [monthRows, setMonthRows] = useState<Row[]>([]);
  useEffect(() => {
    if (granularity !== "quarter") return;
    let cancelled = false;
    askAndKeep<DashAnswer>("/api/accounting/dashboard?granularity=month&periods=12")
      .then((j) => { if (!cancelled && j?.success && j.data) setMonthRows(j.data.rows); })
      .catch(() => { /* the quarter keeps its actual-to-date figures */ });
    return () => { cancelled = true; };
  }, [granularity]);
  const afOf = useCallback(
    (r: Row): Slice | null =>
      granularity === "quarter" && r.actual ? quarterActualPlusForecast<Slice>(r.key, monthRows as never) : null,
    [granularity, monthRows],
  );

  // The Cash Flow forecasts and the Forecast Balance Sheet (owner 2026-11-23),
  // read once: the Cash Flow forecast's statement, and the forecast sheet with
  // last month-end's sheet under it. A forecast that cannot be read leaves its
  // card as it was.
  const [cashFc, setCashFc] = useState<DashCashForecast | null>(null);
  const [bsFc, setBsFc] = useState<Record<string, DashBsFigures> | null>(null);
  // When the server worked each forecast out (it answers with a stored copy).
  const [cashFcAt, setCashFcAt] = useState<string | null>(null);
  const [bsFcAt, setBsFcAt] = useState<string | null>(null);
  // The same statement's lines, for the Detail table's Forecast cells.
  const [cashLines, setCashLines] = useState<DashCashLines | null>(null);
  // The statement's own groups each line sits in (Raw Materials → PURCHASE -
  // FABRIC …), so the Detail can show comparable groups before the lines.
  const [lineGroups, setLineGroups] = useState<DashLineGroups>({});
  const [cfOpenGroup, setCfOpenGroup] = useState<string | null>(null);
  const [cfDetailBasis, setCfDetailBasis] = useState<"pnl" | "docs">("pnl");
  useEffect(() => {
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    // Each answer may be the server's older copy while it rebuilds behind
    // (reportSnapshot): show it, then ask again on the shared schedule until
    // the new one lands (src/lib/stale-refresh.ts), as the dashboard's own load.
    const showCash = (j: CashAnswer | null) => {
      if (!j?.success || !j.data) return false;
      setCashFc(dashCashForecast(j.data));
      setCashFcAt(j.builtAt ?? null);
      setCashLines(dashCashForecastLines(j.data));
      setLineGroups(dashCashLineGroups(j.data));
      return true;
    };
    // What this device kept from the last visit, until the answers come.
    showCash(peekCache<CashAnswer>("/api/accounting/cashflow-forecast"));
    const keptBs = peekCache<KeptBs>(keptBsKey());
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the kept copy is shown once, before the answers of this same load
    if (keptBs) { setBsFc(keptBs.figures); setBsFcAt(keptBs.builtAt); }
    const loadCash = (run = NO_STALE_RUN) => {
      void (async () => {
        try {
          const j = await askAndKeep<CashAnswer>("/api/accounting/cashflow-forecast", { cache: "no-store" });
          if (cancelled) return;
          if (!showCash(j)) setCashFc((prev) => prev ?? {});
          const next = planStaleRetry(run, j);
          // eslint-disable-next-line no-restricted-syntax -- one-shot retry scheduled from a fetch callback (no hook possible here); cleared in this effect's cleanup
          if (next.retryInMs !== null) timers.push(setTimeout(() => loadCash(next.run), next.retryInMs));
        } catch {
          if (!cancelled) setCashFc((prev) => prev ?? {});
        }
      })();
    };
    const loadBs = (run = NO_STALE_RUN) => {
      void (async () => {
        try {
          const r = await fetch("/api/accounting/bs-forecast", { cache: "no-store" });
          const j = (await r.json()) as BsAnswer;
          if (cancelled) return;
          if (!j?.success || !j.data?.months?.length) { setBsFc((prev) => prev ?? {}); return; }
          const o = await fetch(`/api/accounting/pl?period=${j.data.startYm}`);
          const oj = (await o.json()) as MonthEndAnswer;
          if (cancelled) return;
          if (oj?.success && Array.isArray(oj.data?.balanceSheet)) {
            const now: KeptBs = { figures: dashBsForecast(j.data, oj.data.balanceSheet), builtAt: j.builtAt ?? null };
            setBsFc(now.figures); setBsFcAt(now.builtAt);
            keepAnswer(keptBsKey(), now);
          } else setBsFc((prev) => prev ?? {});
          const next = planStaleRetry(run, j);
          // eslint-disable-next-line no-restricted-syntax -- one-shot retry scheduled from a fetch callback (no hook possible here); cleared in this effect's cleanup
          if (next.retryInMs !== null) timers.push(setTimeout(() => loadBs(next.run), next.retryInMs));
        } catch {
          if (!cancelled) setBsFc((prev) => prev ?? {});
        }
      })();
    };
    loadCash();
    loadBs();
    return () => {
      cancelled = true;
      for (const t of timers) clearTimeout(t);
    };
  }, []);

  // The periods drawn: only those that have happened, the last 6 / 12 (or the
  // explicit range). Every card reads these; "vs last period" still compares
  // with the month before, shown or not.
  const explicitRange = !!(fromYm && toYm && fromYm <= toYm);
  const shownRows = useMemo(
    () =>
      dashPeriods(rows ?? [], { span, granularity, explicit: explicitRange }).filter(
        // the period fetched before From only feeds "vs last period"
        (r) => !explicitRange || periodStartYm(r.key) >= dashBucketStartYm(fromYm, granularity),
      ),
    [rows, span, granularity, explicitRange, fromYm],
  );
  // The forecasts by the period picked, and the periods ahead each card adds
  // (forecast only; none with an explicit From / To).
  const cashFcB = useMemo(() => (cashFc ? cashForecastByBucket(cashFc, granularity) : {}), [cashFc, granularity]);
  const bsFcB = useMemo(() => (bsFc ? bsForecastByBucket(bsFc, granularity) : {}), [bsFc, granularity]);
  // Past months beside a forecast (owner 2026-11-24 「要补」): each shown month
  // that has happened and that the Forecast Balance Sheet does not cover
  // (before this month) is worked out as it would have been then — from the
  // month-end before it with that month's Forecast P&L (GET /bs-forecast?start=).
  // One month at a time, so the database is not asked for them all at once;
  // the server keeps each as a stored copy.
  const [pastBs, setPastBs] = useState<Record<string, DashBsFigures>>({});
  const pastBsKeys = useMemo(
    () => (granularity === "month" && bsFc ? shownRows.filter((r) => r.balanceSheet && !bsFc[r.key]).map((r) => r.key) : []),
    [granularity, bsFc, shownRows],
  );
  const pastBsKeysJoined = pastBsKeys.join(",");
  useEffect(() => {
    let cancelled = false;
    const want = pastBsKeysJoined ? pastBsKeysJoined.split(",") : [];
    const kept: Record<string, DashBsFigures> = {};
    for (const ym of want) {
      const fig = peekCache<KeptBs>(keptBsKey(ym))?.figures[ym];
      if (fig) kept[ym] = fig;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the copies this device kept, all at once, until the answers come
    if (Object.keys(kept).length > 0) setPastBs((prev) => ({ ...kept, ...prev }));
    void (async () => {
      for (const ym of want) {
        if (cancelled) return;
        try {
          const r = await fetch(`/api/accounting/bs-forecast?start=${ym}`, { cache: "no-store" });
          const j = (await r.json()) as BsAnswer;
          if (!j?.success || !j.data?.months?.includes(ym)) continue;
          const o = await fetch(`/api/accounting/pl?period=${j.data.startYm}`);
          const oj = (await o.json()) as MonthEndAnswer;
          if (cancelled || !oj?.success || !Array.isArray(oj.data?.balanceSheet)) continue;
          const fig = dashBsForecast(j.data, oj.data.balanceSheet)[ym];
          if (!fig) continue;
          setPastBs((prev) => ({ ...prev, [ym]: fig }));
          keepAnswer(keptBsKey(ym), { figures: { [ym]: fig }, builtAt: j.builtAt ?? null } satisfies KeptBs);
        } catch { /* that month stays without a forecast */ }
      }
    })();
    return () => { cancelled = true; };
  }, [pastBsKeysJoined]);
  const cfRows = useMemo(
    // Owner 2026-11-24: 6 / 12 months = actual only; a future period shows
    // only when it is picked in From / To (it is then in shownRows).
    () => shownRows,
    [shownRows],
  );
  const bsRows = useMemo(
    () => shownRows,
    [shownRows],
  );
  const plData = useMemo(
    () =>
      shownRows.map((r) => {
        const all = rows ?? [];
        const at = all.indexOf(r);
        const prevRow = at > 0 ? all[at - 1] : null;
        const prev = prevRow ? prevRow.actual ?? prevRow.forecast ?? null : null;
        const cur = r.actual;
        const pick = (s: Slice | null) => (s ? s[plTab] : null);
        const a = pick(cur);
        const p = pick(prev);
        // Owner 2026-07-29: every line also reads as a % of that period's
        // revenue — the cost-structure view of the same figure.
        const sales = cur?.sales ?? null;
        const fcSales = r.forecast?.sales ?? null;
        const share = (v: number | null, base: number | null) =>
          v !== null && base !== null && base !== 0 ? Math.round((v / base) * 10000) / 100 : null;
        const ahead = cur === null || cur === undefined;
        const af = afOf(r);
        return {
          label: af ? `${dashPeriodLabel(r.label, false)} (A+F)` : dashRowLabel(r),
          ahead: ahead ? 1 : 0,
          // The bar: actual, the running quarter's actual + rest-of-quarter
          // forecast (A+F), or the forecast (faded) for a period ahead.
          bar: ahead ? pick(r.forecast) : af ? pick(af) : a,
          af: af ? pick(af) : null,
          actual: a,
          forecast: pick(r.forecast),
          pctOfRevenue: share(a, sales),
          forecastPctOfRevenue: share(pick(r.forecast), fcSales),
          mom: (() => {
            const shownV = ahead ? pick(r.forecast) : a;
            return shownV !== null && p !== null && p !== 0 ? Math.round(((shownV - p) / Math.abs(p)) * 10000) / 100 : null;
          })(),
        };
      }),
    [rows, shownRows, plTab, afOf],
  );

  // Production Salary card. The wage bill against its two denominators — the
  // percentages follow the rule BUG-2026-08-06-002 set: each side divides by
  // its OWN revenue.
  const labourData = useMemo(
    () =>
      shownRows.map((r) => {
        const amount = r.actual?.labour ?? null;
        const forecast = r.forecast?.labour ?? null;
        const sales = r.actual?.sales ?? null;
        const fcSales = r.forecast?.sales ?? null;
        const headcount = r.labourBase?.headcount ?? null;
        const units = r.labourBase?.unitsCompleted ?? null;
        const per = (v: number | null, base: number | null) =>
          v !== null && base !== null && base > 0 ? Math.round(v / base) : null;
        const share = (v: number | null, base: number | null) =>
          v !== null && base !== null && base !== 0 ? Math.round((v / base) * 10000) / 100 : null;
        return {
          label: dashRowLabel(r),
          amount,
          forecast,
          pct: share(amount, sales),
          forecastPct: share(forecast, fcSales),
          headcount,
          units,
          perHead: per(amount, headcount),
          perUnit: per(amount, units),
        };
      }),
    [shownRows],
  );
  // Department stacks for the two salary cards (owner 2026-08-11: 「弄到像
  // cost structure 这样」; owner 2026-08-31: 「dashboard 多一个non production
  // 的」). One shared data array carries every department's keys; each card
  // draws only ITS list, split by the master's nonProd flag.
  const salDeptSplit = useMemo(() => salaryDeptSplit(shownRows), [shownRows]);
  const salData = useMemo(
    () =>
      shownRows.map((r, i) => {
        const base = labourData[i];
        const sales = r.actual?.sales ?? null;
        const fcSales = r.forecast?.sales ?? null;
        const rec: Record<string, number | string | null> = { ...base };
        rec.__ahead__ = r.actual === null || r.actual === undefined ? 1 : 0;
        rec.__sales__ = sales;
        rec.__fcsales__ = fcSales;
        const prod = r.productionRevenue?.total ?? null;
        rec.__prod__ = prod;
        for (const d of r.salaryByDept ?? []) {
          if (d.costSen !== 0) {
            rec[d.dept] = d.costSen;
            if (sales && sales !== 0) rec[`__pct__${d.dept}`] = Math.round((d.costSen / sales) * 10000) / 100;
            rec[`__ppct__${d.dept}`] = pctOf(d.costSen, prod);
          }
          const fc = d.forecastSen ?? 0;
          if (fc !== 0) {
            rec[`__fc__${d.dept}`] = fc;
            if (fcSales && fcSales !== 0) rec[`__fcpct__${d.dept}`] = Math.round((fc / fcSales) * 10000) / 100;
          }
        }
        if (base?.forecastPct !== null && base?.forecastPct !== undefined) rec.__pct__forecast = base.forecastPct;
        return rec;
      }),
    [shownRows, labourData],
  );
  // Null totals for the non-production card: where it has no dept data at
  // all it must show "-", never borrow the production labour bucket.
  const nullBase = useMemo(
    () => labourData.map((d) => ({ ...d, amount: null, forecast: null, pct: null, forecastPct: null, headcount: null, units: null, perHead: null, perUnit: null })),
    [labourData],
  );

  const cashLinesB = useMemo(() => (cashLines ? cashLinesByBucket(cashLines, granularity) : {}), [cashLines, granularity]);
  const cfData = useMemo(
    () =>
      cfRows.map((r) => {
        const ahead = r.actual === null || r.actual === undefined;
        const fc = cashFcB[r.key];
        // Money in / out for a period ahead (owner 2026-11-24 「money in out 的
        // 全部没有？」): the forecast statement's lines, receipts vs payments.
        const fl = ahead ? cashLinesB[r.key]?.[cfDetailBasis] ?? null : null;
        let fin: number | null = null;
        let fout: number | null = null;
        if (fl) for (const v of Object.values(fl)) { if (v > 0) fin = (fin ?? 0) + v; else if (v < 0) fout = (fout ?? 0) + v; }
        return {
          label: ahead ? `${dashPeriodLabel(r.label, false)} (F)` : dashPeriodLabel(r.label, r.partial),
          ahead: ahead ? 1 : 0,
          value: ahead ? null : r.cashFlow?.[cfTab] ?? null,
          net: ahead ? null : r.cashFlow?.net ?? null,
          inflow: ahead ? fin : r.cashFlow?.inflow ?? null,
          outflow: ahead ? fout : r.cashFlow?.outflow ?? null,
          // Money out drawn UPWARDS beside money in (owner 2026-11-24 「bar 不要倒反
          // 我要两个都一起向上 好对比」); the table keeps the signed figure.
          outflowUp: (() => { const v = ahead ? fout : r.cashFlow?.outflow ?? null; return v === null ? null : Math.abs(v); })(),
          // The tab picked, actual and both forecasts — the chart's lines and
          // the table's rows read the same figures (owner 2026-11-23 「为什么上下
          // 两边的数据不一样？」 → 「Both follow the tab」).
          fcPnl: fc?.pnl?.[cfTab] ?? null,
          fcDocs: fc?.docs?.[cfTab] ?? null,
        };
      }),
    [cfRows, cfTab, cashFcB, cashLinesB, cfDetailBasis],
  );
  // Detail view (owner 2026-11-23 「这个detail可以整理一下吗？…还是你这样的
  // table？」 → 「Actual + Forecast」): each section in the Cash Flow
  // statement's order, each account line under it, every period an Actual and
  // a Forecast cell — the forecast by the basis picked (P&L or documents).
  const cfSections = useMemo(
    () => cashDetailSections(cfRows.map((r) => ({
      actual: r.actual === null || r.actual === undefined ? null : r.cashFlow?.lines ?? [],
      forecast: cashLinesB[r.key]?.[cfDetailBasis] ?? null,
    })), lineGroups),
    [cfRows, cashLinesB, cfDetailBasis, lineGroups],
  );

  const bsData = useMemo(
    () =>
      bsRows
        .filter((r) => r.balanceSheet || bsFcB[r.key])
        .map((r) => {
          // A period ahead reads the Forecast Balance Sheet (bars faded, "(F)").
          const ahead = !r.balanceSheet;
          const f = bsFcB[r.key];
          // This month beside its forecast (owner 2026-11-23 「Balance Sheet 这个
          // 月先做 real 和 forecast 对比」): a month that has happened and that the
          // Forecast Balance Sheet also covers — by month only (a quarter's
          // forecast is its last month-end, not the quarter's latest sheet).
          const vs = !ahead && granularity === "month" ? (f ?? pastBs[r.key] ?? null) : null;
          return {
            label: ahead ? `${dashPeriodLabel(r.label, false)} (F)` : dashPeriodLabel(r.label, r.partial),
            ahead: ahead ? 1 : 0,
            partial: !ahead && r.partial ? 1 : 0,
            assets: ahead ? f.assets : r.balanceSheet!.assets,
            liabilities: ahead ? f.liabilities : r.balanceSheet!.liabilities,
            debtPct: ahead ? f.debtPct : r.ratios.debtToAssetPct,
            fcAssets: vs ? vs.assets : null,
            fcLiabilities: vs ? vs.liabilities : null,
            fcDebtPct: vs ? vs.debtPct : null,
          };
        }),
    [bsRows, bsFcB, granularity, pastBs],
  );

  const ratioIsMoney = false;
  const ratioData = useMemo(
    () =>
      shownRows.map((r) => {
        const ahead = r.actual === null || r.actual === undefined;
        // Owner 2026-11-24: future periods get forecast ratios too.
        const af = afOf(r);
        const value = ahead
          ? dashForecastRatios(r.forecast, bsFcB[r.key])[ratioTab]
          : af
            ? dashForecastRatios(af, bsFcB[r.key] ?? null)[ratioTab]
            : r.ratios[ratioTab];
        // A month that has happened beside its forecast and the gap (owner
        // 2026-11-24 「financial ratio 也可以放 forecast的进去」 → 「Build it」),
        // as the Balance Sheet card: this month's Forecast Balance Sheet or the
        // past month's worked out from the month-end before it. Months only.
        const fcBs = bsFcB[r.key] ?? pastBs[r.key] ?? null;
        const fc = !ahead && granularity === "month" ? dashForecastRatios(r.forecast, fcBs)[ratioTab] : null;
        return { label: af ? `${dashPeriodLabel(r.label, false)} (A+F)` : dashRowLabel(r), ahead: ahead ? 1 : 0, value, fc };
      }),
    [shownRows, ratioTab, bsFcB, pastBs, granularity, afOf],
  );

  // ---- Cost structure (owner 2026-07-29) --------------------------------
  // Shared materials are apportioned to a line by that period's share of
  // sales — the same rule the Sofa/Bedframe P&L uses.
  const csCats = useMemo(() => csCategories(shownRows), [shownRows]);
  // How many bands the chart is drawing right now — the bar label only appears
  // at exactly one, where there is room for it.
  const csShownCount = useMemo(
    () => csCats.filter((c) => !csHidden.has(c)).length,
    [csCats, csHidden],
  );
  // A category can exist on more than one line (B.M FABRIC and S FABRIC are
  // both FABRIC) — sum every matching entry under the current line filter.
  const csAmount = (r: Row, cat: string): number => csAmountOf(r, cat, csMeasure, csLine);
  // Production revenue for the current line view (owner 2026-10-12). Sofa takes
  // the accessories too — the same split as the sales side, where only bedframe
  // sales have an account of their own.
  const csLineProdRev = (r: Row): number | null => csLineProdRevOf(r, csLine);
  const csLineSales = (r: Row): number => csLineSalesOf(r, csLine);
  // The base a FORECAST percentage divides by is the FORECAST revenue, not the
  // actual (owner 2026-08-06: 「他应该是我 forecast 的 percentage, 而不是出
  // actual 的percentage」). Dividing a plan by an actual mixes two worlds: in a
  // month only part-billed it read 45,000 / 37,098 = 121.30% for a target that
  // is 15% of the 300,000 planned. Both sides must be a share of their OWN
  // revenue, or comparing them says nothing.
  //
  // A line view pro-rates by the ACTUAL split, the same way csForecastAmt
  // pro-rates the target itself — the plan is keyed whole-company, so that
  // split is the only one there is, and using it on both sides keeps the
  // percentage internally consistent.
  const csForecastSales = (r: Row): number | null => csForecastSalesOf(r, csLine);
  // Chart plots the amounts; the table under it carries the amount AND its
  // share of sales side by side (owner 2026-07-29: 「把 percentage 和 RM 做在
  // 一起…% 在 spend 旁边」), so the toggle is gone.
  // Forecast for a category in the current line view — the target is keyed
  // whole-company, so a line view pro-rates it by that line's sales share.
  const csForecastAmt = (r: Row, cat: string): number | null => csForecastAmtOf(r, cat, csLine);
  const csData = useMemo(
    () =>
      shownRows.map((r) => {
        const point: Record<string, number | string | null> = { label: dashRowLabel(r) };
        const csAhead = r.actual === null || r.actual === undefined;
        point.__ahead__ = csAhead ? 1 : 0;
        const sales = csLineSales(r);
        point.__sales__ = csAhead ? null : sales;
        const prod = csLineProdRev(r);
        point.__prod__ = prod;
        for (const cat of csCats) {
          const amt = csAmount(r, cat);
          point[cat] = csAhead ? null : amt;
          point[`__pct__${cat}`] = !csAhead && sales > 0 ? Math.round((amt / sales) * 10000) / 100 : null;
          point[`__ppct__${cat}`] = csAhead ? null : pctOf(amt, prod);
          const fc = csMeasure === "spend" ? csForecastAmt(r, cat) : null; // targets are spend-side
          point[`__fc__${cat}`] = fc;
          // The bar: actual, or for a period ahead the planned spend (faded).
          point[`__bar__${cat}`] = csAhead ? fc : amt;
          const fcSales = csForecastSales(r);
          point[`__fcpct__${cat}`] =
            fc !== null && fcSales !== null && fcSales > 0
              ? Math.round((fc / fcSales) * 10000) / 100
              : null;
        }
        // Planned spend for the period — the dashed line over the stacked bars
        // (owner 2026-08-06: 「diagram 可以把 forecast 也放进去？」). It totals
        // only the materials currently DRAWN, so it always states the target for
        // the stack beneath it: tick one material and the line becomes that
        // material's target, which is what 「forecast line 只能一个？」 was
        // asking for. Null rather than 0 when nothing is keyed, so recharts
        // breaks the line instead of dropping it to the axis on a month with no
        // plan.
        let fcTotal: number | null = null;
        for (const cat of csCats) {
          if (csHidden.has(cat)) continue;
          const v = point[`__fc__${cat}`] as number | null;
          if (v !== null) fcTotal = (fcTotal ?? 0) + v;
        }
        point.__fctotal__ = fcTotal;
        // …and its share, against FORECAST revenue (BUG-2026-08-06-002's rule).
        const fcSalesTot = csForecastSales(r);
        point.__fctotalpct__ =
          fcTotal !== null && fcSalesTot !== null && fcSalesTot > 0
            ? Math.round((fcTotal / fcSalesTot) * 10000) / 100
            : null;
        // Share of the STACK currently drawn, for the bar label when a single
        // material is picked. Summing the drawn bands rather than reusing one
        // category's __pct__ keeps the label honest if several are ticked.
        let drawn: number | null = null;
        for (const cat of csCats) {
          if (csHidden.has(cat)) continue;
          const v = point[`__bar__${cat}`] as number | null;
          if (v !== null) drawn = (drawn ?? 0) + v;
        }
        point.__drawn__ = drawn;
        point.__drawnpct__ =
          drawn !== null && sales > 0 ? Math.round((drawn / sales) * 10000) / 100 : null;
        // TOTAL row (owner 2026-10-12 「这些 cost 和 percentage 我要一个 total 在
        // 下面」): every material in the table — not only the ones drawn — and
        // the plan for all of them, each against its own revenue.
        let sum = 0;
        let fcSum: number | null = null;
        for (const cat of csCats) {
          sum += (point[cat] as number | null) ?? 0;
          const f = point[`__fc__${cat}`] as number | null;
          if (f !== null) fcSum = (fcSum ?? 0) + f;
        }
        point.__sum__ = csAhead ? null : sum;
        point.__sumpct__ = csAhead ? null : pctOf(sum, sales);
        point.__sumppct__ = csAhead ? null : pctOf(sum, prod);
        point.__fcsum__ = fcSum;
        point.__fcsumpct__ = pctOf(fcSum, csForecastSales(r));
        return point;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownRows, csCats, csLine, csMeasure, csHidden],
  );
  const csAxisWidth = yAxisWidthFor(csData.flatMap((d) => [d.__sum__ as number, d.__fctotal__ as number | null]), (v) => rm(v));
  // The focus falls back to the first category until the operator picks one —
  // the trend read a blank key before this and drew a flat zero line.
  const csFocusEff = csFocus || csCats[0] || "";
  const csTrend = useMemo(
    () =>
      shownRows.map((r) => {
        const trAhead = r.actual === null || r.actual === undefined;
        const amt = csAmount(r, csFocusEff);
        const sales = csLineSales(r);
        const fc = csMeasure === "spend" ? csForecastAmt(r, csFocusEff) : null;
        const fcSales = csForecastSales(r);
        return {
          label: dashRowLabel(r),
          ahead: trAhead ? 1 : 0,
          // A period ahead has no actual: "-", and its bar is the plan (faded).
          bar: trAhead ? fc : amt,
          amount: trAhead ? null : amt,
          // The base both percentages divide by (owner 2026-08-06: 「帮我把
          // revenue 显示出来」). Showing it is what let him catch the forecast
          // percentage dividing by the wrong one this morning — a share is only
          // checkable when its denominator is on screen.
          sales: trAhead ? null : sales,
          forecastSales: csForecastSales(r),
          pct: !trAhead && sales > 0 ? Math.round((amt / sales) * 10000) / 100 : null,
          forecast: fc,
          // Same rule as the table above: a forecast share divides by forecast
          // revenue. This row read the same 121.30% for the same reason.
          forecastPct:
            fc !== null && fcSales !== null && fcSales > 0
              ? Math.round((fc / fcSales) * 10000) / 100
              : null,
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shownRows, csFocusEff, csLine, csMeasure],
  );

  const td = "px-2 py-1 text-right tabular-nums text-[12px] whitespace-nowrap";
  // A row name in the Cash Flow Detail: left-aligned (td's text-right won
  // over an added text-left, so the names sat ragged on the right).
  const tdName = "px-2 py-1 text-left text-[12px] whitespace-nowrap";
  // Period header (owner 2026-07-29: 「月份能移上去上面…明显一点」) — the
  // months now open every figures table in bold instead of trailing it in grey.
  const periodHead = (labels: string[]) => (
    <tr className="border-b-2 border-[#E2DDD8] bg-[#F7F4EF]">
      <th className="px-2 py-1.5 text-left text-[11px] font-bold text-[#374151] tracking-wide">PERIOD</th>
      {labels.map((l) => (
        <th key={l} className="px-2 py-1.5 text-right text-[12px] font-bold text-[#1F1D1B] whitespace-nowrap">{l}</th>
      ))}
    </tr>
  );
  // Two columns per month (owner 2026-08-06: 「每个月分成两个 column, 一个
  // actual + percentage, 一个 forecast amount 和 percentage」). The forecast used
  // to ride inside the actual cell as "(fc 80.87%)", which put two different
  // measures in one column and left the forecast AMOUNT nowhere to go.
  const periodHeadSplit = (labels: string[]) => (
    <>
      <tr className="border-b border-[#E2DDD8] bg-[#F7F4EF]">
        <th className="px-2 py-1.5 text-left text-[11px] font-bold text-[#374151] tracking-wide">PERIOD</th>
        {labels.map((l) => (
          <th key={l} colSpan={2} className="px-2 py-1.5 text-center text-[12px] font-bold text-[#1F1D1B] whitespace-nowrap border-l border-[#E2DDD8]">{l}</th>
        ))}
      </tr>
      <tr className="border-b-2 border-[#E2DDD8] bg-[#F7F4EF]">
        <th className="px-2 py-1 text-left text-[10px] text-[#9CA3AF]"></th>
        {labels.map((l) => (
          <Fragment key={l}>
            <th className="px-2 py-1 text-right text-[10px] font-semibold border-l border-[#E2DDD8]" style={{ color: "#374151" }}>Actual</th>
            <th className="px-2 py-1 text-right text-[10px] font-semibold" style={{ color: "#5B6270" }}>Forecast</th>
          </Fragment>
        ))}
      </tr>
    </>
  );

  return (
    <div className="space-y-4 p-1" data-fin-ui>
      <div className="flex flex-wrap items-center gap-3">
        <FinancePageTitle
          title="Financial Dashboard"
          icon={<BarChart3 className="h-5 w-5 text-[#6B5C32]" />}
          explain="The books' figures against the Forecast P&L, month by month or by quarter."
        />
        <span className="text-xs text-[#9CA3AF]">* = period still running / not a full quarter</span>
        {/* Always laid out, shown only while newer figures are on their way,
            so the header never jumps. */}
        <span
          role="status"
          aria-live="polite"
          data-testid="dash-updating"
          title="These are the figures from before the latest change. The new figures are being worked out and will replace them by themselves."
          className={`inline-flex items-center gap-1 text-xs text-[#6B7280] ${updating && rows !== null ? "" : "invisible"}`}
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          Updating…
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-[#6B7280]">Period</span>
          <input type="month" value={fromYm} onChange={(e) => { setRows(null); setFromYm(e.target.value); }}
            className="rounded-md border border-[#E2DDD8] bg-white px-2 py-1.5 text-sm" />
          <span className="text-xs text-[#9CA3AF]">→</span>
          <input type="month" value={toYm} onChange={(e) => { setRows(null); setToYm(e.target.value); }}
            className="rounded-md border border-[#E2DDD8] bg-white px-2 py-1.5 text-sm" />
          {(fromYm || toYm) && (
            <button onClick={() => { setRows(null); setFromYm(""); setToYm(""); }}
              className="rounded-md border border-[#E2DDD8] bg-white px-2.5 py-1.5 text-xs text-[#4B5563] hover:bg-[#F0ECE9] cursor-pointer">
              Reset
            </button>
          )}
          <div className="inline-flex overflow-hidden rounded-md border border-[#E2DDD8]" role="group" aria-label="Months shown">
            {([6, 12] as const).map((n, i) => {
              const on = span === n && !explicitRange;
              return (
                <button
                  key={n}
                  onClick={() => { setSpan(n); if (fromYm || toYm) { setRows(null); setFromYm(""); setToYm(""); } }}
                  className={`px-3 py-1.5 text-sm cursor-pointer transition-colors duration-200 ${i ? "border-l border-[#E2DDD8]" : ""} ${
                    on ? "bg-[#6B5C32] text-white" : "bg-white text-[#4B5563] hover:bg-[#F0ECE9]"
                  }`}
                >
                  {n} months
                </button>
              );
            })}
          </div>
          {(["month", "quarter"] as const).map((g) => (
            <button
              key={g}
              onClick={() => { if (g !== granularity) { setRows(null); setGranularity(g); } }}
              className={`rounded-md border px-3 py-1.5 text-sm cursor-pointer ${
                granularity === g
                  ? "bg-[#6B5C32] text-white border-[#6B5C32]"
                  : "bg-white text-[#4B5563] border-[#E2DDD8] hover:bg-[#F0ECE9]"
              }`}
            >
              {g === "month" ? "Monthly" : "Quarterly"}
            </button>
          ))}
        </div>
      </div>

      {loadError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-[10px] border border-[#E8B9B0] bg-[#FBEDEA] px-3.5 py-2.5 text-[13px] text-[#9A3A2D]">
          <span className="flex-1">
            Could not load the Financial Dashboard. {loadError}
            {rows !== null && ` The figures below are the earlier ones${builtAt ? `, updated ${reportStamp(builtAt)}` : ""}.`}
          </span>
          <button type="button" onClick={() => setRound((n) => n + 1)} className="h-[28px] rounded-lg border border-[#D9D3CA] bg-white px-3 text-[12px] font-semibold text-[#1F1D1B] cursor-pointer">Try again</button>
        </div>
      ) : builtAt && rows !== null ? (
        <div role="status" className="text-right text-[11.5px] text-[#6B7280]">Updated {reportStamp(builtAt)}</div>
      ) : null}

      {rows === null ? (
        loadError ? null : <Card><CardContent className="py-16 text-center text-[#6B7280] text-sm">{slow ? "Still working…" : "Loading…"}</CardContent></Card>
      ) : shownRows.length === 0 ? (
        <Card><CardContent className="py-16 text-center text-[#6B7280] text-sm">No data yet.</CardContent></Card>
      ) : (
        <>
          {(() => {
            // What the cards show (owner 2026-11-24 design): actual, forecast, or both.
            const ahead = shownRows.filter((r) => r.actual === null || r.actual === undefined).length;
            const mode = ahead === 0 ? "actual" : ahead === shownRows.length ? "forecast" : "mixed";
            const chip =
              mode === "actual"
                ? "bg-[#E3F3EC] text-[#1B7F5A] border border-[#9ED3BC]"
                : mode === "forecast"
                  ? "bg-[#EEF0F4] text-[#3D4452] border border-dashed border-[#8A8F98]"
                  : "bg-[#FFF4DE] text-[#8A6A12] border border-[#E8C77A]";
            return (
              <div data-dash-mode={mode} className="flex flex-wrap items-center gap-2.5 rounded-lg border border-[#E6E0D9] bg-white px-3.5 py-2">
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${chip}`}>
                  {mode === "actual" ? "Actual · live" : mode === "forecast" ? "Forecast" : "Actual + Forecast"}
                </span>
                <span className="text-xs text-[#4B5563]">
                  {mode === "actual"
                    ? explicitRange
                      ? "Your range holds no future month, so only live actual figures show."
                      : "6 / 12 months show live actual figures only. Pick a future month in Period to see the forecast."
                    : mode === "forecast"
                      ? "Every card shows the forecast for the months picked (F): Forecast P&L, Cash Flow forecast, Forecast Balance Sheet and the ratios worked out from them."
                      : "Months that have happened show live actual figures; future months show the forecast, marked (F) with faded bars."}
                </span>
              </div>
            );
          })()}
          <ChartCard
            title="Income Statement"
            tabs={PL_TABS.map((t) => ({ key: String(t.key), label: t.label }))}
            active={String(plTab)}
            onTab={(k) => setPlTab(k as keyof Slice)}
            data={plData}
            bars={[{ key: "bar", name: "Actual", color: CH.actual }]}
            fadeKey="ahead"
            line={{ key: "forecast", name: "Forecast", color: CH.fc, dashed: true }}
            footer={
              <table data-fin-list data-fin-stick className="w-full">
                <thead>{periodHead(plData.map((d) => d.label))}</thead>
                <tbody>
                  {/* Amount and its share of revenue in ONE cell (owner
                      2026-08-05: percentage beside the amount, not its own row). */}
                  <tr>
                    <td className={`${td} text-left font-medium`}>Actual</td>
                    {plData.map((d) => (
                      <td key={d.label} className={td}>
                        {rm(d.actual as number)}
                        {d.pctOfRevenue !== null && <span className="ml-1.5 text-[10px] text-[#374151]">{d.pctOfRevenue.toFixed(2)}%</span>}
                      </td>
                    ))}
                  </tr>
                  {plData.some((d) => d.af !== null) && (
                    <tr data-dash-af="">
                      <td className={`${td} text-left font-medium text-[#8A6A12]`}>Actual + Forecast</td>
                      {plData.map((d) => (
                        <td key={d.label} className={`${td} text-[#8A6A12]`}>{d.af === null ? "-" : rm(d.af as number)}</td>
                      ))}
                    </tr>
                  )}
                  <tr>
                    <td className={`${td} text-left font-medium text-[#5B6270]`}>Forecast</td>
                    {plData.map((d) => (
                      <td key={d.label} className={`${td} text-[#5B6270]`}>
                        {rm(d.forecast as number)}
                        {d.forecastPctOfRevenue !== null && <span className="ml-1.5 text-[10px]">{d.forecastPctOfRevenue.toFixed(2)}%</span>}
                      </td>
                    ))}
                  </tr>
                  {/* Variance row (owner 2026-07-30): money gap + points gap. */}
                  <tr className="bg-[#FBF9F6]">
                    <td className={`${td} text-left font-semibold`}>vs Forecast</td>
                    {plData.map((d) => {
                      const gap = d.actual !== null && d.forecast !== null ? (d.actual as number) - (d.forecast as number) : null;
                      const pts = d.pctOfRevenue !== null && d.forecastPctOfRevenue !== null ? d.pctOfRevenue - d.forecastPctOfRevenue : null;
                      return (
                        <td key={d.label} className={`${td} font-semibold ${(gap ?? 0) < 0 ? "text-[#B4452F]" : "text-[#2F7A3B]"}`}>
                          {gap === null ? "-" : `${gap > 0 ? "+" : ""}${rm(gap)}`}
                          {pts !== null && <span className="ml-1 text-[10px]">{`${pts > 0 ? "+" : ""}${pts.toFixed(2)}pt`}</span>}
                        </td>
                      );
                    })}
                  </tr>
                  <tr><td className={`${td} text-left font-medium`}>vs last period</td>{plData.map((d) => <td key={d.label} className={`${td} ${(d.mom ?? 0) < 0 ? "text-[#B4452F]" : "text-[#2F7A3B]"}`}>{d.mom === null ? "-" : `${d.mom > 0 ? "+" : ""}${d.mom.toFixed(1)}%`}</td>)}</tr>
                  {/* Running-month estimates (owner 2026-10-13): say which
                      periods carry them and how much. */}
                  {shownRows.some((r) => estimatedOf(r.actual) > 0) && (
                    <tr>
                      <td className={`${td} text-left font-medium text-[#9C6F1E]`}>incl. estimates</td>
                      {shownRows.map((r) => (
                        <td key={r.label} className={`${td} text-[#9C6F1E] italic`}>{estimatedOf(r.actual) > 0 ? rm(estimatedOf(r.actual)) : "-"}</td>
                      ))}
                    </tr>
                  )}
                </tbody>
              </table>
            }
          />

          {/* ---- Production Salary: the wage bill per head and per unit ----
              Owner 2026-08-06: 「我要把 production salary 也另外分出来一个
              diagram」, sitting under the P&L because it is part of COGS. The
              total alone says nothing — 91,631 reads very differently against
              20 heads than against 40. Owner 2026-08-31: a Non-Production twin
              card follows it — same layout, the master-flagged non-production
              departments, forecast from the Forecast page's non-prod section. */}
          {labourData.some((d) => d.amount !== null) && (
            <SalaryDeptCard
              title="Production Salary"
              subtitle="750-0010 SALARIES · 750-0020 EPF · 750-0030 SOCSO · 750-0040 EIS"
              depts={salDeptSplit.prod}
              data={salData}
              base={labourData}
              showDenominators
            />
          )}
          {salDeptSplit.non.length > 0 && (
            <SalaryDeptCard
              title="Non-Production Salary"
              subtitle="Warehouse · Repair · Maintenance · Shortfall · R&D — actual = clocked-hours share of payroll"
              depts={salDeptSplit.non}
              data={salData}
              base={nullBase}
              showDenominators={false}
            />
          )}

          {/* ---- Cost structure: composition + single-material trend ---- */}
          {csCats.length > 0 && (
            <Card>
              <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-[#1F1D1B] mr-2">Cost Structure</h3>
                  <SegmentedSwitch tone="pill" label="Cost measure" value={csMeasure} onChange={setCsMeasure}
                    options={[{ key: "spend", label: "Spend" }, { key: "purchase", label: "Purchase" }, { key: "closing", label: "Closing Stock" }]} />
                  <span className="mx-1 h-5 w-px bg-[#E2DDD8]" />
                  <SegmentedSwitch tone="pill" label="Product line" value={csLine} onChange={setCsLine}
                    options={[{ key: "all", label: "All" }, { key: "bedframe", label: "Bedframe" }, { key: "sofa", label: "Sofa" }]} />
                  <span className="ml-1 text-[11px] text-[#9CA3AF]">RM · % of sales / % of production</span>
                </div>
                {csLine !== "all" && (
                  <p className="text-[11px] text-[#9CA3AF]">
                    Shared materials (plywood, packaging, …) are split into this line by its share of that period's sales — the
                    same rule the Sofa / Bedframe P&amp;L uses.
                  </p>
                )}
                {/* Which materials the chart draws. Colours match the stack, so
                    a chip reads as its own band. */}
                <ShowChips names={csCats} hidden={csHidden} onToggle={(c) => setCsHidden((prev) => toggled(prev, c))}
                  onShowAll={() => setCsHidden(new Set())} onClear={() => setCsHidden(new Set(csCats))} />
                <div className="h-64">
                  <ChartFrame height={256} picture={pictureOf(csData, csCats, csHidden, csHover.hover, csAxisWidth)}>
                    <ComposedChart data={csData} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} {...csHover.chartProps}>
                      <CartesianGrid {...gridProps} />
                      <XAxis dataKey="label" {...xAxisProps} />
                      <YAxis {...yAxisProps} width={csAxisWidth} tickFormatter={(v: number) => rm(v)} />
                      <Tooltip cursor={false} content={<ChartTip shares stackTotal lineKeys={["__fctotal__"]} />} />
                      {csCats.map((cat, i) =>
                        csHidden.has(cat) ? null : (
                          <Bar key={cat} dataKey={`__bar__${cat}`} name={cat} stackId="cs" maxBarSize={44}
                            fill={CS_COLOURS[i % CS_COLOURS.length]} shape={liftBar(csHover.hover, { stacked: true })} {...anim}>
                            {csData.map((pt, k) => <Cell key={k} fillOpacity={pt.__ahead__ === 1 ? 0.4 : 1} />)}
                            {/* The share printed ON the stack, but only while a
                                single material is drawn — a dozen labels stacked
                                inside one bar is unreadable, and the tooltip
                                already carries every band's share. */}
                            {csShownCount === 1 && (
                              <LabelList dataKey="__drawnpct__" position="top" offset={6}
                                formatter={(v: unknown) => (typeof v === "number" ? `${v.toFixed(2)}%` : "")}
                                style={{ fontSize: 10, fill: "#374151" }} />
                            )}
                          </Bar>
                        ),
                      )}
                      {/* Total planned spend — the dashed line the rest of this
                          dashboard uses for a forecast, so the stack can be read
                          against its target at a glance. connectNulls stays OFF:
                          a month with no plan should leave a gap, not a line
                          drawn straight through it. */}
                      <Line type="monotone" dataKey="__fctotal__" name="Forecast" stroke={CH.fc}
                        strokeWidth={2} strokeDasharray={FORECAST_DASH} strokeLinecap="round" dot={dotOf(CH.fc)} activeDot={activeDotOf(CH.fc)} connectNulls={false} {...anim} />
                    </ComposedChart>
                  </ChartFrame>
                </div>
                <div className="overflow-x-auto">
                  <table data-fin-list data-fin-stick className="w-full">
                    <thead>{periodHeadSplit(csData.map((d) => String(d.label)))}</thead>
                    <tbody>
                      {/* The base every percentage divides by (owner 2026-07-30). */}
                      <tr className="border-b border-[#E2DDD8] bg-[#F2F5F9]">
                        <td className={`${td} text-left font-semibold`}>SALES REVENUE</td>
                        {csData.map((d, i) => (
                          <Fragment key={String(d.label)}>
                            <td className={`${td} font-semibold border-l border-[#E2DDD8]`}>{rm(d.__sales__ as number)}</td>
                            <td className={`${td} font-semibold text-[#5B6270]`}>
                              {shownRows[i]?.forecast?.sales != null ? rm(shownRows[i]!.forecast!.sales!) : "-"}
                            </td>
                          </Fragment>
                        ))}
                      </tr>
                      {/* The second base every figure divides by (owner 2026-10-12):
                          what production finished in the period, at selling price.
                          No plan exists for it, so its Forecast is "-". */}
                      <tr className="border-b border-[#E2DDD8] bg-[#F2F5F9]">
                        <td className={`${td} text-left font-semibold`}>PRODUCTION REVENUE</td>
                        {csData.map((d) => (
                          <Fragment key={String(d.label)}>
                            <td className={`${td} font-semibold border-l border-[#E2DDD8]`}>{rm(d.__prod__ as number | null)}</td>
                            <td className={`${td} font-semibold text-[#5B6270]`}>-</td>
                          </Fragment>
                        ))}
                      </tr>
                      {csCats.map((cat) => (
                        <tr key={cat} className="border-b border-[#F0ECE9]">
                          <td className={`${td} text-left font-medium`}>
                            <button onClick={() => setCsFocus(cat)} className="cursor-pointer hover:underline" title="Show this material's trend below">{cat}</button>
                          </td>
                          {csData.map((d) => {
                            const amt = d[cat] as number | null;
                            const p = d[`__pct__${cat}`] as number | null;
                            const pp = d[`__ppct__${cat}`] as number | null;
                            const fc = d[`__fc__${cat}`] as number | null;
                            const fp = d[`__fcpct__${cat}`] as number | null;
                            // Over the target reads rust, at or under reads green
                            // — the comparison only means something when both
                            // sides exist.
                            const over = p !== null && fp !== null && p > fp;
                            return (
                              <Fragment key={String(d.label)}>
                                <td className={`${td} border-l border-[#E2DDD8]`}>
                                  {amt === null || amt === 0 ? "-" : (
                                    <>
                                      {rm(amt)}
                                      <PctPair p={p} pp={pp} className={fp === null ? "text-[#B4452F]" : over ? "text-[#B4452F]" : "text-[#2F7A3B]"} />
                                    </>
                                  )}
                                </td>
                                <td className={`${td} text-[#5B6270]`}>
                                  {fc === null ? "-" : (
                                    <>
                                      {rm(fc)}
                                      <span className="ml-1.5 text-[10px]">{fp === null ? "" : `${fp.toFixed(2)}%`}</span>
                                    </>
                                  )}
                                </td>
                              </Fragment>
                            );
                          })}
                        </tr>
                      ))}
                      <tr className="border-b border-[#E2DDD8] bg-[#E9F2F1] font-semibold">
                        <td className={`${td} text-left`}>TOTAL</td>
                        {csData.map((d) => {
                          const sum = d.__sum__ as number;
                          const p = d.__sumpct__ as number | null;
                          const fcSum = d.__fcsum__ as number | null;
                          const fp = d.__fcsumpct__ as number | null;
                          const over = p !== null && fp !== null && p > fp;
                          return (
                            <Fragment key={String(d.label)}>
                              <td className={`${td} border-l border-[#E2DDD8]`}>
                                {sum === 0 ? "-" : (
                                  <>
                                    {rm(sum)}
                                    <PctPair p={p} pp={d.__sumppct__ as number | null} className={fp === null ? "text-[#374151]" : over ? "text-[#B4452F]" : "text-[#2F7A3B]"} />
                                  </>
                                )}
                              </td>
                              <td className={`${td} text-[#5B6270]`}>
                                {fcSum === null ? "-" : (
                                  <>
                                    {rm(fcSum)}
                                    {fp !== null && <span className="ml-1.5 text-[10px]">{fp.toFixed(2)}%</span>}
                                  </>
                                )}
                              </td>
                            </Fragment>
                          );
                        })}
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          )}

          {csCats.length > 0 && (
            <ChartCard
              title={`Material Trend — ${csFocusEff}`}
              tabs={csCats.map((c) => ({ key: c, label: c }))}
              active={csFocusEff}
              onTab={(k) => setCsFocus(k)}
              data={csTrend}
              fadeKey="ahead"
              bars={[{ key: "bar", name: csMeasure === "spend" ? "Spend" : csMeasure === "purchase" ? "Purchase" : "Closing stock", color: CH.actual }]}
              line={{ key: "forecast", name: "Forecast", color: CH.fc, dashed: true }}
              footer={
                /* Split per month like the Cost Structure table above (owner
                   2026-08-06: 「material trend 也做成分栏」). Two rows instead
                   of four: the plan no longer needs its own pair of rows once
                   it has its own column, and Amount now sits directly beside
                   the target it should be read against. */
                <table data-fin-list data-fin-stick className="w-full">
                  <thead>{periodHeadSplit(csTrend.map((d) => d.label))}</thead>
                  <tbody>
                    <tr className="border-b border-[#E2DDD8] bg-[#F2F5F9]">
                      <td className={`${td} text-left font-semibold`}>REVENUE</td>
                      {csTrend.map((d) => (
                        <Fragment key={d.label}>
                          <td className={`${td} font-semibold border-l border-[#E2DDD8]`}>{rm(d.sales)}</td>
                          <td className={`${td} font-semibold text-[#5B6270]`}>{d.forecastSales === null ? "-" : rm(d.forecastSales)}</td>
                        </Fragment>
                      ))}
                    </tr>
                    <tr className="border-b border-[#F0ECE9]">
                      <td className={`${td} text-left font-medium`}>Amount</td>
                      {csTrend.map((d) => (
                        <Fragment key={d.label}>
                          <td className={`${td} border-l border-[#E2DDD8]`}>{rm(d.amount)}</td>
                          <td className={`${td} text-[#5B6270]`}>{d.forecast === null ? "-" : rm(d.forecast)}</td>
                        </Fragment>
                      ))}
                    </tr>
                    <tr>
                      <td className={`${td} text-left font-medium text-[#374151]`}>% of sales</td>
                      {csTrend.map((d) => {
                        // Over target reads rust, at or under reads green — the
                        // same signal the Cost Structure table carries, and it
                        // only means anything when both sides exist.
                        const over = d.pct !== null && d.forecastPct !== null && d.pct > d.forecastPct;
                        return (
                          <Fragment key={d.label}>
                            <td className={`${td} border-l border-[#E2DDD8] ${d.forecastPct === null ? "text-[#374151]" : over ? "text-[#B4452F]" : "text-[#2F7A3B]"}`}>
                              {d.pct === null ? "-" : `${d.pct.toFixed(2)}%`}
                            </td>
                            <td className={`${td} text-[#5B6270]`}>{d.forecastPct === null ? "-" : `${d.forecastPct.toFixed(2)}%`}</td>
                          </Fragment>
                        );
                      })}
                    </tr>
                  </tbody>
                </table>
              }
            />
          )}

          <ChartCard
            title="Cash Flow"
            tabs={[
              { key: "operating", label: "Operating" },
              { key: "investing", label: "Investing" },
              { key: "financing", label: "Financing" },
              { key: "freeCashFlow", label: "Free Cash Flow" },
            ]}
            active={cfTab}
            onTab={(k) => setCfTab(k as typeof cfTab)}
            data={cfData}
            fadeKey="ahead"
            bars={[{ key: "inflow", name: "Money in", color: CH.in }, { key: "outflowUp", name: "Money out", color: CH.out }]}
            line={{ key: "value", name: CF_TAB_LABEL[cfTab], color: CH.net }}
            extraLines={[
              { key: "fcPnl", name: `${CF_TAB_LABEL[cfTab]} forecast (P&L)`, color: CH.fc, dashed: true },
              { key: "fcDocs", name: `${CF_TAB_LABEL[cfTab]} forecast (documents)`, color: CH.teal, dashed: true },
            ]}
            footer={
              <>
                <div className="mb-2 flex items-center gap-2">
                  <SegmentedSwitch tone="pill" label="Cash flow view" value={cfView} onChange={setCfView}
                    options={[{ key: "summary", label: "Summary" }, { key: "detail", label: "Detail" }]} />
                  <span className="text-[11px] text-[#9CA3AF]">Detail lists every account, actual beside forecast.</span>
                  {cashFc === null && <span className="text-[11px] text-[#9C6F1E]" data-dash-fc-loading="">Loading forecast…</span>}
                  {cashFcAt && <span className="text-[11px] text-[#9CA3AF]" data-dash-fc-at="">Forecast computed {reportStamp(cashFcAt)}</span>}
                </div>
                <table data-fin-list data-fin-stick className="w-full">
                  <thead>{periodHead(cfData.map((d) => d.label))}</thead>
                  <tbody>
                    <tr><td className={`${td} text-left font-medium text-[#2F7A3B]`}>Money in</td>{cfData.map((d) => <td key={d.label} className={`${td} text-[#2F7A3B]`}>{rm(d.inflow as number)}</td>)}</tr>
                    <tr><td className={`${td} text-left font-medium`}>Money out</td>{cfData.map((d) => <td key={d.label} className={td}>{rm(d.outflow as number)}</td>)}</tr>
                    <tr><td className={`${td} text-left font-medium`}>{cfTab === "freeCashFlow" ? "Free cash flow" : cfTab[0].toUpperCase() + cfTab.slice(1)}</td>{cfData.map((d) => <td key={d.label} className={`${td} ${(d.value as number) < 0 ? "text-[#B4452F]" : ""}`}>{rm(d.value as number)}</td>)}</tr>
                    <tr className="bg-[#FBF9F6]"><td className={`${td} text-left font-semibold`}>Net change</td>{cfData.map((d) => <td key={d.label} className={`${td} font-semibold ${(d.net as number) < 0 ? "text-[#B4452F]" : ""}`}>{rm(d.net as number)}</td>)}</tr>
                    {/* The two Cash Flow forecasts of the tab picked, and how the
                        actual compares (owner 2026-11-23 「不可以都显示吗？」). */}
                    <tr data-dash-cf-fc="pnl"><td className={`${td} text-left font-medium text-[#5B6270]`}>{CF_TAB_LABEL[cfTab]} forecast (P&L)</td>{cfData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{rm(d.fcPnl)}</td>)}</tr>
                    <tr data-dash-cf-fc="docs"><td className={`${td} text-left font-medium text-[#5B6270]`}>{CF_TAB_LABEL[cfTab]} forecast (documents)</td>{cfData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{rm(d.fcDocs)}</td>)}</tr>
                    {(["fcPnl", "fcDocs"] as const).map((k) => (
                      <tr key={k} className="bg-[#FBF9F6]">
                        <td className={`${td} text-left font-semibold`}>vs Forecast ({k === "fcPnl" ? "P&L" : "documents"})</td>
                        {cfData.map((d) => {
                          const gap = d.value !== null && d[k] !== null ? (d.value as number) - (d[k] as number) : null;
                          return (
                            <td key={d.label} className={`${td} font-semibold ${(gap ?? 0) < 0 ? "text-[#B4452F]" : "text-[#2F7A3B]"}`}>
                              {gap === null ? "-" : `${gap > 0 ? "+" : ""}${rm(gap)}`}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {cfView === "detail" && (
                  <div className="mt-4 space-y-2" data-dash-cf-detail="">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-semibold text-[#374151]">Forecast from</span>
                      <SegmentedSwitch tone="pill" label="Detail forecast basis" value={cfDetailBasis} onChange={setCfDetailBasis}
                        options={[{ key: "pnl", label: "Forecast P&L" }, { key: "docs", label: "Open documents" }]} />
                      <span className="text-[11px] text-[#9CA3AF]">Sections in the Cash Flow statement's order; open one for its accounts.</span>
                    </div>
                    <table data-fin-list data-fin-stick className="w-full">
                      <thead>{periodHeadSplit(cfData.map((d) => d.label))}</thead>
                      <tbody>
                        {cfSections.map((sec) => {
                          const open = cfOpenSection === sec.section;
                          return (
                            <Fragment key={sec.section}>
                              <tr data-fin-reveal="" className="border-b border-[#F0ECE9] bg-[#F7F7F5]">
                                <td className={tdName}>
                                  <button
                                    onClick={() => setCfOpenSection(open ? null : sec.section)}
                                    className="cursor-pointer font-medium text-[#6B5C32] inline-flex items-center gap-1 whitespace-nowrap"
                                  >
                                    {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                                    {sec.label}
                                    <span className="text-[10px] font-normal text-[#9CA3AF]">({sec.groups.length || sec.lines.length})</span>
                                  </button>
                                </td>
                                {sec.totals.map((c, i) => <DetailPair key={i} c={c} strong />)}
                              </tr>
                              {/* A section with the statement's own groups opens to
                                  them (comparable Actual | Forecast), each group
                                  to its lines; otherwise straight to its lines. */}
                              {open && sec.groups.length > 0 &&
                                sec.groups.map((g) => {
                                  const gOpen = cfOpenGroup === g.id;
                                  return (
                                    <Fragment key={g.id}>
                                      <tr data-fin-reveal="" data-dash-cf-group="" className="border-b border-[#F0ECE9]">
                                        <td className={`${tdName} pl-6`}>
                                          <button
                                            onClick={() => setCfOpenGroup(gOpen ? null : g.id)}
                                            className="cursor-pointer text-[#374151] inline-flex items-center gap-1 whitespace-nowrap"
                                          >
                                            {gOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                                            {g.label}
                                            <span className="text-[10px] font-normal text-[#9CA3AF]">({g.lines.length})</span>
                                          </button>
                                        </td>
                                        {g.totals.map((c, i) => <DetailPair key={i} c={c} />)}
                                      </tr>
                                      {gOpen &&
                                        g.lines.map((l) => (
                                          <tr key={l.key} data-fin-reveal="" className="border-b border-[#F0ECE9]">
                                            <td className={`${tdName} pl-12 text-[#6B7280]`}>{l.label}</td>
                                            {l.cells.map((c, i) => <DetailPair key={i} c={c} />)}
                                          </tr>
                                        ))}
                                    </Fragment>
                                  );
                                })}
                              {open && sec.groups.length === 0 &&
                                sec.lines.map((l) => (
                                  <tr key={l.key} data-fin-reveal="" className="border-b border-[#F0ECE9]">
                                    <td className={`${tdName} pl-8 text-[#4B5563]`}>{l.label}</td>
                                    {l.cells.map((c, i) => <DetailPair key={i} c={c} />)}
                                  </tr>
                                ))}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            }
          />

          <ChartCard
            title="Balance Sheet"
            tabs={[]}
            active=""
            onTab={() => {}}
            data={bsData}
            fadeKey="ahead"
            bars={[
              { key: "assets", name: "Total assets", color: CH.assets },
              { key: "liabilities", name: "Total liabilities", color: CH.liab },
            ]}
            line={{ key: "debtPct", name: "Debt to assets %", color: CH.net, axis: "right" }}
            footer={
              bsData.length === 0 ? (
                <p className="text-xs text-[#9CA3AF]">Balances start at the opening date — nothing before it.</p>
              ) : (
                <>
                {bsFc === null && <p className="mb-1 text-[11px] text-[#9C6F1E]" data-dash-fc-loading="">Loading forecast…</p>}
                {bsFcAt && <p className="mb-1 text-[11px] text-[#9CA3AF]" data-dash-fc-at="">Forecast computed {reportStamp(bsFcAt)}</p>}
                <table data-fin-list data-fin-stick className="w-full">
                  <thead>{periodHead(bsData.map((d) => d.label))}</thead>
                  <tbody>
                    <tr><td className={`${td} text-left font-medium`}>Total assets</td>{bsData.map((d) => <td key={d.label} className={td}>{rm(d.assets)}</td>)}</tr>
                    <tr><td className={`${td} text-left font-medium`}>Total liabilities</td>{bsData.map((d) => <td key={d.label} className={td}>{rm(d.liabilities)}</td>)}</tr>
                    <tr><td className={`${td} text-left font-medium`}>Debt to assets</td>{bsData.map((d) => <td key={d.label} className={td}>{d.debtPct === null ? "-" : `${d.debtPct.toFixed(2)}%`}</td>)}</tr>
                    {/* This month: actual beside the Forecast Balance Sheet, and the gap. */}
                    {bsData.some((d) => d.fcAssets !== null) && (
                      <>
                        <tr data-dash-bs-vs="fc-assets"><td className={`${td} text-left font-medium text-[#5B6270]`}>Forecast total assets</td>{bsData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{rm(d.fcAssets)}</td>)}</tr>
                        <tr data-dash-bs-vs="fc-liab"><td className={`${td} text-left font-medium text-[#5B6270]`}>Forecast total liabilities</td>{bsData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{rm(d.fcLiabilities)}</td>)}</tr>
                        <tr data-dash-bs-vs="fc-debt"><td className={`${td} text-left font-medium text-[#5B6270]`}>Forecast debt to assets</td>{bsData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{d.fcDebtPct === null ? "-" : `${d.fcDebtPct.toFixed(2)}%`}</td>)}</tr>
                        {([["assets", "fcAssets", "vs Forecast (assets)"], ["liabilities", "fcLiabilities", "vs Forecast (liabilities)"]] as const).map(([a, f, name]) => (
                          <tr key={f} className="bg-[#FBF9F6]" data-dash-bs-vs={`gap-${a}`}>
                            <td className={`${td} text-left font-semibold`}>{name}</td>
                            {bsData.map((d) => {
                              const gap = d[f] === null ? null : d[a] - (d[f] as number);
                              return <td key={d.label} className={`${td} font-semibold`}>{gap === null ? "-" : `${gap > 0 ? "+" : ""}${rm(gap)}`}</td>;
                            })}
                          </tr>
                        ))}
                      </>
                    )}
                  </tbody>
                  {bsData.some((d) => d.ahead) && (
                    <tfoot>
                      <tr><td colSpan={bsData.length + 1} className="px-2 pt-2 text-left text-[11px] text-[#9CA3AF]" data-dash-bs-fc-note="">
                        (F) = the Forecast Balance Sheet: last month-end's sheet moved by the Forecast P&L and the Cash Flow forecast. Faded bars are forecast.
                        {bsData.some((d) => d.fcAssets !== null && d.partial) && " A month marked * is to date; its forecast is the month-end, so the gap closes as the month runs."}
                        {bsData.some((d) => d.fcAssets !== null && !d.partial && !d.ahead) && " A past month's forecast is worked out from the month-end before it with that month's Forecast P&L."}
                      </td></tr>
                    </tfoot>
                  )}
                </table>
                </>
              )
            }
          />

          <ChartCard
            title="Financial Ratios"
            tabs={[
              { key: "grossMarginPct", label: "Gross margin" },
              { key: "netMarginPct", label: "Net margin" },
              { key: "currentRatio", label: "Current ratio" },
              { key: "quickRatio", label: "Quick ratio" },
              { key: "roePct", label: "ROE" },
              { key: "roaPct", label: "ROA" },
            ]}
            active={ratioTab}
            onTab={(k) => setRatioTab(k as typeof ratioTab)}
            data={ratioData}
            fadeKey="ahead"
            bars={[{ key: "value", name: /Pct$/.test(ratioTab) ? "%" : "Ratio", color: CH.single }]}
            extraLines={ratioData.some((d) => d.fc !== null) ? [{ key: "fc", name: "Forecast", color: CH.fc, dashed: true }] : []}
            yFormat={(v) => ratioTick(v, /Pct$/.test(ratioTab))}
            footer={
              <table data-fin-list data-fin-stick className="w-full">
                <thead>{periodHead(ratioData.map((d) => d.label))}</thead>
                <tbody>
                  <tr>
                    <td className={`${td} text-left font-medium`}>{/Pct$/.test(ratioTab) ? "Percent" : "Ratio"}</td>
                    {ratioData.map((d) => (
                      <td key={d.label} className={`${td} ${(d.value ?? 0) < 0 ? "text-[#B4452F]" : ""}`}>
                        {ratioCell(d.value, /Pct$/.test(ratioTab))}
                      </td>
                    ))}
                  </tr>
                  {/* A period that has happened beside its forecast, and the gap. */}
                  {ratioData.some((d) => d.fc !== null) && (
                    <>
                      <tr data-dash-ratio-vs="fc">
                        <td className={`${td} text-left font-medium text-[#5B6270]`}>Forecast</td>
                        {ratioData.map((d) => <td key={d.label} className={`${td} text-[#5B6270]`}>{ratioCell(d.fc, /Pct$/.test(ratioTab))}</td>)}
                      </tr>
                      <tr className="bg-[#FBF9F6]" data-dash-ratio-vs="gap">
                        <td className={`${td} text-left font-semibold`}>vs Forecast</td>
                        {ratioData.map((d) => {
                          const gap = d.fc === null || d.value === null ? null : Math.round((d.value - d.fc) * 100) / 100;
                          return <td key={d.label} className={`${td} font-semibold`}>{gap === null ? "-" : `${gap > 0 ? "+" : ""}${ratioCell(gap, /Pct$/.test(ratioTab))}`}</td>;
                        })}
                      </tr>
                    </>
                  )}
                </tbody>
                {ratioData.some((d) => d.ahead || d.fc !== null) && (
                  <tfoot>
                    <tr><td colSpan={ratioData.length + 1} className="px-2 pt-2 text-left text-[11px] text-[#9CA3AF]" data-dash-ratio-fc-note="">
                      (F) and Forecast = the ratio worked out from the Forecast P&L and the Forecast Balance Sheet. Faded bars are forecast. A month with no Forecast P&L shows "-".
                    </td></tr>
                  </tfoot>
                )}
              </table>
            }
          />
          {ratioIsMoney && null}

        </>
      )}
    </div>
  );
}
