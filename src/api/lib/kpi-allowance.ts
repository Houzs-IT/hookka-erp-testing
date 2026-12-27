// ---------------------------------------------------------------------------
// kpi-allowance.ts — a factory employee's KPI payout, on their payslip.
//
// Owner 2026-12-01 / 2026-12-02 (PR #1675): the worker's KPI payout pays
// AUTOMATICALLY when the payslip is generated, exactly like the efficiency
// allowance (「不要 settle，跟效率 allowance 一样自动」):
//
//   - amount = the worker's bonus settings (their own, else their
//     department's) × the band their month score reaches — the same
//     "Earns this month" figure the KPI card shows (kpi.ts
//     workerKpiPayoutsForPayroll);
//   - pro-rated by days worked with the SAME attendance the efficiency
//     allowance uses: × (workingDaysPerMonth − absentDays) ÷ workingDaysPerMonth;
//   - a non-statutory bonus in the payslip's allowance bucket, added to gross
//     AFTER calcStatutory, so EPF / SOCSO / EIS / PCB never move;
//   - derived at generation time, never accumulated, so a regenerate pays it
//     once. payslips.kpi_allowance_sen keeps the KPI share of allowances_sen
//     for the screens that show it as its own line;
//   - both allowances stand: the efficiency allowance is untouched.
// ---------------------------------------------------------------------------

import { runSelfApply } from "./self-apply";

interface DbLike {
  prepare(sql: string): { run(): Promise<unknown> };
}

/** Runtime self-apply for the payslip column (migrations are inert on deploy). */
export const KPI_ALLOWANCE_COLUMN_DDL =
  "ALTER TABLE payslips ADD COLUMN IF NOT EXISTS kpi_allowance_sen INTEGER NOT NULL DEFAULT 0";

let _columnApplied = false;

/** Awaited before the first payslip INSERT that binds kpi_allowance_sen. */
export async function ensureKpiAllowanceColumn(db: DbLike): Promise<void> {
  if (_columnApplied) return;
  await runSelfApply(db, "kpi-allowance", [KPI_ALLOWANCE_COLUMN_DDL]);
  _columnApplied = true;
}

/** For tests — reset the memo between cases. */
export function _resetKpiAllowanceColumnMemoForTests(): void {
  _columnApplied = false;
}

/**
 * The KPI payout after attendance, in sen.
 *
 * The efficiency allowance's own proration (efficiency-allowance.ts): the
 * payslip's absent days come off the working days; no attendance passed (the
 * live estimate) = the full amount; zero working days = the full amount.
 * Owner's example: RM 300 at 24 of 26 days = 30000 × 24 ÷ 26 = 27692 sen.
 */
export function prorateKpiPayoutSen(
  earnedSen: number,
  attendance?: { workingDays: number; absentDays: number },
): number {
  const amount = Math.max(0, Math.round(Number(earnedSen) || 0));
  if (amount === 0 || !attendance) return amount;
  const workingDays = Math.max(0, Math.round(Number(attendance.workingDays) || 0));
  const absentDays = Math.max(0, Math.round(Number(attendance.absentDays) || 0));
  if (workingDays <= 0) return amount;
  const worked = Math.max(0, workingDays - absentDays);
  return Math.round((amount * worked) / workingDays);
}
