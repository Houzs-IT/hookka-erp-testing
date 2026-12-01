// ---------------------------------------------------------------------------
// dept-efficiency-allowance.ts — the DEPARTMENT efficiency allowance.
//
// Owner 2026-12-01: 「他还有一个 department 效率的，类似 Chee 的，我 set 不到给
// 他」. The per-worker efficiency allowance (efficiency-allowance.ts) pays on a
// worker's OWN efficiency. This one pays on their HOME DEPARTMENT'S efficiency:
// the figure Chee's office KPI `department_efficiency` scores on, i.e.
// Dashboard Experimental > People > Efficiency for that department and month.
//
// It mirrors the efficiency allowance exactly:
//   - per worker: dept_efficiency_allowance_sen (flat, sen) and
//     dept_efficiency_threshold_pct; 0 / 0 = off;
//   - pays the flat amount iff the department's efficiency, on the SAME
//     one-decimal figure the dashboard shows, reaches the threshold; else 0;
//   - pro-rated by days worked with the SAME (workingDays, absentDays) as the
//     efficiency allowance — it literally runs resolveEfficiencyAllowanceSen;
//   - a non-statutory bonus in the payslip's allowance bucket, added to gross
//     AFTER calcStatutory, so EPF / SOCSO / EIS / PCB never move.
//
// Helpers (杂工): a helper IS a member of their home department, exactly as
// department_efficiency counts membership (every worker whose home department
// is the one scored; the figure itself leaves helpers' minutes out, owner
// 2026-11-11). The department bonus is a team bonus on that figure, so a helper
// with the fields set is paid it like anyone else in the department. Only the
// PERSONAL efficiency allowance excludes helpers, because they have no
// personal efficiency.
// ---------------------------------------------------------------------------
import { resolveEfficiencyAllowanceSen } from "./efficiency-allowance";
import { poolEfficiencyPct, type PerfDay } from "./workforce-perf";
import { loadMonthPerfDays } from "./kpi-metrics";

interface DbLike {
  prepare(sql: string): {
    bind(...args: unknown[]): { all<T = unknown>(): Promise<{ results?: T[] }> };
    all<T = unknown>(): Promise<{ results?: T[] }>;
  };
}

export { deptAllowanceConfig, hasDeptAllowance, type DeptAllowanceFields } from "./dept-allowance-config";

/**
 * One department's efficiency for the month, one decimal — the figure
 * department_efficiency (kpi-metrics.ts) produces for the same department:
 * every worker whose home department it is, pooled with poolEfficiencyPct over
 * the month's perf days, null when nobody clocked production hours.
 */
export function deptEfficiencyPctFor(
  perfDays: readonly PerfDay[],
  workers: ReadonlyArray<{ id: string; departmentCode: string | null }>,
  deptCode: string,
  period: string,
): number | null {
  if (!deptCode) return null;
  const ids = new Set(workers.filter((w) => String(w.departmentCode ?? "") === deptCode).map((w) => String(w.id)));
  const r = poolEfficiencyPct(perfDays, ids, (d) => d.startsWith(period));
  return r.pct === null ? null : Math.round(r.pct * 10) / 10;
}

/**
 * department code → efficiency % for the month, for every department that has
 * a worker. One read of the month's perf days and one of the worker list —
 * the same two reads department_efficiency makes.
 */
export async function loadDeptEfficiencyByCode(
  db: DbLike,
  orgId: string,
  period: string,
): Promise<Map<string, number | null>> {
  const ws = await db.prepare(`SELECT id, department_code FROM workers`)
    .all<{ id: string; departmentCode: string | null }>();
  const workers = (ws.results ?? []).map((w) => ({ id: String(w.id), departmentCode: w.departmentCode ?? null }));
  const perfDays = await loadMonthPerfDays(db as never, orgId, period);
  const out = new Map<string, number | null>();
  for (const code of new Set(workers.map((w) => String(w.departmentCode ?? "")).filter(Boolean))) {
    out.set(code, deptEfficiencyPctFor(perfDays, workers, code, period));
  }
  return out;
}

/**
 * The department efficiency allowance in sen.
 *
 * Runs the efficiency allowance's own gate and proration on the department's
 * figure, so the two can never differ in rule: 0/0 = off, threshold on the
 * one-decimal figure, no figure = 0, pro-rated by (workingDays − absentDays) ÷
 * workingDays, no attendance = the full amount (the live estimate).
 */
export function resolveDeptEfficiencyAllowanceSen(
  deptPct: number | null | undefined,
  allowanceSen: number | null | undefined,
  thresholdPct: number | null | undefined,
  attendance?: { workingDays: number; absentDays: number },
): number {
  if (deptPct === null || deptPct === undefined || !Number.isFinite(deptPct)) return 0;
  return resolveEfficiencyAllowanceSen(
    { prodMinutes: 0, prodHours: 0, daysWithEntries: 0, pct: deptPct },
    allowanceSen,
    thresholdPct,
    attendance,
  );
}
