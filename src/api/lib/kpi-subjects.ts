// ---------------------------------------------------------------------------
// kpi-subjects.ts — WHO a KPI row is about: an office account, a factory
// employee, or a whole factory department.
//
// Owner 2026-12-01: 「类似 chee 的 KPI 我要 set 给员工也是啊 根据部门」. The KPI
// tables were keyed by `user_id` alone. Rather than rename that column or add a
// second key (every unique index, the ON CONFLICT targets and the payout PK
// would all have to change), the subject is carried IN the existing id:
//
//   "<users.id>"        an office account — exactly as before, untouched
//   "worker:<workers.id>" a factory employee
//   "dept:<CODE>"       every active worker of a department, now and later
//
// Why this is the least risky choice:
//   - No column is renamed or added, so no stored row changes meaning and no
//     index changes. An existing office row reads exactly as it did.
//   - A users.id never starts with "worker:" or "dept:" (they are generated
//     ids), so the three can never collide in the shared unique indexes.
//   - GET /api/kpi/me takes the id off the session, which is always a plain
//     users.id, so it can never resolve to a worker or a department.
//
// The `workers` table has no org_id (migration 0087 left it single-org), so
// workers belong to the default org. Worker and department subjects are only
// offered to that org; any other org gets none rather than Hookka's.
// ---------------------------------------------------------------------------
import { DEFAULT_ORG_ID } from "./tenant";

export const WORKER_SUBJECT_PREFIX = "worker:";
export const DEPT_SUBJECT_PREFIX = "dept:";

export type KpiSubject =
  | { type: "user"; id: string }
  | { type: "worker"; id: string; workerId: string }
  | { type: "dept"; id: string; deptCode: string };

const DEPT_CODE_RE = /^[A-Z0-9_]+$/;

/** The stored id of a factory employee. */
export function workerSubjectId(workerId: string): string {
  return `${WORKER_SUBJECT_PREFIX}${workerId}`;
}

/** The stored id of a department-wide assignment. */
export function deptSubjectId(code: string): string {
  return `${DEPT_SUBJECT_PREFIX}${String(code).trim().toUpperCase()}`;
}

/**
 * Read a subject id. Null for an empty or malformed worker / department id,
 * so a route can refuse it instead of storing a row nobody will ever match.
 * Anything without a prefix is an office account, exactly as before.
 */
export function parseSubjectId(raw: unknown): KpiSubject | null {
  const id = String(raw ?? "").trim();
  if (!id) return null;
  if (id.startsWith(WORKER_SUBJECT_PREFIX)) {
    const workerId = id.slice(WORKER_SUBJECT_PREFIX.length).trim();
    return workerId ? { type: "worker", id: workerSubjectId(workerId), workerId } : null;
  }
  if (id.startsWith(DEPT_SUBJECT_PREFIX)) {
    const code = id.slice(DEPT_SUBJECT_PREFIX.length).trim().toUpperCase();
    return code && DEPT_CODE_RE.test(code) ? { type: "dept", id: deptSubjectId(code), deptCode: code } : null;
  }
  return { type: "user", id };
}

/** Worker and department subjects exist only for the org the workers belong to. */
export function workerSubjectsAllowed(orgId: string): boolean {
  return orgId === DEFAULT_ORG_ID;
}

/** One stored assignment row, as kpi.ts reads it. */
export interface SubjectAssignmentRow {
  kpiKey: string;
  target: number;
  weight: number;
  isActive: boolean;
  scope: string | null;
}

export type EffectiveAssignment<T extends SubjectAssignmentRow = SubjectAssignmentRow> = T & {
  /** Where the line came from: the worker's own row, or their department's. */
  source: "PERSONAL" | "DEPARTMENT";
};

/**
 * A worker's effective KPIs: their department's assignments, overlaid with
 * their own rows.
 *
 * Department-level assignment (chosen over a one-off bulk copy) so a worker
 * who joins the department later is covered without anyone remembering to
 * re-assign, and a change of target for the department is one edit.
 *
 *   - An inactive department row is ignored (the department was taken off it).
 *   - The worker's own row for the same KPI WINS, whatever the department says:
 *     a different target / weight / scope is an override, and an INACTIVE own
 *     row excludes this one worker from the department's KPI.
 *   - A worker's own row for a KPI the department does not hold is simply an
 *     individual assignment, as for an office account.
 */
export function mergeWorkerAssignments<T extends SubjectAssignmentRow>(
  deptRows: T[],
  ownRows: T[],
): Map<string, EffectiveAssignment<T>> {
  const out = new Map<string, EffectiveAssignment<T>>();
  for (const r of deptRows) {
    if (r.isActive === false) continue;
    out.set(String(r.kpiKey), { ...r, source: "DEPARTMENT" });
  }
  for (const r of ownRows) {
    out.set(String(r.kpiKey), { ...r, source: "PERSONAL" });
  }
  return out;
}

/** A factory employee as the KPI page lists them. */
export interface KpiWorker {
  id: string;
  name: string;
  empNo: string;
  departmentCode: string;
  departmentName: string;
  joinDate: string | null;
  resignedAt: string | null;
  /** workers.status — for the payroll-month rule (payrollEligibleInMonth). */
  status?: string | null;
}

/**
 * How many current workers a department-wide assignment reaches, after the
 * workers excluded by their own inactive row. Shown before saving and on the
 * Library chip, so "applies to 14 people" is never a guess.
 */
export function deptReach(
  workers: Array<Pick<KpiWorker, "id" | "departmentCode">>,
  deptCode: string,
  excludedWorkerIds: Set<string> = new Set(),
): { total: number; excluded: number; applies: number } {
  const inDept = workers.filter((w) => w.departmentCode === deptCode);
  const excluded = inDept.filter((w) => excludedWorkerIds.has(w.id)).length;
  return { total: inDept.length, excluded, applies: inDept.length - excluded };
}

/**
 * On the payroll for `period` (YYYY-MM)? The SAME rule payslips.ts uses to
 * decide who gets a payslip that month, so KPI settling can never pick a
 * different set of people than payroll pays:
 *
 *   not a TEST account, AND
 *   (ACTIVE, OR RESIGNED / INACTIVE with resignedAt inside the month), AND
 *   joined on or before the month's last day (no join date = always).
 *
 * SQL twin: payrollEligibleSql in kpi.ts; drift guard in
 * tests/kpi-settle-hardening.test.mjs against payslips.ts.
 */
export function payrollEligibleInMonth(
  w: { empNo?: string | null; status?: string | null; resignedAt?: string | null; joinDate?: string | null },
  period: string,
): boolean {
  if (String(w.empNo ?? "").startsWith("TEST")) return false;
  const status = String(w.status ?? "").toUpperCase();
  const left = String(w.resignedAt ?? "");
  const onPayroll =
    status === "ACTIVE" || ((status === "RESIGNED" || status === "INACTIVE") && left.startsWith(`${period}-`));
  if (!onPayroll) return false;
  const [y, m] = period.split("-").map(Number);
  const last = `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
  const join = String(w.joinDate ?? "").slice(0, 10);
  return !join || join <= last;
}

/** "Factory · Upholstery" — the group a worker is listed under. */
export function factoryGroupLabel(departmentName: string | null | undefined): string {
  const name = String(departmentName ?? "").trim();
  return name ? `Factory · ${name}` : "Factory · No department";
}
