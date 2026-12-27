import { useMemo } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { useKeptMany } from "@/lib/use-kept-many";
import { costByWorkerDaySen, costByWorkerDayDeptSen, type CostWorker } from "@/lib/labor-day-cost";
import type { LabourMonth } from "@/lib/labour-to-date";
import { keepDaysWithin, scaleLabourToPayroll, wholeMonthsAround } from "@/lib/labour-to-payroll";
import type { PayRuleVersion } from "@/lib/pay-rules";

// Labour cost over a date range, one entry per worker-day (`workerId|date` →
// sen). Used by the merged dashboard's Employees tab and the Output & Cost
// ratios so both print the same labour figure. Each person's month comes from
// payroll (a running month: labour to date), so the totals are the real cost;
// the logged hours only say which day it belongs to (lib/labour-to-payroll.ts).
// Fetches nothing unless `enabled` (callers pass the payroll permission).
type Entry = { workerId: string; date: string; hours: number | string; departmentCode?: string | null };

function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.slice(0, 7).split("-").map(Number);
  const end = to.slice(0, 7);
  for (let guard = 0; guard < 36; guard++) {
    const ym = `${y}-${String(m).padStart(2, "0")}`;
    if (ym > end) break;
    out.push(ym);
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

export const salaryRatesUrl = (ym: string) => `/api/workers/salary/effective?period=${ym}`;
/** Whole months: a month's payroll is spread over all its logged hours. */
export function hourEntriesUrl(from: string, to: string): string {
  const months = wholeMonthsAround(from, to);
  return `/api/working-hour-entries?from=${months.from}&to=${months.to}`;
}

export function useLabourCost(from: string, to: string, enabled: boolean): { byWorkerDay: Map<string, number>; byWorkerDayDept: Map<string, number>; entries: Entry[]; months: LabourMonth[]; ready: boolean } {
  const on = enabled && !!from && !!to;
  const { data: workersResp } = useCachedJson<{ data?: (CostWorker & { id: string })[] }>(on ? "/api/workers" : null);
  const { data: entriesResp } = useCachedJson<{ data?: Entry[] }>(on ? hourEntriesUrl(from, to) : null);
  const { data: holResp } = useCachedJson<{ data?: string[] }>(on ? "/api/kv-config/public_holidays" : null);
  const { data: rulesResp } = useCachedJson<{ data?: { versions?: PayRuleVersion[] } }>(on ? "/api/pay-rules" : null);
  const monthsKey = on ? monthsBetween(from, to).join(",") : "";
  const { data: labourResp, failure: labourFailure } = useCachedJson<{ data?: LabourMonth[] }>(monthsKey ? `/api/dashboard/prototype/labour?months=${monthsKey}` : null);
  const labourMonths = useMemo(() => (monthsKey ? monthsKey.split(",") : []), [monthsKey]);
  const { answers: salaries } = useKeptMany<{ data?: Record<string, number> }>(labourMonths.map(salaryRatesUrl));

  const logged = useMemo(() => {
    const workers = workersResp?.data ?? [];
    const entries = entriesResp?.data ?? [];
    if (!on || !salaries || workers.length === 0 || entries.length === 0) return null;
    const input = {
      workers,
      entries,
      effSalaryByMonth: Object.fromEntries(labourMonths.map((ym, i) => [ym, salaries[i]?.data?.data ?? {}])),
      holidays: Array.isArray(holResp?.data) ? holResp!.data! : [],
      payRuleVersions: rulesResp?.data?.versions ?? [],
    };
    return { days: costByWorkerDaySen(input), depts: costByWorkerDayDeptSen(input) };
  }, [on, salaries, labourMonths, workersResp, entriesResp, holResp, rulesResp]);
  const months = useMemo(() => labourResp?.data ?? [], [labourResp]);
  const scaled = useMemo(() => {
    if (!logged) return null;
    const home = new Map((workersResp?.data ?? []).map((w) => [w.id, (w as { departmentCode?: string | null }).departmentCode]));
    return scaleLabourToPayroll(logged.days, logged.depts, months, (id) => home.get(id));
  }, [logged, months, workersResp]);
  const byWorkerDay = useMemo(() => (scaled ? keepDaysWithin(scaled.byWorkerDay, from, to) : new Map<string, number>()), [scaled, from, to]);
  const byWorkerDayDept = useMemo(() => (scaled ? keepDaysWithin(scaled.byWorkerDayDept, from, to) : new Map<string, number>()), [scaled, from, to]);
  const entries = useMemo(() => (entriesResp?.data ?? []).filter((entry) => entry.date.slice(0, 10) >= from && entry.date.slice(0, 10) <= to), [entriesResp, from, to]);
  // Not ready until the payroll figures answered, or the first paint is the
  // logged-hours number and then jumps. A refused read falls back to logged.
  return { byWorkerDay, byWorkerDayDept, entries, months, ready: byWorkerDay.size > 0 && (!!labourResp || !!labourFailure) };
}
