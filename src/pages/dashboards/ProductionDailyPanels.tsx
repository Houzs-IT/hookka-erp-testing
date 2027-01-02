import { useTodayMY } from "@/lib/use-today";
import { NUMBERS_NOT_LOADED } from "@/lib/load-failures";
import { deptName } from "./ops-floor-lib";
import { useSeriesToggle } from "./use-series-toggle";
import { memo, useMemo, useState } from "react";
import { Area, BarChart, Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer, ReferenceLine } from "recharts";
import { useCachedJson } from "@/lib/cached-fetch";
import { OPERATIONS_FEED_URL } from "@/lib/dashboard-feed-urls";
import { useRevalidateOnShow } from "./keep-alive";
import { formatCurrency } from "@/lib/utils";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Tabs } from "@/components/ui/tabs";
import {
  TAUPE, MUTED, BORDER, GREEN, AMBER, RED, CHART_GOLD, fmtN, fmtRMAxis, inPeriod, inFocus, efficiencyPair,
  dayLabel, periodLabel, type Period, CC_TICK, CC_AXIS_LINE } from "./dashboard-shared-lib";
import { Kpi } from "./dashboard-shared";
import { HelperOverallLine } from "./HelperOverallLine";
import type { EmployeeSlice } from "./EmployeesInsights";

// The day-by-day production panels, mounted by the tab that owns each one:
//   plan      Operations > Plan vs Actual   (definitions are in the card
//             subtitles and mirrored in src/api/lib/dashboard-daily-slice.ts)
//   revenue   Operations > Revenue & Cost   (value of orders whose upholstery finished per day)
//   DeptEfficiencyCard   Employees > Efficiency
// Everything reads the same cached GET /api/dashboard/prototype feed. The
// slice is optional: a 60s-cached payload from before it existed has no such
// key and must render an explanation, not crash. `lim` is the feed's key for
// the daily slice (backend name, not shown anywhere).
type DailySlice = {
  orders: {
    byDay: { date: string; planOrders: number; planUnits: number; actualOrders: number; actualUnits: number }[];
    withoutTarget: number;
    completedTotal: number;
  };
  stages: { byDay: { date: string; dept: string; plan: number; actual: number }[]; cardsWithoutDue: number };
  revenue: {
    byDay: { date: string; orders: number; unpricedOrders: number; revenueSen: number }[];
    unpricedOrders: number;
  } | null;
  revenueError?: string;
};
type Feed = {
  success?: boolean;
  availability?: { lim?: { live: boolean; reason?: string } };
  lim?: DailySlice | null;
};

const TOOLTIP = { background: "#FFFFFF", border: `1px solid ${BORDER}`, borderRadius: 8, fontSize: 12 };
const hrs = (min: number) => `${(min / 60).toLocaleString("en-MY", { maximumFractionDigits: 1 })}h`;
const CHART_WRAP = "select-none [&_*]:outline-none [&_.recharts-wrapper]:outline-none";

// Monthly/range -> one bar per day; YTD -> one bar per month (OperationsView's rule).
function bucket<T extends { date: string }>(rows: T[], p: Period, add: (a: T, b: T) => T) {
  if (p.mode !== "ytd") return rows.map((r) => ({ ...r, key: r.date.slice(5), iso: r.date }));
  const m = new Map<string, T & { key: string; iso: string }>();
  for (const r of rows) {
    const key = r.date.slice(0, 7);
    const cur = m.get(key);
    m.set(key, cur ? { ...add(cur, r), key, iso: key } : { ...r, key, iso: key });
  }
  return [...m.values()];
}

const th = (label: string, right: boolean) => (
  <th key={label} className={`px-4 py-2 font-semibold uppercase text-[10.5px] tracking-wide text-[#6B7280] whitespace-nowrap ${right ? "text-right" : "text-left"}`}>{label}</th>
);

// ---- Efficiency: per-department breakdown for one day ---------------------
// Same maths as DepartmentsView (performance.byDay[].workers joined to the
// worker's department): production ÷ working minutes.
export function DeptEfficiencyCard({ employee, period, target }: { employee: EmployeeSlice; period: Period; target: number }) {
  // The focused day, else the latest day inside the period that has clocked hours.
  const { day, isLatest, rows } = useMemo(() => {
    const days = employee.performance.byDay.filter((d) => d.workingMinutes > 0);
    const latest = days.filter((d) => inPeriod(period, d.date)).reduce((m, d) => (d.date > m ? d.date : m), "");
    const day = period.day ?? latest;
    const deptOf = new Map(employee.workers.map((w) => [w.id, w.dept]));
    const m = new Map<string, { dept: string; people: Set<string>; working: number; prod: number; hw: number; hp: number }>();
    for (const d of employee.performance.byDay) {
      if (d.date !== day) continue;
      for (const x of d.workers ?? []) {
        const k = deptOf.get(x.workerId) || "(no dept)";
        let e = m.get(k);
        if (!e) m.set(k, (e = { dept: k, people: new Set(), working: 0, prod: 0, hw: 0, hp: 0 }));
        e.people.add(x.workerId);
        e.working += x.workingMinutes;
        e.prod += x.productionMinutes;
        // Helpers / 杂工: in the hours, out of production efficiency.
        if (x.isHelper) { e.hw += x.workingMinutes; e.hp += x.productionMinutes; }
      }
    }
    return {
      day, isLatest: !period.day,
      rows: [...m.values()].sort((a, b) => a.dept.localeCompare(b.dept)),
    };
  }, [employee, period]);
  const total = rows.reduce((a, r) => ({ w: a.w + r.working, p: a.p + r.prod, hw: a.hw + r.hw, hp: a.hp + r.hp, n: a.n + r.people.size }), { w: 0, p: 0, hw: 0, hp: 0, n: 0 });
  // Production efficiency (helpers left out) + the Overall line where helpers
  // clocked time (owner 2026-11-11).
  const cell = (w: number, p: number, hw: number, hp: number) => {
    const pair = efficiencyPair([{ workingMinutes: w, productionMinutes: p, helperWorkingMinutes: hw, helperProductionMinutes: hp }]);
    const v = pair.pct;
    return (
      <>
        <span className="font-semibold" style={{ color: v == null ? MUTED : v >= target ? GREEN : AMBER }}>{v == null ? "—" : `${v.toFixed(1)}%`}</span>
        <HelperOverallLine overallPct={pair.overallPct} helperMinutes={pair.helperMinutes} className="font-sans" />
      </>
    );
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle>Daily efficiency by department</CardTitle>
        <p className="text-xs text-[#6B7280]">
          {day ? `${dayLabel(day)}${isLatest ? " (latest day with clocked hours in the period)" : ""}` : "No clocked hours in this period"}
          {" "}· efficiency = production hours ÷ hours clocked, against the {target}% target
        </p>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <thead>
              <tr className="border-t border-b border-[#E2DDD8]">
                {th("Department", false)}{th("People", true)}{th("Hours worked", true)}{th("Earned time", true)}{th("Efficiency", true)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.dept} className="border-b border-[#E2DDD8]">
                  <td className="px-4 py-2.5 font-medium text-[#1F1D1B]">{deptName(r.dept)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{fmtN(r.people.size)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{hrs(r.working)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{hrs(r.prod)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{cell(r.working, r.prod, r.hw, r.hp)}</td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr><td colSpan={5} className="px-4 py-6 text-center text-[#6B7280]">No per-worker hours for this day.</td></tr>
              )}
            </tbody>
            {rows.length > 0 && (
              <tfoot>
                <tr className="border-t-2 border-[#E2DDD8] font-semibold">
                  <td className="px-4 py-2.5">Factory</td>
                  <td className="px-4 py-2.5 text-right font-mono">{fmtN(total.n)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{hrs(total.w)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{hrs(total.p)}</td>
                  <td className="px-4 py-2.5 text-right font-mono">{cell(total.w, total.p, total.hw, total.hp)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

function ProductionDailyPanelsImpl({
  period, sub, onPeriodChange,
}: { period: Period; sub: "plan" | "revenue"; onPeriodChange: (p: Period) => void }) {
  const { data, loading, error, refresh } = useCachedJson<Feed>(OPERATIONS_FEED_URL, 300, { retryStale: true });
  // A kept-alive tab shown again with nothing good retries, as a remount did.
  useRevalidateOnShow(!data || !!error, refresh);
  const [metric, setMetric] = useState<"units" | "orders">("units");
  const tPlan = useSeriesToggle();
  const tCum = useSeriesToggle();

  const lim = data?.lim ?? null;

  // Click a bar: a month in YTD opens that month, a day anywhere else is
  // highlighted (period.day) — the same rule OperationsView uses.
  const pick = (rows: { date: string; iso: string }[]) => (e: { activeLabel?: unknown } | null) => {
    const hit = rows.find((d) => d.date === e?.activeLabel);
    if (!hit) return;
    if (period.mode === "ytd") onPeriodChange({ mode: "monthly", month: hit.iso });
    else onPeriodChange({ ...period, day: period.day === hit.iso ? undefined : hit.iso });
  };
  const dayLine = period.day && period.mode !== "ytd" ? period.day.slice(5) : null;

  // ---- Plan vs Actual -------------------------------------------------------
  const planChart = useMemo(
    () =>
      bucket((lim?.orders.byDay ?? []).filter((d) => inPeriod(period, d.date)), period, (a, b) => ({
        ...a, planOrders: a.planOrders + b.planOrders, planUnits: a.planUnits + b.planUnits,
        actualOrders: a.actualOrders + b.actualOrders, actualUnits: a.actualUnits + b.actualUnits,
      })).map((d) => ({
        iso: d.iso, date: d.key,
        Plan: metric === "units" ? d.planUnits : d.planOrders,
        Actual: metric === "units" ? d.actualUnits : d.actualOrders,
      })),
    [lim, period, metric],
  );
  // Cumulative (owner 2026-10-17: the daily bars were hard to read): how many
  // orders were due BY each day vs how many were finished by then. The gap
  // between the two lines is how far behind plan the floor is.
  const todayIso = useTodayMY();
  const planCum = useMemo(() => {
    const out: { iso: string; date: string; "Due (cumulative)": number; "Completed (cumulative)": number | null }[] = [];
    let p = 0;
    let a = 0;
    for (const d of planChart) {
      p += d.Plan;
      a += d.Actual;
      out.push({ iso: d.iso, date: d.date, "Due (cumulative)": p, "Completed (cumulative)": d.iso > todayIso ? null : a });
    }
    return out;
  }, [planChart, todayIso]);
  const dueToDate = [...planCum].reverse().find((r) => r.iso <= todayIso)?.["Due (cumulative)"] ?? 0;
  const doneToDate = [...planCum].reverse().find((r) => r["Completed (cumulative)"] != null)?.["Completed (cumulative)"] ?? 0;
  const dueTotal = planCum[planCum.length - 1]?.["Due (cumulative)"] ?? 0;
  const [planView, setPlanView] = useState<"cumulative" | "daily">("cumulative");
  const planTotals = useMemo(() => {
    const rows = (lim?.orders.byDay ?? []).filter((d) => inFocus(period, d.date));
    return rows.reduce(
      (a, d) => ({ po: a.po + d.planOrders, pu: a.pu + d.planUnits, ao: a.ao + d.actualOrders, au: a.au + d.actualUnits }),
      { po: 0, pu: 0, ao: 0, au: 0 },
    );
  }, [lim, period]);
  const stageRows = useMemo(() => {
    const m = new Map<string, { dept: string; plan: number; actual: number }>();
    for (const r of lim?.stages.byDay ?? []) {
      if (!inFocus(period, r.date)) continue;
      const e = m.get(r.dept) ?? { dept: r.dept, plan: 0, actual: 0 };
      // Plan counts only cards due BY TODAY — a card due next week is not
      // late yet (it made every department look behind).
      if (r.date <= todayIso) e.plan += r.plan;
      e.actual += r.actual;
      m.set(r.dept, e);
    }
    return [...m.values()].sort((a, b) => a.dept.localeCompare(b.dept));
  }, [lim, period, todayIso]);

  // ---- Production revenue ---------------------------------------------------
  const revChart = useMemo(
    () =>
      bucket((lim?.revenue?.byDay ?? []).filter((d) => inPeriod(period, d.date)), period, (a, b) => ({
        ...a, orders: a.orders + b.orders, unpricedOrders: a.unpricedOrders + b.unpricedOrders, revenueSen: a.revenueSen + b.revenueSen,
      })).map((d) => ({ iso: d.iso, date: d.key, sen: d.revenueSen, Revenue: d.revenueSen / 100 })),
    [lim, period],
  );
  const revTotals = useMemo(() => {
    const rows = (lim?.revenue?.byDay ?? []).filter((d) => inFocus(period, d.date));
    return rows.reduce(
      (a, d) => ({ sen: a.sen + d.revenueSen, orders: a.orders + d.orders, unpriced: a.unpriced + d.unpricedOrders }),
      { sen: 0, orders: 0, unpriced: 0 },
    );
  }, [lim, period]);

  // Stale-while-revalidate: skeleton only when truly empty — a cached copy paints.
  if (!data && loading) return <div className="py-16 text-center text-sm text-[#6B7280]">Loading…</div>;
  if (error || !data?.success) {
    return (
      <Card className="border-[#F0D9AE] bg-[#FDF3E4]">
        <CardContent className="p-3 text-sm text-[#B5701A]">Couldn't load daily production: {error ?? "unknown error"}</CardContent>
      </Card>
    );
  }

  const missingSlice = (what: string) => (
    <Card className="border-[#F0D9AE] bg-[#FDF3E4]">
      <CardContent className="p-3 text-sm text-[#B5701A]">
        {what}: {NUMBERS_NOT_LOADED}
      </CardContent>
    </Card>
  );

  const variance = (plan: number, actual: number) => {
    const v = actual - plan;
    return (
      <span className="font-semibold" style={{ color: v >= 0 ? GREEN : RED }}>{v > 0 ? `+${fmtN(v)}` : fmtN(v)}</span>
    );
  };
  const barChart = (
    rows: { iso: string; date: string }[],
    body: React.ReactNode,
    yWidth = 36,
    fmt?: (v: number) => string,
  ) => (
    <div className={CHART_WRAP} style={{ width: "100%", height: 260 }}>
      {rows.length === 0 ? (
        <div className="flex items-center justify-center h-full text-xs text-[#6B7280]">Nothing recorded in this period.</div>
      ) : (
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={rows} margin={{ top: 6, right: 6, bottom: 0, left: 0 }} style={{ cursor: "pointer" }} onClick={pick(rows)}>
            <XAxis dataKey="date" tick={CC_TICK} axisLine={CC_AXIS_LINE} tickLine={false} />
            <YAxis tick={CC_TICK} axisLine={false} tickLine={false} width={yWidth} allowDecimals={false} tickFormatter={fmt} />
            {/* A money chart (fmt given) prints its tooltip to the sen, like every
                revenue figure (owner 2026-11-20). */}
            <Tooltip
              cursor={{ fill: "#F0ECE9" }}
              contentStyle={TOOLTIP}
              formatter={fmt ? (v) => formatCurrency(Math.round(Number(v) * 100)) : undefined}
            />
            {dayLine && <ReferenceLine x={dayLine} stroke={AMBER} strokeWidth={2} />}
            {body}
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
  const unit = period.mode === "ytd" ? "month" : "day";
  const sameUnits = planTotals.pu === planTotals.po && planTotals.au === planTotals.ao;

  return (
    <>
      {sub === "plan" && (!lim ? missingSlice("Plan vs Actual") : (
        <>

          {/* One row (owner 2026-10-17: "combine 成一排, 占用空间太大"): the
              chart and the per-department table side by side. */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-5 items-stretch">
          <Card className="xl:col-span-3">
            <CardHeader className="pb-2 flex flex-row items-start justify-between gap-3 flex-wrap">
              <div>
                <CardTitle>Are we keeping up with the plan? · {periodLabel(period)}</CardTitle>
                <p className="mt-0.5 text-xs text-[#9CA3AF]">
                  {planView === "cumulative"
                    ? "Running totals: orders due by each day (target date) vs orders finished by then — the gap is how far behind plan we are"
                    : `Orders due each ${unit} vs finished that ${unit}`}
                  {sameUnits ? " · one production order = one piece" : metric === "units" ? " · units = pieces" : " · orders = production orders"}
                </p>
              </div>
              <div className="flex items-center gap-4 text-right">
                {(planView === "cumulative" && unit === "day"
                  ? [
                      ["Due by today", fmtN(dueToDate), "#1F1D1B"],
                      ["Finished", fmtN(doneToDate), "#4F7C3A"],
                      [doneToDate >= dueToDate ? "Ahead" : "Behind", fmtN(Math.abs(doneToDate - dueToDate)), doneToDate >= dueToDate ? "#4F7C3A" : "#9A3A2D"],
                      ["Still due this month", fmtN(Math.max(0, dueTotal - dueToDate)), "#6B7280"],
                    ]
                  : [
                      ["Planned", fmtN(metric === "units" ? planTotals.pu : planTotals.po), "#1F1D1B"],
                      ["Completed", fmtN(metric === "units" ? planTotals.au : planTotals.ao), "#4F7C3A"],
                      ["Variance", (() => { const v = metric === "units" ? planTotals.au - planTotals.pu : planTotals.ao - planTotals.po; return `${v > 0 ? "+" : ""}${fmtN(v)}`; })(), (metric === "units" ? planTotals.au >= planTotals.pu : planTotals.ao >= planTotals.po) ? "#4F7C3A" : "#9A3A2D"],
                    ]
                ).map(([l, v, c]) => (
                  <div key={l}>
                    <p className="text-[10.5px] uppercase tracking-wide text-[#9CA3AF]">{l}</p>
                    <p className="text-lg font-bold tabular-nums" style={{ color: c }}>{v}</p>
                  </div>
                ))}
                <Tabs tabs={[{ key: "cumulative", label: "Running total" }, { key: "daily", label: "Per day" }]} value={planView} onChange={setPlanView} variant="pill" scrollable />
                {!sameUnits && <Tabs tabs={[{ key: "units", label: "Units" }, { key: "orders", label: "Orders" }]} value={metric} onChange={setMetric} variant="pill" scrollable />}
              </div>
            </CardHeader>
            <CardContent>
              {planView === "daily" ? barChart(planChart, (
                <>
                  <Legend {...tPlan.legend} />
                  <Bar dataKey="Plan" hide={tPlan.hide("Plan")} fill={CHART_GOLD} radius={[3, 3, 0, 0]} />
                  <Bar dataKey="Actual" hide={tPlan.hide("Actual")} fill={TAUPE} radius={[3, 3, 0, 0]} />
                </>
              )) : (
                <div className={CHART_WRAP} style={{ width: "100%", height: 260 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <ComposedChart data={planCum} margin={{ top: 6, right: 6, bottom: 0, left: 0 }}>
                      <CartesianGrid vertical={false} stroke="#F0ECE6" />
                      <XAxis dataKey="date" tick={CC_TICK} axisLine={CC_AXIS_LINE} tickLine={false} interval="preserveStartEnd" minTickGap={12} />
                      <YAxis tick={CC_TICK} axisLine={false} tickLine={false} width={40} allowDecimals={false} />
                      <Tooltip contentStyle={TOOLTIP} />
                      <Legend {...tCum.legend} />
                      <Area type="monotone" dataKey="Due (cumulative)" hide={tCum.hide("Due (cumulative)")} stroke={CHART_GOLD} strokeWidth={2} fill={CHART_GOLD} fillOpacity={0.15} isAnimationActive={false} />
                      <Line type="monotone" dataKey="Completed (cumulative)" hide={tCum.hide("Completed (cumulative)")} stroke={TAUPE} strokeWidth={2.5} dot={false} connectNulls={false} isAnimationActive={false} />
                      {unit === "day" && <ReferenceLine x={todayIso.slice(5)} stroke="#9CA3AF" strokeDasharray="3 3" label={{ value: "today", position: "insideTopLeft", fill: "#9CA3AF", fontSize: 10 }} />}
                    </ComposedChart>
                  </ResponsiveContainer>
                </div>
              )}
              <p className="mt-2 text-[11px] text-[#9CA3AF]">
                Click a bar to focus that {unit === "month" ? "month" : "day"} · cancelled orders excluded · {fmtN(lim.orders.withoutTarget)} orders have no target date.
              </p>
            </CardContent>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader className="pb-2">
              <CardTitle>By department · {period.day ? dayLabel(period.day) : periodLabel(period)}</CardTitle>
              <p className="mt-0.5 text-xs text-[#9CA3AF]">Job cards (one card = one stage of one order) · Plan = due by today · Actual = done</p>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-[12.5px]">
                  <thead><tr className="border-t border-b border-[#E2DDD8]">{th("Department", false)}{th("Plan", true)}{th("Actual", true)}{th("Variance", true)}</tr></thead>
                  <tbody>
                    {stageRows.map((r) => (
                      <tr key={r.dept} className="border-b border-[#F0ECE6]">
                        <td className="px-4 py-2 font-medium text-[#1F1D1B]">{deptName(r.dept)}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{fmtN(r.plan)}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{fmtN(r.actual)}</td>
                        <td className="px-4 py-2 text-right tabular-nums">{variance(r.plan, r.actual)}</td>
                      </tr>
                    ))}
                    {stageRows.length === 0 && <tr><td colSpan={4} className="px-4 py-6 text-center text-[#6B7280]">No stage plan or completion in this window.</td></tr>}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
          </div>
        </>
      ))}

      {sub === "revenue" && (!lim ? missingSlice("Production revenue") : !lim.revenue ? (
        <Card className="border-[#F0D9AE] bg-[#FDF3E4]">
          <CardContent className="p-3 text-sm text-[#B5701A]">Production revenue isn't available: order values could not be loaded ({lim.revenueError ?? "unknown error"}).</CardContent>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-2 xl:grid-cols-3 gap-3">
            <Kpi label="Production revenue" value={formatCurrency(revTotals.sen)} sub={period.day ? dayLabel(period.day) : periodLabel(period)} valueColorClass="text-[#3E6570]" valueSizeClass="text-xl" />
            <Kpi label="Orders upholstered" value={fmtN(revTotals.orders)} />
            <Kpi label="Completed with no price" value={fmtN(revTotals.unpriced)} sub="value could not be resolved (counted as RM 0)" valueColorClass={revTotals.unpriced ? "text-[#9C6F1E]" : undefined} />
          </div>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle>Production revenue · by {unit}</CardTitle>
              <p className="text-xs text-[#6B7280] max-w-3xl">
                {periodLabel(period)}. Value of production orders whose <b>last upholstery job card</b> completed on the {unit}: order
                quantity × its sales-order line price (consignment line, then product list price, as fallbacks). Sofa, bedframe and
                accessory only — the same figure as the Production line on the main Dashboard. Not invoiced or delivered revenue.
              </p>
            </CardHeader>
            <CardContent>
              {barChart(revChart, (
                <Bar dataKey="Revenue" fill={TAUPE} radius={[3, 3, 0, 0]} />
              ), 48, fmtRMAxis)}
              <p className="mt-2 text-[11px] text-[#6B7280]">Click a bar to focus that {unit === "month" ? "month" : "day"}.</p>
            </CardContent>
          </Card>
        </>
      ))}

    </>
  );
}

// Memoised (dashboard memo pass, 2026-12-26): pure render-skip when props are
// unchanged — no visual or behavioural change.
export const ProductionDailyPanels = memo(ProductionDailyPanelsImpl);
