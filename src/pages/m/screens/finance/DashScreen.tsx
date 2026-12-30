// ---------------------------------------------------------------------------
// The Finance Dashboard on the phone (Batch 3 prototype "dashB"). Reads the
// desktop dashboard (/api/accounting/dashboard, monthly or by calendar
// quarter) and shows the last four periods that have happened (from July —
// the desktop's rule; the rows after the latest carry only a forecast,
// BUG-2026-10-17-308). Tapping a period chip or a bar chooses it for every
// card; the latest is chosen at first. The Cash Flow and Balance Sheet cards
// add the desktop's forecasts (/cashflow-forecast, /bs-forecast). When the
// server answers with its older copy it stays up with "Updating…" while the
// new figures are fetched (retryStale, src/lib/stale-refresh.ts).
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Clock, CloudOff, LayoutDashboard } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { reportStamp } from "@/lib/report-loader";
import { csCategories, salaryDeptSplit } from "@/lib/finance-dashboard-calc";
import { dashPeriods } from "@/lib/finance-chart-look";
import { bsForecastByBucket, cashForecastByBucket, dashBsForecast, dashCashForecast } from "@/lib/dashboard-forecast";
import type { BsForecastPayload } from "@/lib/forecast-bs";
import type { BsMonthEntry } from "@/lib/bs-monthly";
import type { CfStatementRow } from "@/lib/cashflow-card";
import { dashGap, monthName, type DashLine } from "./m-finance-lib";
import { useDashPeriods } from "./dash-data";
import { FinBanner, FinSkel, FinState } from "./fin-kit";
import { F } from "./fin-format";
import { BalanceSheetCard, CashFlowCard, CostStructureCard, GlanceCards, IncomeCard, RatiosCard, SalaryCard } from "./DashSections";
import { FinFresh } from "./fin-fresh";

/** The Finance Dashboard's cards, without a screen header (shared by /m/finance/dashboard and the Home Finance view).
 *  Tapping a period bar chooses it for every card; the Cash Flow and Balance Sheet cards add the desktop's forecasts. */
export function DashBody({ d, setPick }: { d: ReturnType<typeof useDashPeriods>; setPick: (i: number) => void }) {
  const navigate = useNavigate();
  const [line, setLine] = useState<DashLine>("sales");
  const { quarter, periods, sel, loading, error, resp, updating, refresh } = { ...d, resp: d.data };
  const last = sel >= 0 ? periods[sel] : undefined;
  const failed = !!error || resp?.success === false;
  const actual = last?.actual ? last.actual[line] : null;
  const forecast = last?.forecast ? last.forecast[line] : null;
  const gap = dashGap(line, actual, forecast);
  // Which of the desktop's other sections have anything to show — its own rules.
  const split = salaryDeptSplit(periods);
  const showProdSalary = periods.some((r) => (r.actual?.labour ?? null) !== null);
  const showCostStructure = csCategories(periods).length > 0;

  // The desktop card's forecasts (read once; a forecast that cannot be read leaves its card without one).
  const { data: cfFc } = useCachedJson<{ success?: boolean; builtAt?: string; data?: { columns: { key: string }[]; rows: CfStatementRow[] } }>("/api/accounting/cashflow-forecast");
  const { data: bsFc } = useCachedJson<{ success?: boolean; data?: BsForecastPayload }>("/api/accounting/bs-forecast");
  const startYm = bsFc?.success && bsFc.data?.months?.length ? bsFc.data.startYm : null;
  const { data: bsOpen } = useCachedJson<{ success?: boolean; data?: { balanceSheet?: BsMonthEntry[] } }>(startYm ? `/api/accounting/pl?period=${startYm}` : null);
  const gran = quarter ? "quarter" : "month";
  const cashFc = useMemo(() => (cfFc?.success && cfFc.data ? cashForecastByBucket(dashCashForecast(cfFc.data), gran) : {}), [cfFc, gran]);
  const bsFcB = useMemo(
    () => (bsFc?.success && bsFc.data && bsOpen?.success && Array.isArray(bsOpen.data?.balanceSheet) ? bsForecastByBucket(dashBsForecast(bsFc.data, bsOpen.data.balanceSheet), gran) : {}),
    [bsFc, bsOpen, gran],
  );
  // The cost trend sheet lists the months that have happened (up to the last six).
  const trendRows = quarter ? periods : dashPeriods(d.monthRows, { span: 12, granularity: "month", explicit: false }).slice(-6);
  const q = last && /^\d{4}-\d{2}$/.test(last.key) ? `?period=${last.key}` : "";

  return (
    <>
      {updating ? (
        <div role="status" aria-live="polite" data-testid="m-dash-updating" style={{ fontSize: 11.5, color: F.muted, textAlign: "right", marginTop: -4 }}>Updating…</div>
      ) : null}
      <FinFresh url={d.url} resp={resp} error={error} />
      {loading && !resp ? (
        <FinSkel n={4} h={160} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the dashboard." s={resp?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : !last ? (
        <FinState icon={LayoutDashboard} bg={F.cream} c={F.gold} t="No months to show" s="The dashboard has no period with figures yet." />
      ) : (
        <>
          {last.partial ? <FinBanner tone="info" icon={Clock} t={`${monthName(last)} so far.`} s="Figures for a running period will change." /> : null}
          <GlanceCards month={last} tag={monthName(last)} onLine={setLine} onCash={() => navigate(`/m/finance/cashflow${q}`)} />
          <IncomeCard months={periods} sel={sel} onSel={setPick} line={line} setLine={setLine} quarter={quarter} actual={actual} forecast={forecast} gap={gap} />
          {showProdSalary && <SalaryCard title="Production Salary" months={periods} sel={sel} depts={split.prod} production test="dash-sal-prod" />}
          {split.non.length > 0 && <SalaryCard title="Non-Production Salary" months={periods} sel={sel} depts={split.non} production={false} test="dash-sal-non" />}
          {showCostStructure && <CostStructureCard month={last} rows={trendRows} sub={monthName(last)} onTrend={(mat, meas, ln) => navigate(`/m/finance/materialtrend?meas=${meas}&line=${ln}${mat ? `&mat=${encodeURIComponent(mat)}` : ""}${q ? `&period=${last.key}` : ""}`)} />}
          {cfFc?.builtAt ? <div data-testid="m-dash-fc-at" style={{ fontSize: 11.5, color: F.muted, textAlign: "right", padding: "0 4px" }}>Forecast computed {reportStamp(cfFc.builtAt)}</div> : null}
          <CashFlowCard month={last} forecast={cashFc[last.key] ?? null} onOpen={() => navigate(`/m/finance/cashflow${q}`)} />
          <BalanceSheetCard month={last} forecast={bsFcB[last.key] ?? null} onOpen={() => navigate(`/m/finance/bs${q}`)} />
          <RatiosCard month={last} />
        </>
      )}
    </>
  );
}
