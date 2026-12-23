// payroll-drift.ts — "advances / penalties changed since these payslips were generated" (E-M6, Phase 5). Pure; same two formulas as desktop's
// PayrollTab (employees.tsx `advanceDrift` / `penaltyDrift`, ~7340-7359) and the same wording (~7808-7818). Scoped to the workers who
// have a payslip in the period, so an advance against someone with no slip does not raise a false alarm. Positive = recorded after
// generation (not yet in Net Pay); negative = removed since (no longer in Net Pay). Desktop hides both banners for an estimate month.

export type DriftAdvance = { workerId: string; amountSen?: number };
export type DriftPenalty = { status?: string; lines?: { workerId: string; amountSen?: number; payrollPeriod?: string }[] };
export type DriftSlip = { employeeId?: string; advanceDeductionSen?: number; penaltyDeductionSen?: number };

const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0);

export function advanceDrift(slips: DriftSlip[], advances: DriftAdvance[]): number {
  const payees = new Set(slips.map((s) => s.employeeId));
  const recorded = advances.reduce((sum, a) => (payees.has(a.workerId) ? sum + n(a.amountSen) : sum), 0);
  return recorded - slips.reduce((sum, s) => sum + n(s.advanceDeductionSen), 0);
}

/** `penalties` null = not loaded / not permitted → 0 (desktop returns 0 unless the response succeeded). Only APPROVED / POSTED, lines for `period`. */
export function penaltyDrift(slips: DriftSlip[], penalties: DriftPenalty[] | null, period: string): number {
  if (!penalties) return 0;
  const payees = new Set(slips.map((s) => s.employeeId));
  let expected = 0;
  for (const p of penalties) {
    if (p.status !== "APPROVED" && p.status !== "POSTED") continue;
    for (const l of p.lines ?? []) if (l.payrollPeriod === period && payees.has(l.workerId)) expected += n(l.amountSen);
  }
  return expected - slips.reduce((sum, s) => sum + n(s.penaltyDeductionSen), 0);
}

export type DriftNotice = { title: string; text: (amount: string) => string };

/** Desktop's two banners, in its words. `amount` is the formatted absolute drift. */
export const ADVANCE_NOTICE = {
  title: "Advances changed since these payslips were generated.",
  body: (drift: number, amount: string) => `${amount} of advances ${drift > 0 ? "is not yet" : "is no longer"} reflected in Net Pay. Regenerate this period on desktop to recompute it. (Approved payslips keep the figure they were signed off with.)`,
};
export const PENALTY_NOTICE = {
  title: "Worker penalties changed since these payslips were generated.",
  body: (drift: number, amount: string) => `${amount} of approved penalties ${drift > 0 ? "is not yet" : "is no longer"} reflected in Net Pay. Regenerate on desktop before approving this period.`,
};
