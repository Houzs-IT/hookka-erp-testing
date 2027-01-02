import { memo, useMemo, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useTodayMY } from "@/lib/use-today";
import { useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { formatCurrency } from "@/lib/utils";
import { dropIdleSundays } from "@/lib/idle-sundays";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useProductionRevenue } from "./use-production-revenue";
import { useLabourCost } from "./use-labour-cost";
import { useSeriesToggle } from "./use-series-toggle";
import { DashModal } from "./DashModal";
import { CC_AXIS_LINE, CC_TICK, fmtRMAxis, inPeriod, monthLabel, shiftMonth, ymd, type Period } from "./dashboard-shared-lib";

// ---------------------------------------------------------------------------
// Costing (owner 2026-10-17): "目前的 costing 对比上个月的 costing", every RM
// with its % of production revenue beside it, and a trend of that % per day
// (per month on a year view).
//
//   Production revenue — the Upholstery row of Department Revenue (an order's
//     value on the day its Upholstery cards complete), the same number the
//     Command Center and Employees use.
//   Materials — PURCHASES ONLY (owner 2026-12-31: this card is for "up to
//     date, how much did raw material and labour cost this month"; no stock,
//     no stock take, no estimate): supplier invoices by invoice date,
//     cancelled out: Purchasing's "Invoiced spend" less equipment and
//     maintenance (owner 2027-01-01). Until 2026-12-31 it was the P&L's opening + purchases − closing, and the running
//     month was estimated at the last finished month's rate, so the card, its
//     own popup and Purchasing showed three different numbers for one month.
//   Labour — logged working hours at the Labor Cost rate (payroll only).
//   Cost % = (purchases + labour) ÷ production revenue. Invoices arrive in
//     lumps, so the per-day line is the month TO DATE, not that day alone; its
//     last point is the month's own cost %.
//
// The current month is to date, so its RM is not comparable to a whole month —
// the % is, which is why every RM carries one.
// ---------------------------------------------------------------------------

type CostStructure = { data?: { cols?: string[]; groups?: { group?: string; description?: string; months?: ({ opening?: number; purchase?: number; closing?: number } | null)[] }[] } };
type Pi = { invoiceDate: string | null; amountSen: number | string | null; taxSen?: number | string | null; notMaterialSen?: number | null; status: string };
type Bucket = { revenue: number; material: number; labour: number; direct: number; nonProd: number };

const ZERO: Bucket = { revenue: 0, material: 0, labour: 0, direct: 0, nonProd: 0 };
const INK = "#6B5C32";
const TEAL = "#3E6570";
const GOLD = "#C9A24B";

const pctOf = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : null);
const pctTxt = (v: number | null) => (v == null ? "—" : `${v.toFixed(1)}%`);
const rm = (sen: number) => formatCurrency(Math.round(sen));

function addTo(m: Map<string, Bucket>, key: string, k: keyof Bucket, v: number) {
  const b = m.get(key) ?? { ...ZERO };
  b[k] += v;
  m.set(key, b);
}

function CostingPanelImpl({ period, onPeriodChange }: { period: Period; onPeriodChange: (p: Period) => void }) {
  const { hasPermission } = usePermissions();
  const canLabour = hasPermission("payroll", "read");
  const today = useTodayMY();
  const ytd = period.mode === "ytd";
  const focusMonth = period.mode === "range" ? (period.to ?? today).slice(0, 7) : period.month;
  // Months the summary and the trend need: the focus month, the three before
  // it (last month + the 3-month average), and on a year view every month of it.
  const months = useMemo(() => {
    const set = new Set<string>();
    for (let i = 0; i <= 3; i++) set.add(shiftMonth(focusMonth, -i));
    if (ytd) for (let m = 1; m <= 12; m++) set.add(`${focusMonth.slice(0, 4)}-${String(m).padStart(2, "0")}`);
    return [...set].filter((m) => m <= today.slice(0, 7)).sort();
  }, [focusMonth, ytd, today]);
  const from = `${months[0]}-01`;
  const lastMonth = months[months.length - 1];
  const to = ymd(new Date(Number(lastMonth.slice(0, 4)), Number(lastMonth.slice(5, 7)), 0)) < today ? ymd(new Date(Number(lastMonth.slice(0, 4)), Number(lastMonth.slice(5, 7)), 0)) : today;

  const prodRev = useProductionRevenue(months);
  const revByDay = prodRev?.byDay ?? null;
  const { byWorkerDay, months: labourMonths, ready: labourReady } = useLabourCost(from, to, canLabour);
  // Slim projection — this panel only sums amountSen per invoice day for the
  // "Purchases" reference line, so the full invoice list (remarks, FX, GRN
  // refs…) is dead weight on every dashboard open. Same URL as the
  // Purchasing panel so the two share ONE cached request per view.
  const { data: piResp } = useCachedJson<{ data?: Pi[] }>("/api/purchase-invoices?slim=1");
  // Everything per day, then rolled up per month.
  const byDay = useMemo(() => {
    const m = new Map<string, Bucket>();
    for (const [d, v] of revByDay ?? []) if (d >= from && d <= to) addTo(m, d, "revenue", v.total);
    // Direct vs non-production at each month's own ratio (LabourMonth).
    const directShare = new Map(labourMonths.map((lm) => [lm.ym, lm.totalSen > 0 ? lm.split.directSen / lm.totalSen : 1]));
    for (const [k, v] of byWorkerDay) {
      const d = k.slice(k.indexOf("|") + 1);
      const r = directShare.get(d.slice(0, 7)) ?? 1;
      addTo(m, d, "labour", v);
      addTo(m, d, "direct", v * r);
      addTo(m, d, "nonProd", v * (1 - r));
    }
    for (const p of piResp?.data ?? []) {
      const d = String(p.invoiceDate ?? "").slice(0, 10);
      if (p.status === "CANCELLED" || d < from || d > to) continue;
      addTo(m, d, "material", (Number(p.amountSen) || 0) - (p.notMaterialSen ?? 0));
    }
    return m;
  }, [revByDay, byWorkerDay, labourMonths, piResp, from, to]);
  const byMonth = useMemo(() => {
    const m = new Map<string, Bucket>();
    for (const [d, b] of byDay) for (const k of Object.keys(b) as (keyof Bucket)[]) addTo(m, d.slice(0, 7), k, b[k]);
    return m;
  }, [byDay]);

  const loading = revByDay == null || (canLabour && !labourReady);
  // Materials, total and cost % show "…" until the invoices land.
  const piReady = !!piResp;
  const cost = (b: Bucket) => b.material + (canLabour ? b.labour : 0);

  // Summary columns: [the day], the focus month, last month, the 3 months before.
  const prev = shiftMonth(focusMonth, -1);
  const three = [1, 2, 3].map((i) => byMonth.get(shiftMonth(focusMonth, -i)) ?? ZERO);
  const threeSum = three.reduce<Bucket>((a, b) => ({ revenue: a.revenue + b.revenue, material: a.material + b.material, labour: a.labour + b.labour, direct: a.direct + b.direct, nonProd: a.nonProd + b.nonProd }), { ...ZERO });
  const isCurrent = focusMonth === today.slice(0, 7);
  const cols: { label: string; sub: string; b: Bucket; avg?: boolean; ym?: string }[] = [
    ...(period.day ? [{ label: period.day.slice(5).replace("-", "/"), sub: "the selected day", b: byDay.get(period.day) ?? ZERO }] : []),
    { label: monthLabel(focusMonth), sub: isCurrent ? "to date · live" : "whole month", b: byMonth.get(focusMonth) ?? ZERO, ym: focusMonth },
    { label: monthLabel(prev), sub: "last month", b: byMonth.get(prev) ?? ZERO, ym: prev },
    { label: "3-month avg", sub: `${monthLabel(shiftMonth(focusMonth, -3))} – ${monthLabel(prev)}`, b: { revenue: threeSum.revenue / 3, material: threeSum.material / 3, labour: threeSum.labour / 3, direct: threeSum.direct / 3, nonProd: threeSum.nonProd / 3 }, avg: true },
  ];
  const head = cols[period.day ? 1 : 0];
  const headPct = pctOf(cost(head.b), head.b.revenue);
  const prevPct = pctOf(cost(cols[period.day ? 2 : 1].b), cols[period.day ? 2 : 1].b.revenue);

  // Cost % of the month up to and including each day.
  const toDatePct = useMemo(() => {
    const out = new Map<string, number | null>();
    let ym = "";
    let sum = { ...ZERO };
    for (const [d, b] of [...byDay.entries()].sort(([a], [z]) => a.localeCompare(z))) {
      if (d.slice(0, 7) !== ym) { ym = d.slice(0, 7); sum = { ...ZERO }; }
      sum.revenue += b.revenue;
      sum.material += b.material;
      sum.labour += b.labour;
      out.set(d, pctOf(cost(sum), sum.revenue));
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byDay, canLabour]);

  // Trend: one point per day (per month on a year view), idle Sundays out.
  const t = useSeriesToggle();
  const trend = useMemo(() => {
    if (ytd) {
      return months
        .filter((m) => m.slice(0, 4) === focusMonth.slice(0, 4))
        .map((m) => {
          const b = byMonth.get(m) ?? ZERO;
          return { key: m, label: monthLabel(m), Revenue: b.revenue / 100, Materials: b.material / 100, Direct: canLabour ? b.direct / 100 : 0, NonProd: canLabour ? b.nonProd / 100 : 0, "Cost %": pctOf(cost(b), b.revenue), revenue: b.revenue };
        });
    }
    const days = [...byDay.keys()].filter((d) => inPeriod(period, d)).sort();
    return dropIdleSundays(
      days.map((d) => ({ d, b: byDay.get(d)! })),
      (x) => x.d,
      (x) => [x.b.revenue, x.b.material, x.b.labour],
    ).map(({ d, b }) => ({ key: d, label: d.slice(5), Revenue: b.revenue / 100, Materials: b.material / 100, Direct: canLabour ? b.direct / 100 : 0, NonProd: canLabour ? b.nonProd / 100 : 0, "Cost %": toDatePct.get(d) ?? null, revenue: b.revenue }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ytd, months, byMonth, byDay, toDatePct, period, focusMonth, canLabour]);
  const pick = (e: { activeLabel?: unknown } | null) => {
    const hit = trend.find((r) => r.label === e?.activeLabel);
    if (!hit) return;
    if (ytd) onPeriodChange({ mode: "monthly", month: hit.key });
    else onPeriodChange({ ...period, day: period.day === hit.key ? undefined : hit.key });
  };

  // Layer 2: a month header opens that month day by day; the materials cell
  // opens the month's purchases per P&L purchase account.
  const [drill, setDrill] = useState<{ kind: "month" | "materials"; ym: string } | null>(null);
  // Only the popup needs the P&L (~4s cold), so it is read when one opens. A
  // month before this financial year is in the previous year's columns.
  const matYm = drill?.kind === "materials" ? drill.ym : null;
  const { data: csNow } = useCachedJson<CostStructure>(matYm ? "/api/accounting/cost-structure" : null);
  const firstFyCol = csNow?.data?.cols?.[0] ?? "";
  const needPrevFy = !!matYm && !!firstFyCol && matYm < firstFyCol;
  const { data: csPrev } = useCachedJson<CostStructure>(needPrevFy ? `/api/accounting/cost-structure?fy=${Number(firstFyCol.slice(0, 4)) - 1}` : null);
  const pnlReady = !!csNow && (!needPrevFy || !!csPrev);
  const matLines = useMemo(() => {
    if (!matYm) return [];
    const out: { code: string; name: string; purchase: number }[] = [];
    for (const cs of [csPrev, csNow]) {
      const i = (cs?.data?.cols ?? []).indexOf(matYm);
      if (i < 0) continue;
      for (const g of cs?.data?.groups ?? []) {
        const purchase = g.months?.[i]?.purchase ?? 0;
        if (purchase) out.push({ code: g.group ?? "", name: g.description ?? "", purchase });
      }
    }
    return out.sort((a, b) => b.purchase - a.purchase);
  }, [matYm, csNow, csPrev]);
  // The total is the card's own figure. What the material accounts do not
  // hold is SST, on its own line, and the rest (other invoice lines, an
  // invoice newer than the P&L snapshot) on one more, so the popup always adds up to the card.
  const matTotal = matYm ? (byMonth.get(matYm) ?? ZERO).material : 0;
  const inMatMonth = matYm ? (piResp?.data ?? []).filter((p) => {
    const d = String(p.invoiceDate ?? "").slice(0, 10);
    return p.status !== "CANCELLED" && d.slice(0, 7) === matYm && d <= to;
  }) : [];
  const matSst = inMatMonth.reduce((a, p) => a + (Number(p.taxSen) || 0), 0);
  const notMaterial = inMatMonth.reduce((a, p) => a + (p.notMaterialSen ?? 0), 0);
  const matOther = matTotal + notMaterial - matSst - matLines.reduce((a, r) => a + r.purchase, 0);
  const monthDays = useMemo(() => {
    if (!drill || drill.kind !== "month") return [];
    return [...byDay.entries()].filter(([d]) => d.startsWith(drill.ym)).sort(([a], [b]) => a.localeCompare(b));
  }, [drill, byDay]);
  // One month per ROW (owner 2026-10-18: the old months-as-columns table ran
  // off the card and clipped its row labels). Each cost cell is the amount
  // with its % of production revenue under it.
  const cell = (v: number | null, rev: number, opts: { pct?: boolean; muted?: boolean } = {}) => {
    const p = opts.pct && v != null && !Number.isNaN(v) ? pctOf(v, rev) : null;
    return (
      <>
        <div className={`whitespace-nowrap ${opts.muted ? "text-[#9CA3AF]" : "text-[#1F1D1B]"}`}>{v == null ? "payroll only" : Number.isNaN(v) ? "…" : rm(v)}</div>
        {opts.pct && <div className="text-[11px] text-[#9C8A5E]">{pctTxt(p)}</div>}
      </>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>Costing vs production revenue</CardTitle>
          <p className="mt-0.5 text-xs text-[#9CA3AF]">% = share of production revenue · materials purchased + direct labour + non-production labour = cost</p>
        </CardHeader>
        <CardContent>
          <div className="mb-3 flex items-end gap-4">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-[#9CA3AF]">Cost % · {head.label}</p>
              <p className="text-3xl font-bold tabular-nums" style={{ color: headPct != null && prevPct != null && headPct > prevPct ? "#9A3A2D" : "#4F7C3A" }}>{loading || !piReady ? "…" : pctTxt(headPct)}</p>
            </div>
            {!loading && piReady && headPct != null && prevPct != null && (
              <p className="pb-1 text-xs text-[#6B7280]">
                {headPct > prevPct ? "▲" : "▼"} {Math.abs(headPct - prevPct).toFixed(1)} pts vs last month ({pctTxt(prevPct)})
              </p>
            )}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead>
                <tr className="text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]">
                  <th className="py-1.5 pr-2 text-left font-semibold">Month</th>
                  <th className="py-1.5 pl-2 text-right font-semibold">Production revenue</th>
                  <th className="py-1.5 pl-2 text-right font-semibold">Materials purchased</th>
                  <th className="py-1.5 pl-2 text-right font-semibold">Direct labour</th>
                  <th className="py-1.5 pl-2 text-right font-semibold">Non-production</th>
                  <th className="py-1.5 pl-2 text-right font-semibold">Total cost</th>
                </tr>
              </thead>
              <tbody>
                {cols.map((c) => (
                  <tr key={c.label} className="border-b border-[#F0ECE6] align-top">
                    <td className={`py-2 pr-2 ${c.ym ? "cursor-pointer hover:text-[#6B5C32]" : ""}`} onClick={c.ym ? () => setDrill({ kind: "month", ym: c.ym! }) : undefined} title={c.ym ? "Click for each day" : undefined}>
                      <div className="whitespace-nowrap font-semibold text-[#1F1D1B]">{c.label}</div>
                      <div className="text-[10.5px] text-[#9CA3AF]">{c.sub}</div>
                    </td>
                    <td className="py-2 pl-2 text-right tabular-nums font-semibold">{cell(c.b.revenue, c.b.revenue)}</td>
                    <td className={`py-2 pl-2 text-right tabular-nums ${c.ym ? "cursor-pointer hover:bg-[#FAF8F4]" : ""}`} onClick={c.ym ? () => setDrill({ kind: "materials", ym: c.ym! }) : undefined} title={c.ym ? "Click for the purchase accounts" : undefined}>
                      {cell(piReady ? c.b.material : NaN, c.b.revenue, { pct: true })}
                    </td>
                    <td className="py-2 pl-2 text-right tabular-nums">{cell(canLabour ? c.b.direct : null, c.b.revenue, { pct: true })}</td>
                    <td className="py-2 pl-2 text-right tabular-nums">{cell(canLabour ? c.b.nonProd : null, c.b.revenue, { pct: true })}</td>
                    <td className="py-2 pl-2 text-right tabular-nums font-semibold">{cell(piReady ? cost(c.b) : NaN, c.b.revenue, { pct: true })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-[#9CA3AF]">
            Materials = supplier invoices by invoice date, SST included, without equipment and maintenance. It is what was bought, not what was used: stock and stock takes are not counted. Labour = payroll: gross pay plus employer EPF, SOCSO and EIS, outsource included; a month still running is labour to date.
            {!canLabour && " Labour needs payroll access, so cost here is materials only."}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>Cost trend · {ytd ? "by month" : "by day"}</CardTitle>
          <p className="mt-0.5 text-xs text-[#9CA3AF]">Each {ytd ? "month" : "day"}: production revenue (light) beside its cost (materials purchased + labour) · line = cost %{ytd ? "" : ", month to date"} · click a bar to focus it</p>
        </CardHeader>
        <CardContent>
          <div className="select-none [&_*]:outline-none" style={{ width: "100%", height: 280 }}>
            {loading ? (
              <div className="flex h-full items-center justify-center text-xs text-[#9CA3AF]">Loading…</div>
            ) : trend.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-[#9CA3AF]">Nothing in this period.</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={trend} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} onClick={pick} style={{ cursor: "pointer" }}>
                  <CartesianGrid vertical={false} stroke="#F0ECE6" />
                  <XAxis dataKey="label" tick={CC_TICK} axisLine={CC_AXIS_LINE} tickLine={false} interval="preserveStartEnd" minTickGap={10} />
                  <YAxis yAxisId="rm" tick={CC_TICK} axisLine={false} tickLine={false} width={40} tickFormatter={(v) => fmtRMAxis(Number(v))} />
                  <YAxis yAxisId="pct" orientation="right" tick={CC_TICK} axisLine={false} tickLine={false} width={40} tickFormatter={(v) => `${v}%`} />
                  <Tooltip
                    cursor={{ fill: "rgba(107,92,50,0.06)" }}
                    content={({ active, payload }) => {
                      const r = active ? (payload?.[0]?.payload as (typeof trend)[number] | undefined) : undefined;
                      if (!r) return null;
                      return (
                        <div className="rounded-lg border border-[#E2DDD8] bg-white px-3 py-2 text-xs shadow-md">
                          <p className="mb-1 font-semibold text-[#1F1D1B]">{r.key}</p>
                          <p>Production revenue: <b>{rm(r.revenue)}</b></p>
                          <p>Materials purchased: <b>{rm(r.Materials * 100)}</b></p>
                          {canLabour && <p>Direct labour: <b>{rm(r.Direct * 100)}</b></p>}
                          {canLabour && <p>Non-production labour: <b>{rm(r.NonProd * 100)}</b></p>}
                          <p className="mt-1" style={{ color: GOLD }}>Cost %{ytd ? "" : " (month to date)"}: <b>{pctTxt(r["Cost %"])}</b></p>
                        </div>
                      );
                    }}
                  />
                  <Legend {...t.legend} />
                  <Bar yAxisId="rm" dataKey="Revenue" hide={t.hide("Revenue")} fill="#E3DCD0" radius={[3, 3, 0, 0]} maxBarSize={18} isAnimationActive={false} />
                  <Bar yAxisId="rm" dataKey="Materials" hide={t.hide("Materials")} stackId="c" fill={INK} maxBarSize={18} isAnimationActive={false} />
                  {canLabour && <Bar yAxisId="rm" dataKey="Direct" name="Direct labour" hide={t.hide("Direct")} stackId="c" fill={TEAL} maxBarSize={18} isAnimationActive={false} />}
                  {canLabour && <Bar yAxisId="rm" dataKey="NonProd" name="Non-production" hide={t.hide("NonProd")} stackId="c" fill={GOLD} radius={[3, 3, 0, 0]} maxBarSize={18} isAnimationActive={false} />}
                  <Line yAxisId="pct" type="monotone" dataKey="Cost %" hide={t.hide("Cost %")} stroke={GOLD} strokeWidth={2.5} dot={{ r: 2.5 }} connectNulls isAnimationActive={false} />
                  {headPct != null && !ytd && <ReferenceLine yAxisId="pct" y={Math.round(headPct * 10) / 10} stroke={GOLD} strokeDasharray="4 3" strokeOpacity={0.6} />}
                  {period.day && !ytd && <ReferenceLine yAxisId="rm" x={period.day.slice(5)} stroke="#9C6F1E" strokeWidth={2} />}
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </CardContent>
      </Card>
      {drill && (
        <DashModal
          wide
          title={drill.kind === "month" ? `${monthLabel(drill.ym)} · day by day` : `Materials purchased · ${monthLabel(drill.ym)}`}
          subtitle={drill.kind === "materials" ? "Supplier invoices by invoice date, SST included, per purchase account" : "Production revenue, materials purchased and labour for each day · cost % is the month to date"}
          onClose={() => setDrill(null)}
        >
          <div className="max-h-[60vh] overflow-y-auto">
            <table className="w-full text-[12.5px]">
              {drill.kind === "month" ? (
                <>
                  <thead><tr className="sticky top-0 bg-white text-left text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]"><th className="py-1.5">Day</th><th className="py-1.5 text-right">Production revenue</th><th className="py-1.5 text-right">Materials</th><th className="py-1.5 text-right">Labour</th><th className="py-1.5 text-right">Cost % to date</th></tr></thead>
                  <tbody>{monthDays.map(([d, b]) => (
                    <tr key={d} className="border-b border-[#F0ECE6]"><td className="py-1.5">{d}</td><td className="py-1.5 text-right tabular-nums">{rm(b.revenue)}</td><td className="py-1.5 text-right tabular-nums">{rm(b.material)}</td><td className="py-1.5 text-right tabular-nums">{canLabour ? rm(b.labour) : "—"}</td><td className="py-1.5 text-right tabular-nums font-semibold">{pctTxt(toDatePct.get(d) ?? null)}</td></tr>
                  ))}</tbody>
                </>
              ) : (
                <>
                  <thead><tr className="sticky top-0 bg-white text-left text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]"><th className="py-1.5">Account</th><th className="py-1.5 text-right">Purchases</th></tr></thead>
                  <tbody>
                    {!pnlReady || !piReady ? (
                      <tr><td colSpan={2} className="py-6 text-center text-[#9CA3AF]">Loading…</td></tr>
                    ) : (
                      <>
                        {matLines.map((r) => (
                          <tr key={r.code} className="border-b border-[#F0ECE6]"><td className="py-1.5">{r.name || r.code}</td><td className="py-1.5 text-right tabular-nums">{rm(r.purchase)}</td></tr>
                        ))}
                        {matSst !== 0 && (
                          <tr className="border-b border-[#F0ECE6]"><td className="py-1.5">SST</td><td className="py-1.5 text-right tabular-nums">{rm(matSst)}</td></tr>
                        )}
                        {Math.round(matOther) !== 0 && (
                          <tr className="border-b border-[#F0ECE6] text-[#6B7280]"><td className="py-1.5">Other invoice lines and invoices not in the P&L yet</td><td className="py-1.5 text-right tabular-nums">{rm(matOther)}</td></tr>
                        )}
                        {notMaterial !== 0 && (
                          <tr className="border-b border-[#F0ECE6]"><td className="py-1.5">Less equipment and maintenance</td><td className="py-1.5 text-right tabular-nums">{rm(-notMaterial)}</td></tr>
                        )}
                        <tr className="font-semibold"><td className="py-1.5">Total</td><td className="py-1.5 text-right tabular-nums">{rm(matTotal)}</td></tr>
                      </>
                    )}
                  </tbody>
                </>
              )}
            </table>
          </div>
        </DashModal>
      )}
    </div>
  );
}

// Memoised (dashboard memo pass, 2026-12-26): pure render-skip when props are
// unchanged — no visual or behavioural change.
export const CostingPanel = memo(CostingPanelImpl);
