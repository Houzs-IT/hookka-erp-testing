import type { Env } from "../worker";
import { runSelfApply, memoizeSelfApply } from "./self-apply";

// Runtime self-apply of workers.hrms_employee_no (migration 0268): migrations are
// inert on deploy, so this is the only way the column reaches production. Await it
// before any statement that names the column. NULL = not linked to HRMS, which is
// every worker until HR fills it in, so adding it changes nothing on its own.

const HRMS_COLUMN_STATEMENTS: readonly string[] = [
  "ALTER TABLE workers ADD COLUMN IF NOT EXISTS hrms_employee_no TEXT",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_hrms_employee_no ON workers (upper(hrms_employee_no)) WHERE hrms_employee_no IS NOT NULL",
];

let hrmsColumnsPromise: Promise<void> | null = null;

export function ensureHrmsColumns(db: Env["Variables"]["DB"]): Promise<void> {
  return memoizeSelfApply(
    () => hrmsColumnsPromise,
    (p) => {
      hrmsColumnsPromise = p;
    },
    () => runSelfApply(db, "hrms-columns", [...HRMS_COLUMN_STATEMENTS]),
  );
}

export const HRMS_SELF_APPLY_STATEMENTS = HRMS_COLUMN_STATEMENTS;

/** Upper-cased and trimmed; "" means "clear the link". null = not a valid number. */
export function normalizeHrmsEmployeeNo(raw: unknown): string | null {
  if (raw === null || raw === undefined) return "";
  const s = String(raw).trim().toUpperCase();
  if (s === "") return "";
  return /^[A-Z0-9][A-Z0-9-]{1,19}$/.test(s) ? s : null;
}
