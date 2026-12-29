// The small part of the dashboard feed every tab needs (?sections=summary): the
// newest day with sales, for the period picker, and the counts behind "Today's
// problems". Worked out here from the caller's own (already redacted) feed, so
// opening a tab no longer downloads four sections to show five numbers. The
// wording and colours of the tiles stay in src/pages/dashboards/use-problem-tiles.ts.
import { todayYmdMY } from "../../lib/utils";
import type { OverdueSetsSummary } from "./customer-overdue-sets";
import { countsOn, isOutsourced } from "../../pages/dashboards/dashboard-shared-lib";

/** What the summary reads out of the feed. A section the caller may not see is null. */
export type SummaryFeed = {
  sales?: { byDay?: { date: string }[]; overdueSets?: OverdueSetsSummary | null } | null;
  production?: { orders?: { risk?: string | null; stagesDone: number; stagesTotal: number; currentDept: string | null }[] } | null;
  service?: { cases?: { daysOverdue: number }[] } | null;
  employee?: {
    workers?: { id: string; name: string | null; empNo?: string | null; countsToHeadcount: boolean }[];
    attendance?: { employeeId: string | null; date: string | null; clockIn: string | null; clockOut: string | null }[];
    performance?: { byDay?: { date: string; workers?: { workerId: string; workingMinutes: number; productionMinutes: number }[] }[] };
  } | null;
};

export type DashboardSummary = {
  /** Newest day that carries sales ("" when there is none, or no Sales access). */
  latestDay: string;
  overdueOrders: { live: number; finished: number; worstDept: string | null; worstCount: number } | null;
  overdueSets: { totalSets: number; totalOrders: number; worst: { customerName: string; sets: number } | null } | null;
  absent: { day: string; count: number; roster: number; names: (string | null)[] } | null;
  efficiency: { day: string; workingMinutes: number; productionMinutes: number; low: number } | null;
  serviceOverdue: number | null;
};

export const LOW_EFF_PCT = 75;

function overdueOrders(prod: SummaryFeed["production"]): DashboardSummary["overdueOrders"] {
  if (!prod?.orders) return null;
  // Overdue = past the customer's date AND still being made. An order whose
  // every stage is finished is done on the floor — its status just hasn't
  // been closed — so it is counted apart (owner audit 2026-10-17: 10 of 68).
  const late = prod.orders.filter((o) => o.risk === "critical");
  const live = late.filter((o) => !(o.stagesTotal > 0 && o.stagesDone >= o.stagesTotal));
  const by = new Map<string, number>();
  for (const o of live) by.set(o.currentDept ?? "—", (by.get(o.currentDept ?? "—") ?? 0) + 1);
  const worst = [...by.entries()].sort((x, y) => y[1] - x[1])[0];
  return { live: live.length, finished: late.length - live.length, worstDept: worst?.[0] ?? null, worstCount: worst?.[1] ?? 0 };
}

function overdueSets(sets: OverdueSetsSummary | null | undefined): DashboardSummary["overdueSets"] {
  if (!sets) return null;
  const [w] = sets.customers;
  return { totalSets: sets.totalSets, totalOrders: sets.totalOrders, worst: w ? { customerName: w.customerName, sets: w.overdueSets } : null };
}

function absent(emp: SummaryFeed["employee"]): DashboardSummary["absent"] {
  if (!emp?.attendance || !emp.workers) return null;
  // Not in: headcount workers (not outsourced, has ever clocked in — a
  // view-only login is not a worker) with no clock record on the latest
  // day anyone clocked in. Same rule as the Employees attendance log.
  const clocked = emp.attendance.filter((r) => r.date && (r.clockIn || r.clockOut));
  const day = clocked.reduce((m, r) => (r.date! > m ? r.date! : m), "");
  if (!day) return null;
  const ever = new Set(clocked.map((r) => r.employeeId));
  const inDay = new Set(clocked.filter((r) => r.date === day).map((r) => r.employeeId));
  const roster = emp.workers.filter((w) => countsOn(w, day) && !isOutsourced(w) && ever.has(w.id));
  const out = roster.filter((w) => !inDay.has(w.id));
  return { day, count: out.length, roster: roster.length, names: out.slice(0, 2).map((w) => w.name) };
}

function efficiency(emp: SummaryFeed["employee"]): DashboardSummary["efficiency"] {
  const days = [...(emp?.performance?.byDay ?? [])]
    .filter((d) => (d.workers ?? []).some((w) => w.workingMinutes > 0))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
  // Hours keyed ahead of their day do not move the tile past today while an earlier day has some.
  const today = todayYmdMY();
  const latest = days.find((d) => d.date <= today) ?? days[0];
  if (!latest) return null;
  // Owner 2026-12-09 「helper 也要有output的」: helpers count too (Overall).
  const ws = latest.workers ?? [];
  return {
    day: latest.date,
    workingMinutes: ws.reduce((a, w) => a + w.workingMinutes, 0),
    productionMinutes: ws.reduce((a, w) => a + w.productionMinutes, 0),
    low: ws.filter((w) => w.workingMinutes >= 60 && (w.productionMinutes / w.workingMinutes) * 100 < LOW_EFF_PCT).length,
  };
}

export function buildDashboardSummary(feed: SummaryFeed): DashboardSummary {
  return {
    latestDay: (feed.sales?.byDay ?? []).reduce((m, d) => (d.date > m ? d.date : m), ""),
    overdueOrders: overdueOrders(feed.production),
    overdueSets: overdueSets(feed.sales?.overdueSets),
    absent: absent(feed.employee),
    efficiency: efficiency(feed.employee),
    serviceOverdue: feed.service?.cases ? feed.service.cases.filter((c) => c.daysOverdue > 0).length : null,
  };
}
