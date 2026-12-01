// ---------------------------------------------------------------------------
// kpi-allowance.ts — a factory employee's KPI payout, on their payslip.
//
// Owner 2026-12-01 (PR #1675): the worker's KPI payout flows AUTOMATICALLY
// into the payslip as its own line, "KPI allowance", exactly like the
// efficiency allowance:
//
//   - a PURE non-statutory bonus, added to gross AFTER calcStatutory, so it
//     never moves EPF / SOCSO / EIS / PCB (the statutory basis in payslips.ts
//     is labor.payroll.grossSen, which excludes every allowance);
//   - paid ONLY for a SETTLED KPI month: the amount is read from
//     kpi_settlements, the snapshot written when Super Admin settles the month
//     on the KPI page. An open month has no row and pays 0;
//   - DERIVED, never accumulated: every generate / regenerate reads the same
//     settled figure, so regenerating a payslip cannot pay it twice;
//   - both allowances stand: the efficiency allowance is untouched, and a
//     production-efficiency KPI on the card also pays through here (owner:
//     no dedupe);
//   - workers only: the subject is "worker:<id>" (a worker covered by a
//     department rule is settled under their own id). Office accounts are not
//     on worker payslips.
//
// It rides INSIDE payslips.allowances_sen (so gross, net and every total that
// reads allowances stay right), with kpi_allowance_sen saying how much of it
// is KPI, the same arrangement piece wages use (outsource-piece.ts).
// ---------------------------------------------------------------------------
import { DEFAULT_ORG_ID } from "./tenant";
import { WORKER_SUBJECT_PREFIX } from "./kpi-subjects";

interface DbLike {
  prepare(sql: string): {
    bind(...args: unknown[]): {
      all<T = unknown>(): Promise<{ results?: T[] }>;
      run(): Promise<unknown>;
    };
    run(): Promise<unknown>;
  };
}

/** Runtime self-apply for the payslip column (migrations are inert on deploy). */
export const KPI_ALLOWANCE_COLUMN_DDL =
  "ALTER TABLE payslips ADD COLUMN IF NOT EXISTS kpi_allowance_sen INTEGER NOT NULL DEFAULT 0";

let _columnApplied = false;

/** Awaited before the first payslip INSERT that binds kpi_allowance_sen. */
export async function ensureKpiAllowanceColumn(db: DbLike): Promise<void> {
  if (_columnApplied) return;
  await db.prepare(KPI_ALLOWANCE_COLUMN_DDL).run();
  _columnApplied = true;
}

/** For tests — reset the memo between cases. */
export function _resetKpiAllowanceColumnMemoForTests(): void {
  _columnApplied = false;
}

/**
 * workers.id → settled KPI payout in sen, for one month.
 *
 * Only settled months have a row, so an open month returns an empty map and
 * every worker's KPI allowance is 0. A database where nobody has ever settled
 * a month has no kpi_settlements table yet; that reads as "nothing settled".
 */
export async function loadSettledKpiAllowanceSen(
  db: DbLike,
  period: string,
  orgId: string = DEFAULT_ORG_ID,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let rows: Array<{ subjectId: string; payoutSen: number | string | null }> = [];
  try {
    const res = await db
      .prepare(
        `SELECT subject_id AS "subjectId", payout_sen AS "payoutSen"
           FROM kpi_settlements
          WHERE org_id = ? AND period = ? AND subject_id LIKE 'worker:%'`,
      )
      .bind(orgId, period)
      .all<{ subjectId: string; payoutSen: number | string | null }>();
    rows = res.results ?? [];
  } catch {
    return out;
  }
  for (const r of rows) {
    const id = String(r.subjectId ?? "");
    if (!id.startsWith(WORKER_SUBJECT_PREFIX)) continue;
    const sen = Math.round(Number(r.payoutSen) || 0);
    if (sen > 0) out.set(id.slice(WORKER_SUBJECT_PREFIX.length), sen);
  }
  return out;
}
