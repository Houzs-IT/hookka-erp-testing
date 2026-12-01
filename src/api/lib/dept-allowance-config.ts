// ---------------------------------------------------------------------------
// dept-allowance-config.ts — the two per-worker department efficiency
// allowance fields, read dual-keyed. Kept apart from dept-efficiency-
// allowance.ts so the workers route does not load the efficiency metrics.
// ---------------------------------------------------------------------------
/** The two per-worker fields (camelCase rows from the adapter, snake as a fallback). */
export interface DeptAllowanceFields {
  deptEfficiencyAllowanceSen?: number | null;
  dept_efficiency_allowance_sen?: number | null;
  deptEfficiencyThresholdPct?: number | null;
  dept_efficiency_threshold_pct?: number | null;
}

export function deptAllowanceConfig(w: DeptAllowanceFields): { allowanceSen: number; thresholdPct: number } {
  return {
    allowanceSen: Math.round(Number(w.deptEfficiencyAllowanceSen ?? w.dept_efficiency_allowance_sen ?? 0) || 0),
    thresholdPct: Number(w.deptEfficiencyThresholdPct ?? w.dept_efficiency_threshold_pct ?? 0) || 0,
  };
}

/** Is a department allowance configured at all (both fields above 0)? */
export function hasDeptAllowance(w: DeptAllowanceFields): boolean {
  const c = deptAllowanceConfig(w);
  return c.allowanceSen > 0 && c.thresholdPct > 0;
}
