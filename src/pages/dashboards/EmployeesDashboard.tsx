import { memo, useMemo, useState } from "react";
import { useTodayMY } from "@/lib/use-today";
import { useSeriesToggle } from "./use-series-toggle";
import { Area, Bar, CartesianGrid, ComposedChart, Legend, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useCachedJson } from "@/lib/cached-fetch";
import { PEOPLE_FEED_URL } from "@/lib/dashboard-feed-urls";
import { useRevalidateOnShow } from "./keep-alive";
import { FrameCard, FrameTiles } from "@/components/ui/frame-card";
import { usePermissions } from "@/lib/use-permission";
import { formatCurrency } from "@/lib/utils";
import { useLabourCost } from "./use-labour-cost";
import { LabourSplitCard } from "./LabourSplitCard";
import { keepDaysWithin, labourMonthsWithin } from "@/lib/labour-to-payroll";
import { monthsOf, useProductionRevenue } from "./use-production-revenue";
import { dropIdleSundays } from "@/lib/idle-sundays";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AttendanceLogCard } from "./AttendanceLogCard";
import { DashModal } from "./DashModal";
import { NonProdHoursCard } from "./NonProdHoursCard";
import { DEPT_FLOOR, deptName } from "./ops-floor-lib";
import type { EmployeeSlice } from "./EmployeesInsights";
import {
  BORDER, CARD_BG, CARD_BORDER, CHART_AXIS, CHART_GOLD, CHART_INK, GREEN, MUTED, RED, TEAL,
  fmtN, hasKeyedHours, inFocus, inPeriod, isOutsourced, countsOn, countsDuring, periodLabel, prodEffOfDay, shiftMonth, ymd, type Period, CC_TICK, CC_AXIS_LINE } from "./dashboard-shared-lib";
import { HelperOverallLine } from "./HelperOverallLine";

// ---------------------------------------------------------------------------
// Employees, merged dashboard (owner 2026-10-17). One page, no sub-tabs: "a
// dashboard should show me the problems straight away, not after I pick a
// person". Efficiency comes from the dashboard feed (production minutes ÷
// working minutes per worker per day); salary is the Labor Cost rule
// (src/lib/labor-day-cost.ts) over the logged working-hour entries, shown only
// to accounts that can read payroll.
//
// Window: the page picker's Day narrows everything below the chart to that
// day; otherwise the Latest day / 7 days / Whole period switch picks it.
//
// Per person = per FULL-TIME EQUIVALENT: worker-days ÷ working days in the
// window. A joiner, a leaver or an absent day counts by the days actually
// worked, so half a month of someone is half a person — dividing by "people
// who logged any hour" made a mid-month joiner a whole person and pulled the
// average down.
// ---------------------------------------------------------------------------

type FeedWorker = { id: string; empNo: string | null; name: string | null; dept: string | null; role: string | null; countsToHeadcount: boolean; isHelper?: boolean; status?: string | null; joinDate?: string | null; resignedAt?: string | null; isOutsource?: boolean };
type Feed = {
  success?: boolean;
  meta?: { config?: { efficiencyTargetPct?: number } };
  employee?: EmployeeSlice & { workers: FeedWorker[] };
};

type Win = "day" | "7d" | "period";
const MIN_RANK_MIN = 60; // under an hour clocked in the window has no meaningful ratio

const hrs = (min: number) => `${(min / 60).toLocaleString("en-MY", { maximumFractionDigits: 1 })} h`;
const pct = (v: number | null) => (v == null ? "—" : `${v.toFixed(1)}%`);
const eff = (prod: number, work: number) => (work > 0 ? (prod / work) * 100 : null);
// Helpers / 杂工 (owner 2026-11-11): production efficiency leaves their minutes
// out; a helper's own row shows "—" (no personal efficiency).
// Overall everywhere (owner 2026-12-09 「全场都show overall helper 也要有output的」): helpers count on both sides.
const peff = (prod: number, work: number, _hp = 0, _hw = 0) => eff(prod, work);
// A helper's efficiency comes from the days he scanned (owner 2026-11-18 「当他们
// scan了 就代表那天不是helper了」): `ew` / `ep` are the minutes of the days he
// was a worker; a row that has them uses them.
// Owner 2026-12-09: a helper's efficiency is over every day he clocked.
const weff = (r: { prod: number; work: number; isHelper?: boolean; ew?: number; ep?: number }) => eff(r.prod, r.work);
const ratio = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : null);
const effColor = (v: number | null, target: number) => (v == null ? MUTED : v >= target ? GREEN : v >= target * 0.85 ? "#9C6F1E" : RED);
// Non-production cost centres in the hour log, shown in words.
const COST_CENTRES: Record<string, string> = { WAREHOUSING: "Warehousing", R_AND_D: "R&D", REPAIR: "Repair", PRODUCTION_SHORTFALL: "Production shortfall", UNLINKED: "Production not linked to a worker" };
const costCentreName = (code: string) => COST_CENTRES[code] ?? deptName(code);
const shiftDay = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

function Tile({ label, value, sub, color = "#1F1D1B", badge, badgeTone = "neutral", onClick }: {
  label: string; value: string; sub?: string; color?: string; badge?: string | null; badgeTone?: "good" | "bad" | "neutral"; onClick?: () => void;
}) {
  const tone = badgeTone === "good" ? "bg-[#EEF3E4] text-[#4F7C3A]" : badgeTone === "bad" ? "bg-[#FBE7E3] text-[#9A3A2D]" : "bg-[#F5F2ED] text-[#6B5C32]";
  const body = (
    <CardContent className="p-3">
      <p className="truncate text-xs text-[#6B7280]">{label}</p>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <p className="truncate text-2xl font-bold tabular-nums max-md:text-xl" style={{ color }}>{value}</p>
        {badge && <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${tone}`}>{badge}</span>}
      </div>
      {sub && <p className="mt-0.5 text-[11px] leading-snug text-[#6B7280]">{sub}</p>}
    </CardContent>
  );
  return onClick ? (
    <Card className="cursor-pointer transition-shadow hover:shadow-md" onClick={onClick}>{body}</Card>
  ) : (
    <Card>{body}</Card>
  );
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-1">
      {options.map(([v, l]) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${value === v ? "bg-[#6B5C32] text-white" : "bg-[#F5F2ED] text-[#5A5550] hover:bg-[#EAE5DC]"}`}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

function EmployeesDashboardImpl({ period }: { period: Period }) {
  const { data, loading, refresh } = useCachedJson<Feed>(PEOPLE_FEED_URL, 300, { retryStale: true });
  // A kept-alive tab shown again with nothing good retries, as a remount did.
  useRevalidateOnShow(!data, refresh);
  const { hasPermission } = usePermissions();
  const tHours = useSeriesToggle();
  const canSalary = hasPermission("payroll", "read");
  const employee = data?.employee;
  const target = data?.meta?.config?.efficiencyTargetPct ?? 100;
  const today = useTodayMY();

  const workers = useMemo(() => employee?.workers ?? [], [employee]);
  const workerById = useMemo(() => new Map(workers.map((w) => [w.id, w])), [workers]);
  // Headcount for present / not in: ACTIVE, not outsourced, and has clocked in
  // at least once — a login kept only for viewing (owner 2026-10-17: Chee "只是
  // 账号提供观看") never clocks and is not a worker who is absent.
  const clockers = useMemo(() => new Set((employee?.attendance ?? []).filter((r) => r.clockIn || r.clockOut).map((r) => r.employeeId)), [employee]);
  // Everyone employed at some point of the feed window; each day narrows it
  // with countsOn (one employment rule, owner 2026-11-21).
  const feedFrom = (employee?.performance.byDay ?? []).reduce((m, d) => (!m || d.date < m ? d.date : m), "");
  const roster = useMemo(
    () => workers.filter((w) => (feedFrom ? countsDuring(w, feedFrom, today) : w.countsToHeadcount) && !isOutsourced(w) && clockers.has(w.id)),
    [workers, clockers, feedFrom, today],
  );
  const outsourced = useMemo(() => new Set(workers.filter(isOutsourced).map((w) => w.id)), [workers]);

  // Per worker per day, the period's working / production minutes.
  const allDays = useMemo(() => [...(employee?.performance.byDay ?? [])].sort((a, b) => (a.date < b.date ? -1 : 1)), [employee]);
  const days = useMemo(() => allDays.filter((d) => inPeriod(period, d.date)), [allDays, period]);
  const latest = useMemo(() => [...days].reverse().find((d) => d.workingMinutes > 0)?.date ?? days[days.length - 1]?.date ?? "", [days]);
  const range = useMemo(() => ({ from: days[0]?.date ?? "", to: days[days.length - 1]?.date ?? "" }), [days]);

  // ---- Window ---------------------------------------------------------------
  const [win, setWin] = useState<Win>("period");
  const [dept, setDept] = useState("ALL");
  const [open, setOpen] = useState<string | null>(null);
  // Layer 2 for the headline tiles: every worker behind the number.
  const [tileDrill, setTileDrill] = useState<"salary" | "eff" | null>(null);
  const [deptDrill, setDeptDrill] = useState<string | null>(null);
  const dayMode = !!period.day;
  const anchor = period.day ?? latest;
  const effWin: Win = dayMode ? "day" : win;
  const winDates = useMemo(() => {
    if (!anchor) return new Set<string>();
    if (effWin === "day") return new Set([anchor]);
    if (effWin === "7d") {
      const lo = shiftDay(anchor, -6);
      return new Set(days.filter((d) => d.date >= lo && d.date <= anchor).map((d) => d.date));
    }
    return new Set(days.map((d) => d.date));
  }, [effWin, anchor, days]);
  const winLabel = effWin === "day" ? anchor : effWin === "7d" ? `7 days to ${anchor.slice(5)}` : `${periodLabel(period)}${period.mode === "monthly" && range.to ? ` · to ${range.to.slice(5)}` : ""}`;

  // ---- Salary + production revenue -------------------------------------------
  const { byWorkerDay: costByWorkerDay, byWorkerDayDept: costByDept, entries: hourEntries, months: labourMonths, ready: salaryReady } = useLabourCost(range.from, range.to, canSalary);
  const focus = useMemo(() => (period.day ? { from: period.day, to: period.day } : range), [period.day, range]);
  const periodLabourMonths = useMemo(() => labourMonthsWithin(labourMonths, keepDaysWithin(costByWorkerDay, focus.from, focus.to)), [labourMonths, costByWorkerDay, focus]);
  const prevYm = anchor ? shiftMonth(anchor.slice(0, 7), -1) : "";
  const prevTo = prevYm ? ymd(new Date(Number(prevYm.slice(0, 4)), Number(prevYm.slice(5, 7)), 0)) : "";
  const { byWorkerDay: prevCost } = useLabourCost(prevYm ? `${prevYm}-01` : "", prevTo, canSalary);
  const revMonths = useMemo(() => [...new Set([...(prevYm ? [prevYm] : []), ...monthsOf(period, today)])].sort(), [prevYm, period, today]);
  const prodRev = useProductionRevenue(revMonths);
  // Department output = DEPARTMENT REVENUE (owner 2026-11-20 「全部部门都跟
  // upholstery 一样 … employee那边 全部都要一样」): a department books an
  // order's full value when its last card for that order closes — the same
  // figure as Department Revenue and Floor Live (served by the Floor Live
  // completed feed, which reads loadDeptRevenue). Accessory has its own column.
  // It replaced the minute-weighted "progressive" slice that used to sit here.
  const winFrom = useMemo(() => [...winDates].sort()[0] ?? "", [winDates]);
  const winTo = useMemo(() => [...winDates].sort().pop() ?? "", [winDates]);
  const { data: progResp } = useCachedJson<{ departments?: { dept: string; bedframeSen?: number; sofaSen?: number; accessorySen?: number }[] }>(
    winFrom ? `/api/dashboard/floor-live/completed?from=${winFrom}&to=${winTo}&month=${winTo.slice(0, 7)}` : null,
  );
  const progByDept = useMemo(() => {
    const m = new Map<string, { bf: number; sofa: number; other: number }>();
    for (const d of progResp?.departments ?? []) {
      m.set(d.dept, { bf: d.bedframeSen ?? 0, sofa: d.sofaSen ?? 0, other: d.accessorySen ?? 0 });
    }
    return m;
  }, [progResp]);

  // ---- Headline numbers over the window -------------------------------------
  const sumWindow = (has: (d: string) => boolean, cost: Map<string, number>) => {
    let work = 0, prod = 0, hw = 0, hp = 0, sen = 0, workerDays = 0, workingDays = 0, revenue = 0;
    for (const d of allDays) {
      if (!has(d.date)) continue;
      if (hasKeyedHours(d)) {
        work += d.workingMinutes;
        prod += d.productionMinutes;
        hw += d.helperWorkingMinutes ?? 0;
        hp += d.helperProductionMinutes ?? 0;
      }
      let any = false;
      for (const x of d.workers ?? []) {
        sen += cost.get(`${x.workerId}|${d.date}`) ?? 0;
        if (x.workingMinutes > 0 && !outsourced.has(x.workerId)) { workerDays += 1; any = true; }
      }
      if (any) workingDays += 1;
    }
    for (const [d, v] of prodRev?.byDay ?? []) if (has(d)) revenue += v.total;
    const fte = workingDays ? workerDays / workingDays : 0;
    return { work, prod, hw, hp, sen, workerDays, workingDays, fte, revenue };
  };
  const totals = useMemo(() => sumWindow((d) => winDates.has(d), costByWorkerDay), [allDays, winDates, costByWorkerDay, prodRev]); // eslint-disable-line react-hooks/exhaustive-deps
  const prev = useMemo(() => (prevYm ? sumWindow((d) => d.startsWith(prevYm), prevCost) : null), [allDays, prevYm, prevCost, prodRev]); // eslint-disable-line react-hooks/exhaustive-deps
  // One salary figure for the tiles and the department table's total.
  const winSalary = useMemo(() => {
    if (costByDept.size === 0) return totals.sen;
    let t = 0;
    for (const [k, v] of costByDept) if (winDates.has(k.split("|")[1])) t += v;
    return t;
  }, [costByDept, winDates, totals.sen]);
  const labourPct = ratio(winSalary, totals.revenue);
  const prevSalary = useMemo(() => [...prevCost.values()].reduce((a, v) => a + v, 0), [prevCost]);
  const prevLabourPct = prev && prevSalary > 0 ? ratio(prevSalary, prev.revenue) : null;
  // The Labour cost card covers the whole period (or the picked day), whatever
  // day window the tiles are on, so its per-person and % figures do too.
  const periodTotals = useMemo(() => sumWindow((d) => inFocus(period, d), costByWorkerDay), [allDays, period, costByWorkerDay, prodRev]); // eslint-disable-line react-hooks/exhaustive-deps
  const revPerFte = prodRev && totals.fte ? totals.revenue / totals.fte : null;
  // Compared per WORKER-DAY: a month to date against a whole last month is
  // only fair per day worked (half a month is half the revenue per person).
  const revPerDay = prodRev && totals.workerDays ? totals.revenue / totals.workerDays : null;
  const prevRevPerDay = prev && prev.workerDays && prev.revenue > 0 ? prev.revenue / prev.workerDays : null;
  const revChange = revPerDay != null && prevRevPerDay ? ((revPerDay - prevRevPerDay) / prevRevPerDay) * 100 : null;

  // Present / not in on the anchor day, from clock records (attendance), the
  // same source as the attendance log below — headcount workers only.
  const presence = useMemo(() => {
    const att = new Set((employee?.attendance ?? []).filter((r) => r.date === anchor).map((r) => r.employeeId));
    // Only people employed ON that day (a joiner is not absent before they
    // joined; a leaver still counts on the days they worked).
    const onDay = roster.filter((w) => countsOn(w, anchor));
    const absent = onDay.filter((w) => !att.has(w.id));
    return { present: onDay.length - absent.length, absent, headcount: onDay.length };
  }, [employee, anchor, roster]);

  // ---- Worker rows ------------------------------------------------------------
  type Row = { id: string; name: string; dept: string; isHelper?: boolean; work: number; prod: number; ew: number; ep: number; cost: number; daysWorked: number; byDay: { date: string; work: number; prod: number; cost: number; helper?: boolean }[] };
  const rows = useMemo<Row[]>(() => {
    const m = new Map<string, Row>();
    for (const d of days) {
      if (!winDates.has(d.date)) continue;
      for (const x of d.workers ?? []) {
        const earnedMinutes = hasKeyedHours(d) ? x.productionMinutes : 0;
        const w = workerById.get(x.workerId);
        const wDept = w?.dept ?? "—";
        if (dept !== "ALL" && wDept !== dept) continue;
        const cost = costByWorkerDay.get(`${x.workerId}|${d.date}`) ?? 0;
        const r = m.get(x.workerId) ?? { id: x.workerId, name: w?.name ?? x.workerId, dept: wDept, work: 0, prod: 0, ew: 0, ep: 0, cost: 0, daysWorked: 0, byDay: [] };
        r.work += x.workingMinutes;
        r.prod += earnedMinutes;
        // The day's own helper flag (a helper who scanned that day is a worker).
        if (!x.isHelper) { r.ew += x.workingMinutes; r.ep += earnedMinutes; }
        r.cost += cost;
        if (x.workingMinutes > 0) r.daysWorked += 1;
        r.byDay.push({ date: d.date, work: x.workingMinutes, prod: earnedMinutes, cost, ...(x.isHelper ? { helper: true } : {}) });
        m.set(x.workerId, r);
      }
    }
    // A helper only when he never scanned in the window.
    for (const r of m.values()) r.isHelper = r.work > 0 && r.ew <= 0 && r.byDay.some((d) => d.helper);
    return [...m.values()].filter((r) => r.work > 0).sort((a, b) => (weff(b) ?? -1) - (weff(a) ?? -1));
  }, [days, winDates, workerById, dept, costByWorkerDay]);
  // One ranking, split in halves (owner 2026-10-17: top 10 / bottom 10 /
  // every worker were the same people three times — "从上面 list 下来分一半").
  // Helpers are ranked too (owner 2026-12-09 「helper 也要有output的」).
  const ranked = rows.filter((r) => r.work >= MIN_RANK_MIN && !outsourced.has(r.id));
  const outsourcedRows = rows.filter((r) => outsourced.has(r.id));
  const half = Math.ceil(ranked.length / 2);
  const upper = ranked.slice(0, half);
  const lower = ranked.slice(half);
  const unranked = rows.filter((r) => r.work < MIN_RANK_MIN && !outsourced.has(r.id));
  const depts = useMemo(() => [...new Set(workers.map((w) => w.dept).filter((d): d is string => !!d))].sort(), [workers]);

  // Department table, aligned with the Labor Cost report (owner 2026-10-17:
  // "total output efficiency salary 全部数据对齐"):
  //   • salary — by the department each hour was LOGGED under (Labor Cost
  //     groups cost the same way), so the column total = the Salary tile;
  //   • working / production hours — each worker-day's clocked and earned
  //     minutes split over the production departments they logged that day by
  //     hours (exact when a worker logs one department), so the totals = the
  //     efficiency tile; a worker with no entries that day falls back to their
  //     home department;
  //   • output — the department's progressive revenue (every department that
  //     earned any, even with no hours logged in the window).
  // Without payroll access there are no entries to split by, so the home
  // department is used throughout.
  const floorSet = useMemo(() => new Set<string>(DEPT_FLOOR.map(([c]) => c as string)), []);
  type DeptRow = { dept: string; people: Set<string>; work: number; prod: number; hw: number; hp: number; cost: number; bf: number; sofa: number; acc: number };
  const deptRows = useMemo(() => {
    const m = new Map<string, DeptRow>();
    const row = (k: string) => {
      const r = m.get(k) ?? { dept: k, people: new Set<string>(), work: 0, prod: 0, hw: 0, hp: 0, cost: 0, bf: 0, sofa: 0, acc: 0 };
      m.set(k, r);
      return r;
    };
    const floor = floorSet;
    const split = new Map<string, Map<string, number>>(); // worker|date → dept → production-dept hours
    for (const e of hourEntries) {
      if (!winDates.has(e.date) || !e.departmentCode || !floor.has(e.departmentCode)) continue;
      const k = `${e.workerId}|${e.date}`;
      const mm = split.get(k) ?? new Map<string, number>();
      mm.set(e.departmentCode, (mm.get(e.departmentCode) ?? 0) + (Number(e.hours) || 0));
      split.set(k, mm);
    }
    for (const d of days) {
      if (!winDates.has(d.date)) continue;
      for (const x of d.workers ?? []) {
        const earnedMinutes = hasKeyedHours(d) ? x.productionMinutes : 0;
        const k = `${x.workerId}|${d.date}`;
        const shares = split.get(k);
        const total = shares ? [...shares.values()].reduce((a, v) => a + v, 0) : 0;
        const parts: [string, number][] = shares && total > 0 ? [...shares.entries()].map(([dep, h]) => [dep, h / total]) : [[workerById.get(x.workerId)?.dept ?? "—", 1]];
        for (const [dep, f] of parts) {
          const r = row(dep);
          if (x.workingMinutes > 0 && !outsourced.has(x.workerId)) r.people.add(x.workerId);
          r.work += x.workingMinutes * f;
          r.prod += earnedMinutes * f;
          if (x.isHelper) { r.hw += x.workingMinutes * f; r.hp += earnedMinutes * f; }
        }
        if (costByDept.size === 0) row(parts[0][0]).cost += costByWorkerDay.get(k) ?? 0;
      }
    }
    // Production the day totals carry but no current worker earned (job cards
    // completed by someone no longer on the list, or with no worker) — its own
    // row, so the column total equals the efficiency tile.
    let unlinked = 0;
    for (const d of days) {
      if (!winDates.has(d.date) || !hasKeyedHours(d)) continue;
      unlinked += d.productionMinutes - (d.workers ?? []).reduce((a, x) => a + x.productionMinutes, 0);
    }
    if (unlinked > 0.5) row("UNLINKED").prod += unlinked;
    for (const [k, v] of costByDept) {
      const [wid, date, dep] = k.split("|");
      if (!winDates.has(date)) continue;
      row(dep || workerById.get(wid)?.dept || "—").cost += v;
    }
    for (const [dep, pr] of progByDept) {
      const r = row(dep);
      r.bf = pr.bf;
      r.sofa = pr.sofa;
      r.acc = pr.other;
    }
    return [...m.values()]
      .filter((r) => r.work > 0 || r.prod > 0 || r.cost > 0 || r.bf + r.sofa + r.acc > 0)
      // Production departments by efficiency first; non-production cost
      // centres (warehousing, R&D, repair …) after them.
      .sort((a, b) => Number(!floorSet.has(a.dept)) - Number(!floorSet.has(b.dept)) || (peff(b.prod, b.work, b.hp, b.hw) ?? -1) - (peff(a.prod, a.work, a.hp, a.hw) ?? -1));
  }, [days, winDates, workerById, costByWorkerDay, costByDept, hourEntries, progByDept, outsourced, floorSet]);
  // Total output = the company's production revenue = the Upholstery row (each
  // department books the full order, so adding departments would count an
  // order once per department).
  const deptTotal = useMemo(() => {
    const t = deptRows.reduce(
      (t, r) => ({ work: t.work + r.work, prod: t.prod + r.prod, hw: t.hw + r.hw, hp: t.hp + r.hp, cost: t.cost + r.cost, bf: 0, sofa: 0, acc: 0, people: new Set([...t.people, ...r.people]) }),
      { work: 0, prod: 0, hw: 0, hp: 0, cost: 0, bf: 0, sofa: 0, acc: 0, people: new Set<string>() },
    );
    const up = progByDept.get("UPHOLSTERY");
    return { ...t, bf: up?.bf ?? 0, sofa: up?.sofa ?? 0, acc: up?.other ?? 0 };
  }, [deptRows, progByDept]);

  const chart = useMemo(
    () =>
      dropIdleSundays(
        days.map((d) => {
          let cost = 0;
          for (const x of d.workers ?? []) cost += costByWorkerDay.get(`${x.workerId}|${d.date}`) ?? 0;
          return { date: d.date, Working: Math.round((d.workingMinutes / 60) * 10) / 10, Production: Math.round((d.productionMinutes / 60) * 10) / 10, Efficiency: prodEffOfDay(d), cost };
        }),
        (r) => r.date,
        (r) => [r.Working, r.Production],
      ).map((r) => ({ ...r, m: r.date.slice(5), Efficiency: r.Efficiency == null ? null : Math.round(r.Efficiency * 10) / 10 })),
    [days, costByWorkerDay],
  );

  // One object identity for the attendance card's period, so the memoised
  // card doesn't re-render on every unrelated state change in this view.
  const attPeriod = useMemo(() => (anchor ? { ...period, day: anchor } : period), [anchor, period]);

  if (!employee && loading) {
    return (
      <div className="space-y-3">
        <FrameTiles labels={["Present", "Labour", "Avg labour cost / person", "Avg production revenue / person", "Efficiency"]} />
        <FrameCard title="Working vs production hours · efficiency" />
      </div>
    );
  }
  if (!employee) {
    return <Card><CardContent className="py-10 text-center text-sm text-[#6B7280]">No employee data.</CardContent></Card>;
  }
  const money = (sen: number | null) => (!canSalary ? "No access" : sen == null || !salaryReady ? "…" : formatCurrency(Math.round(sen)));
  const fteTxt = totals.fte ? totals.fte.toFixed(1) : "—";
  const openWorker = open ? rows.find((r) => r.id === open) ?? null : null;
  const dayLine = dayMode ? anchor.slice(5) : null;

  const rankTable = (list: Row[], start: number, title: string) => (
    <Card>
      <CardHeader className="pb-2"><CardTitle>{title}</CardTitle></CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-[12.5px]">
            <thead><tr className="border-b border-[#E2DDD8] text-left text-[10.5px] uppercase tracking-wide text-[#6B7280]">
              <th className="px-3 py-1.5">#</th><th className="px-3 py-1.5">Worker</th><th className="px-3 py-1.5">Dept</th><th className="px-3 py-1.5 text-right">Days</th><th className="px-3 py-1.5 text-right">Prod / Working</th><th className="px-3 py-1.5 text-right">Efficiency</th>{canSalary && <th className="px-3 py-1.5 text-right">Labour</th>}
            </tr></thead>
            <tbody>
              {list.map((r, i) => {
                const v = weff(r);
                return (
                  <tr key={r.id} className="cursor-pointer border-b border-[#F0ECE6] hover:bg-[#FAF8F4]" onClick={() => setOpen(r.id)} title="Open this worker's days">
                    <td className="px-3 py-1.5 tabular-nums text-[#6B7280]">{start + i + 1}</td>
                    <td className="px-3 py-1.5 text-[#1F1D1B]">{r.name}</td>
                    <td className="px-3 py-1.5 text-[#6B7280]">{deptName(r.dept)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{fmtN(r.daysWorked)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.prod)} / {hrs(r.work)}</td>
                    <td className="px-3 py-1.5 text-right font-semibold tabular-nums" style={{ color: effColor(v, target) }}>{pct(v)}</td>
                    {canSalary && <td className="px-3 py-1.5 text-right tabular-nums">{money(r.cost)}</td>}
                  </tr>
                );
              })}
              {list.length === 0 && <tr><td colSpan={canSalary ? 7 : 6} className="px-3 py-5 text-center text-[#6B7280]">No one clocked an hour in this window.</td></tr>}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile
          label={`Present on ${anchor || "—"}`}
          value={`${fmtN(presence.present)} / ${fmtN(presence.headcount)}`}
          sub={presence.absent.length ? `${presence.absent.length} not in: ${presence.absent.map((w) => w.name).slice(0, 3).join(", ")}${presence.absent.length > 3 ? "…" : ""}` : "everyone clocked in"}
          color={presence.absent.length ? "#9A3A2D" : "#1F1D1B"}
          onClick={() => document.getElementById("emp-attendance")?.scrollIntoView({ behavior: "smooth", block: "start" })}
        />
        <Tile
          label={`Labour · ${winLabel}`}
          value={money(winSalary)}
          sub="from payroll · click for each worker"
          color={CHART_INK}
          onClick={canSalary ? () => setTileDrill("salary") : undefined}
        />
        <Tile
          label="Avg labour cost / person"
          value={money(totals.fte ? winSalary / totals.fte : 0)}
          badge={canSalary && salaryReady && labourPct != null ? `${labourPct.toFixed(1)}% of revenue` : null}
          badgeTone={labourPct != null && prevLabourPct != null ? (labourPct <= prevLabourPct ? "good" : "bad") : "neutral"}
          sub={`÷ ${fteTxt} full-time people${canSalary && prevLabourPct != null ? ` · last month ${prevLabourPct.toFixed(1)}% of revenue` : ""}`}
        />
        <Tile
          label="Avg production revenue / person"
          value={revPerFte == null ? "…" : formatCurrency(Math.round(revPerFte))}
          badge={revChange == null || effWin === "day" ? null : `${revChange >= 0 ? "▲" : "▼"} ${Math.abs(revChange).toFixed(1)}% per day vs last month`}
          badgeTone={revChange == null ? "neutral" : revChange >= 0 ? "good" : "bad"}
          sub={`Upholstery output ÷ ${fteTxt} full-time people · ${revPerDay == null ? "…" : formatCurrency(Math.round(revPerDay))} per worker-day${prevRevPerDay ? ` (last month ${formatCurrency(Math.round(prevRevPerDay))})` : ""}`}
          color={GREEN}
        />
        <Tile label="Efficiency" value={pct(peff(totals.prod, totals.work, totals.hp, totals.hw))} sub={`${hrs(totals.prod)} earned / ${hrs(totals.work)} worked${totals.hw > 0 ? ` · incl. helpers ${hrs(totals.hw)}` : ""} · click for each worker`} color={effColor(peff(totals.prod, totals.work, totals.hp, totals.hw), target)} onClick={() => setTileDrill("eff")} />
      </div>
      {canSalary && <LabourSplitCard months={periodLabourMonths} label={periodLabel(period)} people={workers} revenueSen={prodRev ? periodTotals.revenue : null} fullTimePeople={periodTotals.fte} />}
      <p className="-mt-1 text-[11px] text-[#9CA3AF]">
        {winLabel} · full-time people = worker-days ÷ working days ({fmtN(totals.workerDays)} ÷ {fmtN(totals.workingDays)}), so a joiner, a leaver or a day off counts by the days actually worked.
      </p>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>Working vs production hours · efficiency · {periodLabel(period)}</CardTitle>
          <p className="text-xs text-[#9CA3AF]">Shaded = hours clocked · bar = production hours earned · line = efficiency (dots green at target, amber close, red well under) · hover a day for its labour · idle Sundays left out</p>
        </CardHeader>
        <CardContent>
          <div className="select-none [&_*]:outline-none" style={{ width: "100%", height: 280 }}>
            {chart.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-[#6B7280]">No hours in this period.</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={chart} margin={{ top: 6, right: 6, bottom: 0, left: 0 }}>
                  <CartesianGrid vertical={false} stroke={CHART_AXIS} strokeOpacity={0.25} />
                  <XAxis dataKey="m" tick={CC_TICK} axisLine={CC_AXIS_LINE} tickLine={false} />
                  <YAxis yAxisId="h" tick={CC_TICK} axisLine={false} tickLine={false} width={40} />
                  <YAxis yAxisId="p" orientation="right" domain={[0, (max: number) => Math.max(120, Math.ceil(max / 10) * 10)]} tickFormatter={(v) => `${v}%`} tick={CC_TICK} axisLine={false} tickLine={false} width={40} />
                  <Tooltip
                    contentStyle={{ background: CARD_BG, border: `1px solid ${CARD_BORDER}`, borderRadius: 8, fontSize: 12 }}
                    formatter={(v, n) => (n === "Efficiency" ? [`${v}%`, n] : [`${v} h`, n])}
                    labelFormatter={(l, p) => {
                      const c = (p?.[0]?.payload as { cost?: number } | undefined)?.cost ?? 0;
                      return canSalary && salaryReady ? `${l} · labour ${formatCurrency(Math.round(c))}` : String(l);
                    }}
                  />
                  <Legend {...tHours.legend} />
                  {/* Working = the shaded band (hours clocked); Production = the
                      bar inside it (standard hours earned). A bar above the band
                      = beat the standard; below = time not producing. Efficiency
                      on the right axis, against the target line. */}
                  <Area yAxisId="h" type="monotone" dataKey="Working" hide={tHours.hide("Working")} stroke="#B9AE9F" strokeWidth={1.5} fill="#E9E3DA" fillOpacity={0.9} isAnimationActive={false} />
                  <Bar yAxisId="h" dataKey="Production" hide={tHours.hide("Production")} fill={CHART_INK} radius={[3, 3, 0, 0]} maxBarSize={16} isAnimationActive={false} />
                  <ReferenceLine yAxisId="p" y={target} stroke={GREEN} strokeDasharray="4 3" strokeOpacity={0.7} label={{ value: `target ${target}%`, position: "insideTopRight", fill: GREEN, fontSize: 10 }} />
                  <Line
                    yAxisId="p"
                    type="monotone"
                    dataKey="Efficiency"
                    hide={tHours.hide("Efficiency")}
                    stroke={CHART_GOLD}
                    strokeWidth={2.5}
                    isAnimationActive={false}
                    connectNulls
                    dot={(props: { cx?: number; cy?: number; payload?: { Efficiency: number | null }; index?: number }) => {
                      const v = props.payload?.Efficiency;
                      if (props.cx == null || props.cy == null || v == null) return <g key={props.index} />;
                      return <circle key={props.index} cx={props.cx} cy={props.cy} r={3.5} fill="#FFFFFF" stroke={v >= target ? GREEN : v >= target * 0.85 ? "#9C6F1E" : RED} strokeWidth={2} />;
                    }}
                  />
                  {dayLine && <ReferenceLine yAxisId="h" x={dayLine} stroke="#9C6F1E" strokeWidth={2} />}
                </ComposedChart>
              </ResponsiveContainer>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-[#1F1D1B]">Workers &amp; departments · {winLabel}</p>
        <div className="flex flex-wrap items-center gap-2">
          {dayMode ? (
            <span className="text-xs text-[#9CA3AF]">Showing the day picked at the top — pick Month there for 7 days / whole period</span>
          ) : (
            <Seg value={win} options={[["day", "Latest day"], ["7d", "7 days"], ["period", "Whole period"]] as const} onChange={setWin} />
          )}
          <select value={dept} onChange={(e) => setDept(e.target.value)} className="rounded-md border border-[#E2DDD8] bg-white px-2 py-1 text-xs text-[#1F1D1B]" aria-label="Department">
            <option value="ALL">All departments</option>
            {depts.map((d) => <option key={d} value={d}>{deptName(d)}</option>)}
          </select>
        </div>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>Department efficiency · {winLabel}</CardTitle>
          <p className="mt-0.5 text-xs text-[#9CA3AF]">Output = Department Revenue: an order's full value when this department's last card for it closes (same as Floor Live and Department Revenue). Total = production revenue (the Upholstery row){canSalary ? " · labour % = labour ÷ output" : ""}</p>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-[12.5px]">
              <thead><tr className="border-b border-[#E2DDD8] text-left text-[10.5px] uppercase tracking-wide text-[#6B7280]">
                <th className="px-3 py-1.5">Department</th><th className="px-3 py-1.5 text-right">People</th><th className="px-3 py-1.5 text-right">Working</th><th className="px-3 py-1.5 text-right">Production</th><th className="px-3 py-1.5 text-right">Efficiency</th>
                <th className="px-3 py-1.5 text-right">Output · Bedframe</th><th className="px-3 py-1.5 text-right">Output · Sofa</th><th className="px-3 py-1.5 text-right">Output · Accessory</th>
                {canSalary && <><th className="px-3 py-1.5 text-right">Labour</th><th className="px-3 py-1.5 text-right">Labour %</th></>}
              </tr></thead>
              <tbody>
                {deptRows.map((r) => {
                  const v = peff(r.prod, r.work, r.hp, r.hw);
                  const lp = ratio(r.cost, r.bf + r.sofa + r.acc);
                  return (
                    <tr key={r.dept} className="cursor-pointer border-b border-[#F0ECE6] hover:bg-[#FAF8F4]" onClick={() => setDeptDrill(r.dept)} title="Click for the workers">
                      <td className={`px-3 py-1.5 ${floorSet.has(r.dept) ? "text-[#1F1D1B]" : "text-[#9CA3AF]"}`}>{costCentreName(r.dept)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{fmtN(r.people.size)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.work)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.prod)}</td>
                      <td className="px-3 py-1.5 text-right font-semibold tabular-nums" style={{ color: effColor(v, target) }}>{pct(v)}<HelperOverallLine overallPct={eff(r.prod, r.work)} helperMinutes={r.hw} className="font-normal" /></td>
                      <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: CHART_INK }}>{progResp ? formatCurrency(Math.round(r.bf)) : "…"}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: TEAL }}>{progResp ? formatCurrency(Math.round(r.sofa)) : "…"}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{progResp ? formatCurrency(Math.round(r.acc)) : "…"}</td>
                      {canSalary && <>
                        <td className="px-3 py-1.5 text-right tabular-nums">{money(r.cost)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums text-[#6B5C32]">{salaryReady && progResp ? pct(lp) : "…"}</td>
                      </>}
                    </tr>
                  );
                })}
                {deptRows.length === 0 && <tr><td colSpan={canSalary ? 10 : 8} className="px-3 py-5 text-center text-[#6B7280]">No hours in this window.</td></tr>}
              </tbody>
              {deptRows.length > 0 && (
                <tfoot>
                  <tr className="border-t-2 border-[#E2DDD8] font-semibold">
                    <td className="px-3 py-1.5 text-[#1F1D1B]">Total</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{fmtN(deptTotal.people.size)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{hrs(deptTotal.work)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums">{hrs(deptTotal.prod)}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: effColor(peff(deptTotal.prod, deptTotal.work, deptTotal.hp, deptTotal.hw), target) }}>{pct(peff(deptTotal.prod, deptTotal.work, deptTotal.hp, deptTotal.hw))}<HelperOverallLine overallPct={eff(deptTotal.prod, deptTotal.work)} helperMinutes={deptTotal.hw} className="font-normal" /></td>
                    <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: CHART_INK }}>{progResp ? formatCurrency(Math.round(deptTotal.bf)) : "…"}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums" style={{ color: TEAL }}>{progResp ? formatCurrency(Math.round(deptTotal.sofa)) : "…"}</td>
                    <td className="px-3 py-1.5 text-right tabular-nums text-[#6B7280]">{progResp ? formatCurrency(Math.round(deptTotal.acc)) : "…"}</td>
                    {canSalary && <>
                      <td className="px-3 py-1.5 text-right tabular-nums">{money(deptTotal.cost)}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums text-[#6B5C32]">{salaryReady && progResp ? pct(ratio(deptTotal.cost, deptTotal.bf + deptTotal.sofa + deptTotal.acc)) : "…"}</td>
                    </>}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        {rankTable(upper, 0, `Upper half · ${upper.length} workers`)}
        {rankTable(lower, half, `Lower half · ${lower.length} workers · needs attention`)}
      </div>
      <p className="-mt-1 text-[11px] text-[#9CA3AF]">
        Ranked by efficiency over {winLabel}; click a worker for each day's hours{canSalary ? ", efficiency and salary" : " and efficiency"}.
        {unranked.length > 0 && ` ${unranked.length} with under an hour clocked are not ranked.`}
        {outsourcedRows.length > 0 && ` Outsourced, not ranked or counted as people: ${outsourcedRows.map((r) => r.name).join(", ")}.`}
      </p>

      <NonProdHoursCard days={days} winDates={winDates} winLabel={winLabel} workerById={workerById} entries={hourEntries} />

      {/* Attendance log: opens on the picked day (or the latest day with hours);
          not in first, late second, on time last. */}
      <div id="emp-attendance" className="scroll-mt-48">
        <AttendanceLogCard employee={employee} period={attPeriod} />
      </div>
      <p className="text-[11px]" style={{ color: MUTED, borderColor: BORDER }}>
        Labour = what payroll cost: gross pay plus employer EPF, SOCSO and EIS, outsource included. Each person's month is spread over their days by logged hours. <span style={{ color: TEAL }}>Efficiency</span> = production minutes ÷ working minutes.
      </p>

      {deptDrill && (() => {
        // Workers whose home department this is, or who logged hours here in the window.
        const logged = new Set(hourEntries.filter((e) => winDates.has(e.date) && e.departmentCode === deptDrill).map((e) => e.workerId));
        const list = rows.filter((r) => r.dept === deptDrill || logged.has(r.id));
        const hoursHere = new Map<string, number>();
        for (const e of hourEntries) if (winDates.has(e.date) && e.departmentCode === deptDrill) hoursHere.set(e.workerId, (hoursHere.get(e.workerId) ?? 0) + (Number(e.hours) || 0));
        return (
          <DashModal wide title={`${costCentreName(deptDrill)} · ${winLabel}`} subtitle="Home department or hours logged here · click a worker for each day" onClose={() => setDeptDrill(null)}>
            <div className="max-h-[60vh] overflow-y-auto">
              <table className="w-full text-[12.5px]">
                <thead><tr className="sticky top-0 bg-white text-left text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]">
                  <th className="py-1.5">Worker</th><th className="py-1.5">Home dept</th><th className="py-1.5 text-right">Hours logged here</th><th className="py-1.5 text-right">Working</th><th className="py-1.5 text-right">Production</th><th className="py-1.5 text-right">Efficiency</th>{canSalary && <th className="py-1.5 text-right">Labour</th>}
                </tr></thead>
                <tbody>
                  {list.sort((a, b) => (hoursHere.get(b.id) ?? 0) - (hoursHere.get(a.id) ?? 0)).map((r) => {
                    const v = weff(r);
                    return (
                      <tr key={r.id} className="cursor-pointer border-b border-[#F0ECE6] hover:bg-[#FAF8F4]" onClick={() => { setDeptDrill(null); setOpen(r.id); }}>
                        <td className="py-1.5">{r.name}</td>
                        <td className="py-1.5 text-[#6B7280]">{deptName(r.dept)}</td>
                        <td className="py-1.5 text-right tabular-nums">{hoursHere.has(r.id) ? `${(hoursHere.get(r.id) ?? 0).toFixed(1)} h` : "—"}</td>
                        <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.work)}</td>
                        <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.prod)}</td>
                        <td className="py-1.5 text-right font-semibold tabular-nums" style={{ color: effColor(v, target) }}>{pct(v)}</td>
                        {canSalary && <td className="py-1.5 text-right tabular-nums">{money(r.cost)}</td>}
                      </tr>
                    );
                  })}
                  {list.length === 0 && <tr><td colSpan={7} className="py-6 text-center text-[#9CA3AF]">No workers in this window.</td></tr>}
                </tbody>
              </table>
            </div>
          </DashModal>
        );
      })()}

      {tileDrill && (
        <DashModal
          wide
          title={tileDrill === "salary" ? `Labour by worker · ${winLabel}` : `Efficiency by worker · ${winLabel}`}
          subtitle={tileDrill === "salary" ? `Total ${money(winSalary)} · from payroll` : `Efficiency ${pct(peff(totals.prod, totals.work, totals.hp, totals.hw))} · earned time Ã· hours worked${totals.hw > 0 ? ` · incl. helpers` : ""}`}
          onClose={() => setTileDrill(null)}
        >
          <div className="max-h-[60vh] overflow-y-auto">
            <table className="w-full text-[12.5px]">
              <thead><tr className="sticky top-0 bg-white text-left text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]">
                <th className="py-1.5">Worker</th><th className="py-1.5">Dept</th><th className="py-1.5 text-right">Days</th><th className="py-1.5 text-right">Working</th><th className="py-1.5 text-right">Production</th><th className="py-1.5 text-right">Efficiency</th>{canSalary && <th className="py-1.5 text-right">Labour</th>}
              </tr></thead>
              <tbody>
                {[...rows].sort((a, b) => (tileDrill === "salary" ? b.cost - a.cost : (weff(a) ?? 0) - (weff(b) ?? 0))).map((r) => {
                  const v = weff(r);
                  return (
                    <tr key={r.id} className="cursor-pointer border-b border-[#F0ECE6] hover:bg-[#FAF8F4]" onClick={() => { setTileDrill(null); setOpen(r.id); }}>
                      <td className="py-1.5 text-[#1F1D1B]">{r.name}</td>
                      <td className="py-1.5 text-[#6B7280]">{deptName(r.dept)}</td>
                      <td className="py-1.5 text-right tabular-nums">{fmtN(r.daysWorked)}</td>
                      <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.work)}</td>
                      <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(r.prod)}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums" style={{ color: effColor(v, target) }}>{pct(v)}</td>
                      {canSalary && <td className="py-1.5 text-right tabular-nums">{money(r.cost)}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-[#9CA3AF]">Click a worker for each day. {tileDrill === "eff" ? "Lowest efficiency first." : "Highest salary first."}</p>
        </DashModal>
      )}

      {openWorker && (
        <DashModal title={`${openWorker.name} · ${deptName(openWorker.dept)}`} subtitle={`${winLabel} · ${fmtN(openWorker.daysWorked)} days · efficiency ${pct(weff(openWorker))}`} onClose={() => setOpen(null)}>
          <div className="max-h-[60vh] overflow-y-auto">
            <table className="w-full text-[12.5px]">
              <thead><tr className="sticky top-0 bg-white text-left text-[10.5px] uppercase tracking-wide text-[#9CA3AF] shadow-[inset_0_-1px_0_#E2DDD8]">
                <th className="py-1.5">Date</th><th className="py-1.5 text-right">Working</th><th className="py-1.5 text-right">Production</th><th className="py-1.5 text-right">Efficiency</th>{canSalary && <th className="py-1.5 text-right">Labour</th>}
              </tr></thead>
              <tbody>
                {openWorker.byDay.filter((d) => d.work > 0).map((d) => {
                  const dv = d.helper ? null : eff(d.prod, d.work);
                  return (
                    <tr key={d.date} className="border-b border-[#F0ECE6]">
                      <td className="py-1.5 text-[#1F1D1B]">{d.date}</td>
                      <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(d.work)}</td>
                      <td className="py-1.5 text-right tabular-nums text-[#6B7280]">{hrs(d.prod)}</td>
                      <td className="py-1.5 text-right font-semibold tabular-nums" style={{ color: effColor(dv, target) }}>{pct(dv)}</td>
                      {canSalary && <td className="py-1.5 text-right tabular-nums">{money(d.cost)}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </DashModal>
      )}
    </div>
  );
}

// Memoised (dashboard memo pass, 2026-12-26): pure render-skip when props are
// unchanged — no visual or behavioural change.
export const EmployeesDashboard = memo(EmployeesDashboardImpl);
