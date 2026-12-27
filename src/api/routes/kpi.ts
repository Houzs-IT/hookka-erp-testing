// ---------------------------------------------------------------------------
// kpi.ts — the KPI module.
//
// Owner 2026-08-06: "直接 assign 到他的户口，只有他自己可以看得到 … 这部分只有
// Super Admin 可以操作."
//
// So there are two audiences and they are separated at the ROUTE, not in the
// page:
//   GET  /api/kpi/me              — my own card. Any signed-in user.
//   GET  /api/kpi/users/:id       — someone else's. SUPER_ADMIN only.
//   GET  /api/kpi/catalog         — what KPIs exist. SUPER_ADMIN only.
//   GET  /api/kpi/assignments/:id — what a person is measured on. SUPER_ADMIN.
//   PUT  /api/kpi/assignments/:id — set it. SUPER_ADMIN only.
//
// `/me` reads the caller's own id off the context and NEVER takes a user id
// from the request. A page that asks "whose card?" is one query-string edit
// away from being everyone's card.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requireSuperAdmin } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { ensureKpiTables } from "../lib/ensure-kpi-tables";
import { freshReads } from "../lib/db-reads";
import {
  KPI_CATALOG,
  GATE_FAIL_CAP,
  DEFAULT_PAYOUT,
  DEFAULT_PAYOUT_BANDS,
  bandFor,
  attainment,
  penaltyParts,
  deliveryBreakdown,
  editableRules,
  withRules,
  kpiByKey,
  kpisForRole,
  payoutSen,
  type KpiDef,
  type KpiRules,
  type PayoutSettings,
} from "../lib/kpi-catalog";
import {
  computeMetric,
  parseEfficiencyScope,
  formatEfficiencyScope,
  checklistProgress,
  surveyMean,
  manualRating,
  type MetricResult,
} from "../lib/kpi-metrics";
import {
  parseSubjectId,
  workerSubjectId,
  deptSubjectId,
  workerSubjectsAllowed,
  mergeWorkerAssignments,
  deptReach,
  factoryGroupLabel,
  payrollEligibleInMonth,
  WORKER_SUBJECT_PREFIX,
  DEPT_SUBJECT_PREFIX,
  type KpiWorker,
} from "../lib/kpi-subjects";
import {
  computeWorkerMetric,
  isWorkerOnlyKpi,
  memoPerRequest,
  onlyWorker,
  WORKER_AUTO_KPIS,
  WORKER_ONLY_FOR_USER,
} from "../lib/kpi-worker-metrics";
import { employedOnParams, employedOnSql } from "../../lib/employment";
import { prorateKpiPayoutSen } from "../lib/kpi-allowance";
import { DEFAULT_ORG_ID } from "../lib/tenant";
import { todayYmdMY, monthYmdMY } from "../../lib/utils";
import { refCached } from "../lib/ref-cache";
import {
  newSurveyToken,
  surveyLinkUrl,
  clampTokenDays,
} from "../lib/kpi-survey-token";
import { isNoAnswer } from "../lib/supabase-compat";

const app = new Hono<Env>();

const ctxGet = (c: Context<Env>, k: string): string =>
  (c as unknown as { get: (k: string) => string | undefined }).get(k) ?? "";

/** YYYY-MM, defaulting to the current month. */
function periodOf(c: Context<Env>): string {
  const p = (c.req.query("period") ?? "").trim();
  return /^\d{4}-\d{2}$/.test(p) ? p : monthYmdMY();
}

interface AssignmentRow {
  kpiKey: string;
  target: number;
  weight: number;
  isActive: boolean;
  /** production_efficiency only: the department it is scored on. Empty = Overall. */
  scope: string | null;
}

async function loadAssignments(
  c: Context<Env>,
  userId: string,
): Promise<Map<string, AssignmentRow>> {
  const res = await c.var.DB.prepare(
    `SELECT kpiKey, target, weight, isActive, scope FROM kpi_assignments
      WHERE userId = ? AND orgId = ?`,
  )
    .bind(userId, getOrgId(c))
    .all<AssignmentRow>();
  const m = new Map<string, AssignmentRow>();
  for (const r of res.results ?? []) m.set(String(r.kpiKey), r);
  return m;
}

// ---- Factory employees (owner 2026-12-01) ---------------------------------
//
// A worker is a KPI subject "worker:<id>"; a department-wide assignment is
// "dept:<CODE>" (src/api/lib/kpi-subjects.ts). Everything below is reached only
// from Super-Admin routes. /me never gets here: it passes no worker.

type AssignedLine = AssignmentRow & { source?: "PERSONAL" | "DEPARTMENT" };

interface WorkerDbRow {
  id: string;
  name: string | null;
  empNo: string | null;
  departmentCode: string | null;
  joinDate: string | null;
  resignedAt: string | null;
  status: string | null;
}

/** code → name for every department. Shared across a request. */
function departmentNames(c: Context<Env>): Promise<Map<string, string>> {
  return memoPerRequest(c, "kpi:depts", async () => {
    const res = await c.var.DB.prepare(`SELECT code, name FROM departments`)
      .bind()
      .all<{ code: string; name: string | null }>();
    const m = new Map<string, string>();
    for (const d of res.results ?? []) m.set(String(d.code), String(d.name ?? d.code));
    return m;
  });
}

function toKpiWorker(r: WorkerDbRow, depts: Map<string, string>): KpiWorker {
  const code = String(r.departmentCode ?? "");
  return {
    id: String(r.id),
    name: String(r.name ?? r.empNo ?? r.id),
    empNo: String(r.empNo ?? ""),
    departmentCode: code,
    departmentName: depts.get(code) ?? code,
    joinDate: r.joinDate ?? null,
    status: r.status ?? null,
    resignedAt: r.resignedAt ?? null,
  };
}

/**
 * ACTIVE factory employees employed today (the one employment rule, minus test
 * accounts), for the dropdown, People and the department counts. Empty for an
 * org the workers table does not belong to.
 */
function loadActiveWorkers(c: Context<Env>): Promise<KpiWorker[]> {
  return memoPerRequest(c, "kpi:workers", async () => {
    if (!workerSubjectsAllowed(getOrgId(c))) return [];
    const depts = await departmentNames(c);
    const res = await c.var.DB.prepare(
      `SELECT w.id, w.name, w.empNo, w.departmentCode, w.joinDate, w.resignedAt, w.status
         FROM workers w
        WHERE w.status = 'ACTIVE' AND ${employedOnSql("w")}
        ORDER BY w.name`,
    )
      .bind(...employedOnParams(todayYmdMY()))
      .all<WorkerDbRow>();
    return (res.results ?? []).map((r) => toKpiWorker(r, depts));
  });
}

/**
 * The factory employees on the payroll for `period`: payslips.ts's own rule
 * (payrollEligibleInMonth). People and the payroll KPI allowance use this, so a
 * worker who resigned during a past month is still listed and paid for it,
 * and one who joined after it is not.
 */
function loadWorkersForMonth(c: Context<Env>, period: string): Promise<KpiWorker[]> {
  return memoPerRequest(c, `kpi:workers-in:${period}`, async () => {
    if (!workerSubjectsAllowed(getOrgId(c))) return [];
    const [y, m] = period.split("-").map(Number);
    const last = `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    const depts = await departmentNames(c);
    const res = await c.var.DB.prepare(
      `SELECT w.id, w.name, w.empNo, w.departmentCode, w.joinDate, w.resignedAt, w.status
         FROM workers w
        WHERE w.empNo NOT LIKE 'TEST%'
          AND (w.status = 'ACTIVE' OR (w.status IN ('RESIGNED','INACTIVE') AND w.resignedAt LIKE ?))
          AND (w.joinDate IS NULL OR w.joinDate = '' OR substr(w.joinDate::text, 1, 10) <= ?)
        ORDER BY w.name`,
    )
      .bind(`${period}-%`, last)
      .all<WorkerDbRow>();
    // The pure twin re-checks every row, so a lenient driver cannot widen it.
    return (res.results ?? [])
      .filter((r) => payrollEligibleInMonth(r, period))
      .map((r) => toKpiWorker(r, depts));
  });
}

/**
 * "After attendance" for a worker's card: the payout × days worked ÷ working
 * days, the rule the payslip applies (kpi-allowance.ts prorateKpiPayoutSen).
 * Uses the month's payslip when one exists (its own working / absent days);
 * otherwise the figure is worked out when the payslip is made.
 */
async function afterAttendanceFor(
  c: Context<Env>,
  workerId: string,
  period: string,
  earnedSen: number,
): Promise<{ workingDays: number; absentDays: number; amountSen: number; payslipStatus: string } | null> {
  try {
    const row = await c.var.DB.prepare(
      `SELECT status, workingDays, absentDays FROM payslips WHERE employeeId = ? AND period = ? LIMIT 1`,
    )
      .bind(workerId, period)
      .first<{ status: string; workingDays: number; absentDays: number }>();
    if (!row) return null;
    const att = { workingDays: Number(row.workingDays) || 0, absentDays: Number(row.absentDays) || 0 };
    return { ...att, amountSen: prorateKpiPayoutSen(earnedSen, att), payslipStatus: String(row.status ?? "") };
  } catch {
    return null;
  }
}

/** The request's org, or the default org when the caller set none. */
function orgIdOrDefault(c: Context<Env>): string {
  const v = (c as unknown as { get: (k: string) => unknown }).get("orgId");
  return typeof v === "string" && v ? v : DEFAULT_ORG_ID;
}

/** A worker row as payroll holds it (payslips.ts / labour-projection.ts / worker.ts). */
export interface PayrollWorkerRef {
  id: string;
  name?: string | null;
  empNo?: string | null;
  departmentCode?: string | null;
  joinDate?: string | null;
  resignedAt?: string | null;
  status?: string | null;
}

/**
 * Each worker's KPI payout for the month, in sen, BEFORE attendance — for
 * payroll (owner 2026-12-02: 「不要 settle，跟效率 allowance 一样自动」).
 *
 * Called while the payslip is generated (and for the projected estimate, the
 * labour projection and the worker's own live estimate), exactly where the
 * efficiency allowance is resolved; the caller pro-rates it with the same
 * attendance (prorateKpiPayoutSen). Derived every time, never stored first,
 * so a regenerate cannot pay it twice.
 *
 * Only workers who carry a KPI (their own row or their department's) are
 * computed; with no worker KPI anywhere this is one read and returns an empty
 * map, so payroll for everyone else is unchanged. Office accounts are never
 * here: payroll passes workers only.
 */
export async function workerKpiPayoutsForPayroll(
  c: Context<Env>,
  period: string,
  workers: PayrollWorkerRef[],
  /** Asks who holds a KPI together with the caller's other questions (joinedReads). */
  reads: D1Database = c.var.DB,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  let holders: Set<string>;
  try {
    // Worker / department subjects exist only for the default org (workers
    // have no org_id), so this read needs no org of its own.
    const res = await reads.prepare(
      `SELECT DISTINCT userId AS "subjectId" FROM kpi_assignments
        WHERE isActive = TRUE AND (userId LIKE 'worker:%' OR userId LIKE 'dept:%')`,
    ).all<{ subjectId: string }>();
    holders = new Set((res.results ?? []).map((r) => String(r.subjectId)));
  } catch (e) {
    if (isNoAnswer(e)) throw e; // a payslip without the KPI pay is a wrong payslip
    return out; // no KPI tables yet: nobody carries a KPI
  }
  if (holders.size === 0) return out;
  // Payroll may run without a request org (the onboarding hook, tests).
  if (!(c as unknown as { get: (k: string) => unknown }).get("orgId")) {
    (c as unknown as { set: (k: string, v: unknown) => void }).set("orgId", orgIdOrDefault(c));
  }
  await ensureKpiTables(c.var.DB);
  if (workers.length === 1) onlyWorker(c, workers[0].id);
  const depts = await departmentNames(c);
  for (const w of workers) {
    const code = String(w.departmentCode ?? "");
    if (!holders.has(workerSubjectId(w.id)) && !(code && holders.has(deptSubjectId(code)))) continue;
    const kw = toKpiWorker(
      {
        id: w.id, name: w.name ?? null, empNo: w.empNo ?? null, departmentCode: code || null,
        joinDate: w.joinDate ?? null, resignedAt: w.resignedAt ?? null, status: w.status ?? null,
      },
      depts,
    );
    const card = await buildCard(c, workerSubjectId(w.id), "WORKER", period, kw);
    if (card.payout.earnedSen > 0) out.set(w.id, card.payout.earnedSen);
  }
  return out;
}

/** One worker by id, whatever their status (a past month stays viewable). */
async function loadWorker(c: Context<Env>, workerId: string): Promise<KpiWorker | null> {
  if (!workerSubjectsAllowed(getOrgId(c))) return null;
  const row = await c.var.DB.prepare(
    `SELECT id, name, empNo, departmentCode, joinDate, resignedAt, status FROM workers WHERE id = ?`,
  )
    .bind(workerId)
    .first<WorkerDbRow>();
  return row ? toKpiWorker(row, await departmentNames(c)) : null;
}

/** The worker's effective KPIs: department rows overlaid with their own. */
async function loadWorkerAssignments(
  c: Context<Env>,
  worker: KpiWorker,
): Promise<Map<string, AssignedLine>> {
  const own = await loadAssignments(c, workerSubjectId(worker.id));
  const dept = worker.departmentCode
    ? await memoPerRequest(c, `kpi:dept-rows:${worker.departmentCode}`, () =>
        loadAssignments(c, deptSubjectId(worker.departmentCode)),
      )
    : new Map<string, AssignmentRow>();
  return mergeWorkerAssignments([...dept.values()], [...own.values()]);
}

/**
 * Refuse a worker / department id that does not resolve, on the routes that
 * take a person's id in the body or path. A plain office id returns null and
 * is handled exactly as before. `allowDept` is for the assign route only:
 * a department has no card, payout, rating or checklist of its own.
 */
async function rejectBadSubject(
  c: Context<Env>,
  rawId: string,
  allowDept = false,
): Promise<Response | null> {
  if (!rawId.startsWith(WORKER_SUBJECT_PREFIX) && !rawId.startsWith(DEPT_SUBJECT_PREFIX)) return null;
  const s = parseSubjectId(rawId);
  if (!s || s.type === "user") return c.json({ success: false, error: `Invalid person: ${rawId}` }, 400);
  if (!workerSubjectsAllowed(getOrgId(c))) {
    return c.json({ success: false, error: "Factory employees are not available for this company" }, 400);
  }
  if (s.type === "dept") {
    if (!allowDept) return c.json({ success: false, error: "Pick a person, not a department" }, 400);
    if (!(await departmentNames(c)).has(s.deptCode)) {
      return c.json({ success: false, error: `Unknown department: ${s.deptCode}` }, 400);
    }
    return null;
  }
  if (!(await loadWorker(c, s.workerId))) {
    return c.json({ success: false, error: `Unknown worker: ${s.workerId}` }, 404);
  }
  return null;
}

/** The company's saved scoring numbers, per KPI. Missing or broken = defaults. */
async function loadRules(c: Context<Env>, db = c.var.DB): Promise<Map<string, KpiRules>> {
  const res = await db.prepare(
    `SELECT kpiKey, rules FROM kpi_rule_settings WHERE orgId = ?`,
  )
    .bind(getOrgId(c))
    .all<{ kpiKey: string; rules: string | null }>();
  const m = new Map<string, KpiRules>();
  for (const r of res.results ?? []) {
    try {
      const parsed = r.rules ? JSON.parse(r.rules) : null;
      if (parsed && typeof parsed === "object") m.set(String(r.kpiKey), parsed as KpiRules);
    } catch {
      /* keep the default */
    }
  }
  return m;
}

interface CardLine {
  key: string;
  label: string;
  detail: string;
  scoring: KpiDef["scoring"];
  /** Plain-English derivation, shown to the person being measured. */
  formula: string;
  /** Why, what is counted, and the steps: the card's "View calculation" block. */
  purpose: string;
  definition: string;
  measurement: string[];
  checklistItems?: string[];
  surveyQuestions?: string[];
  /** MANUAL only — what earns a high mark, so the score is not a surprise. */
  ratingGuide?: string[];
  shape: KpiDef["shape"];
  unit: KpiDef["unit"];
  available: boolean;
  blockedBy?: string;
  drillPath?: string;
  /** Delivery KPI only — so the order list can tag urgent orders. */
  urgentDays?: number;
  target: number;
  weight: number;
  actual: number | null;
  attainment: number | null;
  points: number | null;
  evidence: string;
  sampleSize: number;
  /** department_efficiency only: efficiency per day, drawn on the card. */
  daily?: Array<{ date: string; pct: number }>;
  /** PENALTY_PER_PCT only: the late, early and urgent points the score adds up. */
  scoreParts?: { late: number; early: number; urgent: number };
  /** Delivery KPI only: one line per part, its orders, % and points. */
  breakdown?: string[];
}

/**
 * An AUTO KPI's actual on a WORKER'S card (office cards call computeMetric
 * directly, exactly as before): the worker's own figure for the worker KPIs;
 * any other KPI (production / department efficiency) is the same team figure
 * an office holder sees, read once per request because every worker of a
 * department shares it.
 */
async function workerAutoMetric(
  c: Context<Env>,
  def: KpiDef,
  period: string,
  scope: string | null,
  worker: KpiWorker,
): Promise<MetricResult> {
  if ((WORKER_AUTO_KPIS as readonly string[]).includes(def.key)) {
    return computeWorkerMetric(c, def.key, period, worker);
  }
  return memoPerRequest(c, `kpi:metric:${def.key}:${period}:${scope ?? ""}`, () =>
    computeMetric(c, def.key, period, scope, def),
  );
}

/**
 * Build one person's card for one month.
 *
 * A LOCKED period is served from kpi_periods verbatim — a settled month must
 * not move because a target was edited afterwards. An open month is computed
 * live, so the person can watch it during the month rather than finding out on
 * the 1st.
 */
async function loadPayout(c: Context<Env>, userId: string): Promise<PayoutSettings> {
  return (await readPayoutRow(c, userId)) ?? DEFAULT_PAYOUT;
}

/**
 * A factory employee's payout settings: their own if set, else their
 * department's ("dept:<CODE>" row, set once for the whole department), else
 * the default (score only). Owner 2026-12-01 design gap: without the
 * department step a department rule settled everyone at RM 0 unless each
 * worker's bonus was set one by one.
 */
async function loadWorkerPayout(
  c: Context<Env>,
  subjectId: string,
  worker: KpiWorker,
): Promise<{ settings: PayoutSettings; source: "PERSONAL" | "DEPARTMENT" | "DEFAULT" }> {
  const own = await readPayoutRow(c, subjectId);
  if (own) return { settings: own, source: "PERSONAL" };
  if (worker.departmentCode) {
    const dept = await memoPerRequest(c, `kpi:dept-payout:${worker.departmentCode}`, () =>
      readPayoutRow(c, deptSubjectId(worker.departmentCode)),
    );
    if (dept) return { settings: dept, source: "DEPARTMENT" };
  }
  return { settings: DEFAULT_PAYOUT, source: "DEFAULT" };
}

/** The stored payout row for any subject id, or null when none is set. */
async function readPayoutRow(c: Context<Env>, userId: string): Promise<PayoutSettings | null> {
  const row = await c.var.DB.prepare(
    `SELECT payoutMode, payoutAmountSen, payoutBands
       FROM kpi_user_settings WHERE userId = ?`,
  )
    .bind(userId)
    .first<{ payoutMode: string; payoutAmountSen: number; payoutBands: string | null }>();
  if (!row) return null;
  // A malformed or empty band list falls back to the standard ladder rather
  // than paying nothing — a broken config must not silently zero someone's pay.
  let bands = DEFAULT_PAYOUT_BANDS;
  try {
    const parsed = row.payoutBands ? JSON.parse(row.payoutBands) : null;
    if (Array.isArray(parsed) && parsed.length) bands = parsed;
  } catch {
    /* keep the default */
  }
  return {
    mode: row.payoutMode === "MONTHLY_CASH" ? "MONTHLY_CASH" : "SCORE_ONLY",
    amountSen: Number(row.payoutAmountSen) || 0,
    bands,
  };
}

async function buildCard(
  c: Context<Env>,
  userId: string,
  role: string,
  period: string,
  /** Set ONLY for a factory employee's card (Super Admin). /me never passes it. */
  worker?: KpiWorker,
) {
  await ensureKpiTables(c.var.DB);
  const orgId = getOrgId(c);

  const locked = await c.var.DB.prepare(
    `SELECT kpiKey, target, weight, actual, attainment, points, detail
       FROM kpi_periods
      WHERE userId = ? AND period = ? AND orgId = ? AND lockedAt IS NOT NULL`,
  )
    .bind(userId, period, orgId)
    .all<{
      kpiKey: string; target: number; weight: number;
      actual: number | null; attainment: number | null;
      points: number | null; detail: string | null;
    }>();
  const lockedRows = locked.results ?? [];
  const isLocked = lockedRows.length > 0;

  const assigned: Map<string, AssignedLine> = worker
    ? await loadWorkerAssignments(c, worker)
    : await loadAssignments(c, userId);
  // Rules are company-wide; the People tab builds one card per worker, so a
  // worker card shares one read per request. The office path is unchanged.
  const rules = worker ? await memoPerRequest(c, "kpi:rules", () => loadRules(c)) : await loadRules(c);
  // A person is measured on exactly what they were ASSIGNED — driven off the
  // assignment rows, NOT off their role's slice of the catalogue.
  //
  // This used to iterate kpisForRole(role), which quietly dropped any KPI
  // assigned outside the person's own role: Super Admin picked it, the
  // assignment row was written, and the card showed nothing. Owner 2026-08-07:
  // "我就自己选了 assign 给别人啊" — same ruling as the GATE cap. Assigning is
  // assigning; `roles` is a SUGGESTION for the picker, never a gate on what a
  // person can be held to.
  //
  // Assigning nothing still shows an empty card rather than every default.
  const offered = [...assigned.keys()]
    .map((k) => kpiByKey(k))
    .filter((d): d is KpiDef => Boolean(d))
    .map((d) => withRules(d, rules.get(d.key)));
  const lines: CardLine[] = [];

  for (const def of offered) {
    const a = assigned.get(def.key);
    if (!a) continue;

    // A settled month keeps what it was settled on: taking someone off a KPI
    // later must not change a score that was already agreed.
    if (isLocked) {
      const row = lockedRows.find((r) => r.kpiKey === def.key);
      if (!row) continue;
      lines.push({
        key: def.key, label: def.label, detail: def.detail,
        scoring: def.scoring, formula: def.formula, checklistItems: def.checklistItems,
        purpose: def.purpose, definition: def.definition, measurement: def.measurement,
        shape: def.shape, unit: def.unit, available: def.available,
        blockedBy: def.blockedBy, drillPath: def.drillPath,
        target: Number(row.target), weight: Number(row.weight),
        actual: row.actual === null ? null : Number(row.actual),
        attainment: row.attainment === null ? null : Number(row.attainment),
        points: row.points === null ? null : Number(row.points),
        evidence: row.detail ?? "", sampleSize: 0,
      });
      continue;
    }
    if (a.isActive === false) continue;

    if (!def.available) {
      lines.push({
        key: def.key, label: def.label, detail: def.detail,
        scoring: def.scoring, formula: def.formula, checklistItems: def.checklistItems,
        purpose: def.purpose, definition: def.definition, measurement: def.measurement,
        shape: def.shape, unit: def.unit, available: false,
        blockedBy: def.blockedBy, drillPath: def.drillPath,
        target: Number(a.target), weight: Number(a.weight),
        actual: null, attainment: null, points: null,
        evidence: def.blockedBy ?? "Not measurable yet", sampleSize: 0,
      });
      continue;
    }

    const m: MetricResult =
      def.scoring === "CHECKLIST"
        ? await checklistProgress(c, userId, def.key, period, def.checklistItems?.length ?? 0)
        : def.scoring === "SURVEY"
          ? await surveyMean(c, userId, def.key, period)
          : def.scoring === "MANUAL"
            ? await manualRating(c, period, userId, def.key)
            : worker
              ? await workerAutoMetric(c, def, period, a.scope, worker)
              : isWorkerOnlyKpi(def.key)
                ? WORKER_ONLY_FOR_USER
                : await computeMetric(c, def.key, period, a.scope, def);
    const att =
      m.actual === null ? null : attainment(def, Number(a.target), m.actual, m.earlyPct, m.urgentOnTimePct);
    lines.push({
      key: def.key, label: def.label, detail: def.detail,
      scoring: def.scoring, formula: def.formula, checklistItems: def.checklistItems,
      purpose: def.purpose, definition: def.definition, measurement: def.measurement,
      surveyQuestions: def.surveyQuestions, ratingGuide: def.ratingGuide,
      shape: def.shape, unit: def.unit, available: true,
      drillPath: def.drillPath, urgentDays: def.urgentDays,
      target: Number(a.target), weight: Number(a.weight),
      actual: m.actual,
      attainment: att,
      points: att === null ? null : Math.round((att / 100) * Number(a.weight) * 10) / 10,
      evidence: m.detail, sampleSize: m.sampleSize, daily: m.daily,
      scoreParts: def.curve === "PENALTY_PER_PCT" && m.actual !== null
        ? penaltyParts(def, m.actual, m.earlyPct, m.urgentOnTimePct)
        : undefined,
      breakdown: m.counts && m.actual !== null
        ? deliveryBreakdown(def, m.actual, m.earlyPct, m.urgentOnTimePct, m.counts)
        : undefined,
      // Worker cards only: whether the line is the worker's own or their
      // department's. Office lines carry no extra key at all.
      ...(worker ? { source: a.source ?? "PERSONAL" } : {}),
    });
  }

  // Every assigned KPI is weighted, including the delivery-date one. The cap
  // it used to apply is gone — see the note on KpiShape.
  const ratio = lines.filter((l) => l.points !== null);
  const weightUsed = ratio.reduce((s, l) => s + l.weight, 0);
  const earned = ratio.reduce((s, l) => s + (l.points ?? 0), 0);
  // Scored out of the weight ACTUALLY measurable, so the two unbuilt KPIs do
  // not drag the score to 60% of itself and make the number meaningless.
  const raw = weightUsed > 0 ? Math.round((earned / weightUsed) * 1000) / 10 : null;

  const score = raw;
  const gateFailed = false;

  // A worker's bonus: their own settings, else their department's (owner
  // 2026-12-01). Office cards read their own row exactly as before.
  const workerPayout = worker ? await loadWorkerPayout(c, userId, worker) : null;
  const payout = workerPayout ? workerPayout.settings : await loadPayout(c, userId);
  const earnedSen = payoutSen(score, payout);

  return {
    period,
    userId,
    role,
    ...(worker
      ? {
          subjectType: "WORKER" as const,
          // Where the bonus settings came from.
          payoutSource: workerPayout?.source ?? "DEFAULT",
          // The pay itself follows the efficiency allowance: × days worked ÷
          // working days, paid automatically in the payslip's Allowance line.
          afterAttendance: await afterAttendanceFor(c, worker.id, period, earnedSen),
          worker: {
            id: worker.id,
            name: worker.name,
            empNo: worker.empNo,
            departmentCode: worker.departmentCode,
            departmentName: worker.departmentName,
          },
        }
      : {}),
    locked: isLocked,
    payout: {
      ...payout,
      // What this month's score is worth. SCORE_ONLY always pays 0 here — the
      // score still exists, it is simply settled elsewhere at year end.
      earnedSen,
      // The rung the score landed on, so the card can say "60% band" rather
      // than leaving the person to work out why 75 did not pay 75%.
      band: bandFor(score, payout.bands),
      nextBand:
        [...payout.bands].sort((a, b) => a.minScore - b.minScore)
          .find((b) => score !== null && b.minScore > score) ?? null,
    },
    lines,
    rawScore: raw,
    score,
    gateFailed,
    gateCap: GATE_FAIL_CAP,
    weightMeasured: weightUsed,
    weightUnbuilt: lines
      .filter((l) => !l.available)
      .reduce((s, l) => s + l.weight, 0),
  };
}

// ---- My own card ----------------------------------------------------------
app.get("/me", async (c) => {
  const userId = ctxGet(c, "userId");
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  const role = ctxGet(c, "userRole").toUpperCase();
  const data = await buildCard(c, userId, role, periodOf(c));
  return c.json({ success: true, data });
});

// ---- Anyone's card — SUPER_ADMIN only -------------------------------------
app.get("/users/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const id = c.req.param("id");
  const u = await c.var.DB.prepare(
    "SELECT id, role FROM users WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; role: string }>();
  if (!u) return c.json({ success: false, error: "User not found" }, 404);
  const data = await buildCard(c, String(u.id), String(u.role).toUpperCase(), periodOf(c));
  return c.json({ success: true, data });
});

// ---- Factory employees — SUPER_ADMIN only ---------------------------------
//
// Owner 2026-12-01. Admin side only: the worker portal shows no KPI (「worker
// portal 不需要多 KPI, 他们的就是 allowance 已经有了」), so nothing here is
// reachable with a worker token — every route is requireSuperAdmin.

/** Active workers, grouped by department, plus each department's head count. */
app.get("/workers", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const workers = await loadActiveWorkers(c);
  const depts = await departmentNames(c);
  const counts = new Map<string, number>();
  for (const w of workers) counts.set(w.departmentCode, (counts.get(w.departmentCode) ?? 0) + 1);
  return c.json({
    success: true,
    data: workers.map((w) => ({
      id: workerSubjectId(w.id),
      workerId: w.id,
      name: w.name,
      empNo: w.empNo,
      departmentCode: w.departmentCode,
      departmentName: w.departmentName,
      group: factoryGroupLabel(w.departmentName),
    })),
    departments: [...counts.entries()]
      .map(([code, n]) => ({
        id: deptSubjectId(code || "NONE"),
        code,
        name: depts.get(code) ?? code,
        activeWorkers: n,
      }))
      .filter((d) => d.code)
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
});

/** One factory employee's card. */
app.get("/workers/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const raw = c.req.param("id");
  const s = parseSubjectId(raw.startsWith(WORKER_SUBJECT_PREFIX) ? raw : workerSubjectId(raw));
  if (!s || s.type !== "worker") return c.json({ success: false, error: "Invalid worker" }, 400);
  const w = await loadWorker(c, s.workerId);
  if (!w) return c.json({ success: false, error: "Worker not found" }, 404);
  const data = await buildCard(c, s.id, "WORKER", periodOf(c), w);
  return c.json({ success: true, data });
});

// ---- What a person's score is worth ---------------------------------------
app.get("/payout/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const raw = c.req.param("id");
  const bad = await rejectBadSubject(c, raw, true);
  if (bad) return bad;
  const id = parseSubjectId(raw)?.id ?? raw;
  return c.json({
    success: true,
    data: await loadPayout(c, id),
    // A department's or worker's own row exists? (The page says "inherits".)
    isSet: id.startsWith(WORKER_SUBJECT_PREFIX) || id.startsWith(DEPT_SUBJECT_PREFIX)
      ? (await readPayoutRow(c, id)) !== null
      : undefined,
  });
});

app.put("/payout/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const rawId = c.req.param("id");
  // A department's settings are inherited by its workers without their own.
  const badSubject = await rejectBadSubject(c, rawId, true);
  if (badSubject) return badSubject;
  const userId = parseSubjectId(rawId)?.id ?? rawId;

  let body: {
    mode?: string;
    amountSen?: number;
    bands?: Array<{ minScore: number; payPct: number; payAmountSen?: number | null }>;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const mode = body.mode === "MONTHLY_CASH" ? "MONTHLY_CASH" : "SCORE_ONLY";
  const amountSen = Math.round(Number(body.amountSen) || 0);
  const bands = Array.isArray(body.bands) && body.bands.length ? body.bands : DEFAULT_PAYOUT_BANDS;
  if (amountSen < 0) {
    return c.json({ success: false, error: "Amount cannot be negative" }, 400);
  }
  for (const b of bands) {
    const min = Number(b.minScore);
    if (!Number.isFinite(min) || min < 0 || min > 100) {
      return c.json({ success: false, error: "Band score must be 0–100" }, 400);
    }
    // A rung pays a percentage of the pot OR a flat sum. Validate whichever it
    // actually uses; a flat rung needs no percentage to be sensible.
    if (b.payAmountSen != null) {
      const amt = Number(b.payAmountSen);
      if (!Number.isFinite(amt) || amt < 0) {
        return c.json({ success: false, error: "Band amount cannot be negative" }, 400);
      }
    } else {
      const pct = Number(b.payPct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 200) {
        return c.json({ success: false, error: "Band payout must be 0–200%" }, 400);
      }
    }
  }
  // A pot of 0 is fine when every rung carries its own flat sum — that is the
  // "by amount" ladder. It is only wrong when the rungs are percentages of it.
  const anyPct = bands.some((b) => b.payAmountSen == null);
  if (mode === "MONTHLY_CASH" && amountSen === 0 && anyPct) {
    return c.json(
      { success: false, error: "Set a pot, or give every band its own amount" },
      400,
    );
  }

  await c.var.DB.prepare(
    `INSERT INTO kpi_user_settings
       (userId, payoutMode, payoutAmountSen, payoutBands, orgId, updatedBy, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, NOW())
     ON CONFLICT (userId) DO UPDATE
       SET payoutMode = EXCLUDED.payoutMode,
           payoutAmountSen = EXCLUDED.payoutAmountSen,
           payoutBands = EXCLUDED.payoutBands,
           updatedBy = EXCLUDED.updatedBy, updatedAt = NOW()`,
  )
    .bind(userId, mode, amountSen, JSON.stringify(bands), getOrgId(c), ctxGet(c, "userId"))
    .run();
  return c.json({ success: true });
});

// ---- Checklist ticks -------------------------------------------------------
//
// Super Admin only (DEV-37, Violet 2026-10-06: "super admin only can tick.
// staff can view only"). A self-tick counted towards the score with nobody
// checking it, so the person being measured could raise their own number.
app.put("/checklist/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  if (!def || def.scoring !== "CHECKLIST") {
    return c.json({ success: false, error: `${kpiKey} is not a checklist KPI` }, 400);
  }

  let body: { userId?: string; period?: string; itemIndex?: number; done?: boolean; note?: string };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }

  const self = ctxGet(c, "userId");
  const userId = body.userId ? String(body.userId) : self;
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  const badSubject = await rejectBadSubject(c, userId);
  if (badSubject) return badSubject;

  const period = /^\d{4}-\d{2}$/.test(String(body.period ?? "")) ? String(body.period) : periodOf(c);
  const idx = Number(body.itemIndex);
  const total = def.checklistItems?.length ?? 0;
  if (!Number.isInteger(idx) || idx < 0 || idx >= total) {
    return c.json({ success: false, error: `itemIndex must be 0–${total - 1}` }, 400);
  }

  // A settled month is closed to edits — the score was agreed against it.
  const locked = await c.var.DB.prepare(
    `SELECT 1 AS x FROM kpi_periods
      WHERE userId = ? AND period = ? AND lockedAt IS NOT NULL LIMIT 1`,
  )
    .bind(userId, period)
    .first<{ x: number }>();
  if (locked) {
    return c.json({ success: false, error: `${period} is already settled` }, 400);
  }

  const done = body.done !== false;
  await c.var.DB.prepare(
    `INSERT INTO kpi_checklist_ticks
       (id, userId, period, kpiKey, itemIndex, done, verifiedBy, verifiedAt, note, orgId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (userId, period, kpiKey, itemIndex) DO UPDATE
       SET done = EXCLUDED.done, verifiedBy = EXCLUDED.verifiedBy,
           verifiedAt = EXCLUDED.verifiedAt, note = EXCLUDED.note, updatedAt = NOW()`,
  )
    .bind(
      `kct_${userId}_${period}_${kpiKey}_${idx}`,
      userId, period, kpiKey, idx, done,
      self,
      new Date().toISOString(),
      body.note ?? null,
      getOrgId(c),
    )
    .run();
  return c.json({ success: true });
});

/** Which items are ticked, for rendering the boxes. */
app.get("/checklist/:kpiKey", async (c) => {
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const self = ctxGet(c, "userId");
  const isAdmin = requireSuperAdmin(c) === null;
  const wanted = c.req.query("userId");
  const userId = wanted && isAdmin ? wanted : self;
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  const res = await c.var.DB.prepare(
    `SELECT itemIndex, done, verifiedBy, note FROM kpi_checklist_ticks
      WHERE userId = ? AND period = ? AND kpiKey = ?`,
  )
    .bind(userId, periodOf(c), kpiKey)
    .all<{ itemIndex: number; done: boolean; verifiedBy: string | null; note: string | null }>();
  return c.json({ success: true, data: res.results ?? [] });
});

// ---- Survey replies --------------------------------------------------------
//
// Until the public link exists, replies are keyed in here. The maths is the
// same either way, so the KPI does not change when the link ships — only where
// the rows come from.
app.post("/survey/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  if (!def || def.scoring !== "SURVEY") {
    return c.json({ success: false, error: `${kpiKey} is not a survey KPI` }, 400);
  }

  let body: {
    userId?: string; period?: string; customerId?: string; customerName?: string;
    answers?: number[]; comment?: string;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const answers = Array.isArray(body.answers) ? body.answers.map(Number) : [];
  if (answers.length !== 5 || answers.some((a) => !Number.isInteger(a) || a < 1 || a > 5)) {
    return c.json(
      { success: false, error: "Five answers are required, each 1–5" },
      400,
    );
  }
  const userId = String(body.userId ?? "");
  if (!userId) return c.json({ success: false, error: "userId is required" }, 400);
  const period = /^\d{4}-\d{2}$/.test(String(body.period ?? "")) ? String(body.period) : periodOf(c);

  await c.var.DB.prepare(
    `INSERT INTO kpi_survey_responses
       (id, userId, kpiKey, period, customerId, customerName, q1, q2, q3, q4, q5, comment, orgId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      `ksr_${userId}_${kpiKey}_${period}_${(body.customerId ?? body.customerName ?? "anon").slice(0, 40)}`,
      userId, kpiKey, period,
      body.customerId ?? null, body.customerName ?? null,
      answers[0], answers[1], answers[2], answers[3], answers[4],
      body.comment ?? null, getOrgId(c),
    )
    .run();
  return c.json({ success: true });
});

// ---- Survey LINKS (the thing you actually send a customer) ------------------
//
// Owner 2026-08-07: "这些是发顾客一个类似 google form submit 选择的，直接评分."
// The handler above is the office keying a reply in; this is the link that
// removes the need to. Super Admin mints one per customer per month and sends
// it; the customer opens /s/<token> and rates. The token carries who is being
// measured, which KPI and which month, so the public page is told none of it.
//
// POST /api/kpi/survey/:kpiKey/link
//   { userId, period?, customerName?, customerId?, days? }
//   → { token, url, expiresAt }
app.post("/survey/:kpiKey/link", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  if (!def || def.scoring !== "SURVEY") {
    return c.json({ success: false, error: `${kpiKey} is not a survey KPI` }, 400);
  }

  let body: {
    userId?: string; period?: string;
    customerId?: string; customerName?: string; days?: number;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const userId = String(body.userId ?? "").trim();
  if (!userId) return c.json({ success: false, error: "userId is required" }, 400);
  const period = /^\d{4}-\d{2}$/.test(String(body.period ?? ""))
    ? String(body.period)
    : periodOf(c);

  const token = newSurveyToken();
  const expiresAt = new Date(
    Date.now() + clampTokenDays(body.days) * 86_400_000,
  ).toISOString();

  await c.var.DB.prepare(
    `INSERT INTO kpi_survey_tokens
       (token, userId, kpiKey, period, customerId, customerName,
        createdBy, expiresAt, orgId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      token, userId, kpiKey, period,
      (body.customerId ?? "").trim() || null,
      (body.customerName ?? "").trim().slice(0, 200) || null,
      ctxGet(c, "userId") || null,
      expiresAt, getOrgId(c),
    )
    .run();

  return c.json({
    success: true,
    data: {
      token,
      // Origin of the LIVE request, so a link generated on staging resolves
      // against staging's own DB (see HOOKKA-GOTCHAS on print-time origins).
      url: surveyLinkUrl(new URL(c.req.url).origin, token),
      expiresAt,
      period,
    },
  });
});

// ---- Supervisor rating -----------------------------------------------------
//
// The one KPI the system does not calculate. Super Admin only, because a score
// somebody can set on themselves is not a score.
//
// The note is REQUIRED. Owner 2026-08-07: a low mark here means "你没有提出任何
// 问题，事后却又有问题发生" — a specific accusation, and one the employee has to
// be able to see and answer. An unexplained number would be argued with instead
// of learned from.
// One person's rating for a month (default: this month), so an AI edit can show it before the change.
app.get("/rating/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const userId = String(c.req.query("userId") ?? "");
  const p = String(c.req.query("period") ?? "");
  const period = /^\d{4}-\d{2}$/.test(p) ? p : periodOf(c);
  const row = await c.var.DB.prepare(
    `SELECT score, note FROM kpi_manual_ratings WHERE userId = ? AND period = ? AND kpiKey = ? AND orgId = ?`,
  )
    .bind(userId, period, kpiKey, getOrgId(c))
    .first<{ score: number | null; note: string | null }>();
  return c.json({ success: true, data: { userId, period, score: row?.score ?? null, note: row?.note ?? null } });
});

app.put("/rating/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  if (!def || def.scoring !== "MANUAL") {
    return c.json({ success: false, error: `${kpiKey} is not a rated KPI` }, 400);
  }

  let body: { userId?: string; period?: string; score?: number; note?: string };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const userId = String(body.userId ?? "");
  if (!userId) return c.json({ success: false, error: "userId is required" }, 400);
  const badSubject = await rejectBadSubject(c, userId);
  if (badSubject) return badSubject;
  const score = Number(body.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) {
    return c.json({ success: false, error: "Score must be between 0 and 100" }, 400);
  }
  const note = String(body.note ?? "").trim();
  if (!note) {
    return c.json(
      { success: false, error: "A reason is required — the employee sees it" },
      400,
    );
  }
  const period = /^\d{4}-\d{2}$/.test(String(body.period ?? ""))
    ? String(body.period)
    : periodOf(c);

  await c.var.DB.prepare(
    `INSERT INTO kpi_manual_ratings
       (id, userId, period, kpiKey, score, note, ratedBy, orgId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (userId, period, kpiKey) DO UPDATE
       SET score = EXCLUDED.score,
           note = EXCLUDED.note,
           ratedBy = EXCLUDED.ratedBy,
           ratedAt = NOW()`,
  )
    .bind(
      `kmr_${userId}_${kpiKey}_${period}`,
      userId, period, kpiKey,
      Math.round(score * 10) / 10, note,
      ctxGet(c, "userId"), getOrgId(c),
    )
    .run();
  return c.json({ success: true });
});

app.get("/survey/:kpiKey", async (c) => {
  await ensureKpiTables(c.var.DB);
  const self = ctxGet(c, "userId");
  const isAdmin = requireSuperAdmin(c) === null;
  const wanted = c.req.query("userId");
  const userId = wanted && isAdmin ? wanted : self;
  const res = await c.var.DB.prepare(
    `SELECT customerName, q1, q2, q3, q4, q5, comment FROM kpi_survey_responses
      WHERE userId = ? AND kpiKey = ? AND period = ? ORDER BY createdAt`,
  )
    .bind(userId, c.req.param("kpiKey"), periodOf(c))
    .all();
  return c.json({ success: true, data: res.results ?? [] });
});

// ---- Library: every KPI, its live value, and who holds it ------------------
//
// Answers the question the old screen could not: "what KPIs do we have?"
// You had to pick a person and open the assign dialog before any KPI was
// visible, which is backwards — the target is decided by looking at the
// current number, so the current number has to be on the list.
app.get("/library", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const period = periodOf(c);
  const orgId = getOrgId(c);

  const holders = await c.var.DB.prepare(
    `SELECT a.kpiKey, a.scope, u.id AS "userId", u.email, u.displayName, u.role
       FROM kpi_assignments a
       JOIN users u ON u.id = a.userId
      WHERE a.orgId = ? AND a.isActive = TRUE`,
  )
    .bind(orgId)
    .all<{
      kpiKey: string; scope: string | null; userId: string;
      email: string; displayName: string | null; role: string;
    }>();

  const byKpi = new Map<string, Array<{ userId: string; name: string; role: string; scope: string }>>();
  for (const h of holders.results ?? []) {
    const list = byKpi.get(String(h.kpiKey)) ?? [];
    list.push({
      userId: String(h.userId),
      name: h.displayName || String(h.email).split("@")[0],
      role: String(h.role ?? ""),
      scope: h.scope ?? "",
    });
    byKpi.set(String(h.kpiKey), list);
  }

  // Factory employees and whole departments (owner 2026-12-01). Office holders
  // above are untouched; these are appended after them on each KPI.
  type FactoryHolder = {
    userId: string; name: string; role: string; scope: string;
    subjectType: "WORKER" | "DEPT";
    departmentName?: string;
    reach?: { total: number; excluded: number; applies: number };
    excluded?: Array<{ userId: string; name: string }>;
  };
  const factoryByKpi = new Map<string, FactoryHolder[]>();
  if (workerSubjectsAllowed(orgId)) {
    const rows = await c.var.DB.prepare(
      `SELECT kpiKey, scope, userId AS "subjectId", isActive FROM kpi_assignments
        WHERE orgId = ? AND (userId LIKE 'worker:%' OR userId LIKE 'dept:%')`,
    )
      .bind(orgId)
      .all<{ kpiKey: string; scope: string | null; subjectId: string; isActive: boolean }>();
    const workers = await loadActiveWorkers(c);
    const byWorker = new Map(workers.map((w) => [w.id, w]));
    const depts = await departmentNames(c);
    const all = rows.results ?? [];
    for (const r of all) {
      const s = parseSubjectId(r.subjectId);
      if (!s || s.type === "user") continue;
      const key = String(r.kpiKey);
      const list = factoryByKpi.get(key) ?? [];
      if (s.type === "dept" && r.isActive !== false) {
        // Workers of this department switched off this KPI by their own row.
        const excluded: KpiWorker[] = [];
        for (const x of all) {
          if (String(x.kpiKey) !== key || x.isActive !== false) continue;
          const xs = parseSubjectId(x.subjectId);
          if (xs?.type !== "worker") continue;
          const w = byWorker.get(xs.workerId);
          if (w && w.departmentCode === s.deptCode) excluded.push(w);
        }
        const name = depts.get(s.deptCode) ?? s.deptCode;
        list.push({
          userId: s.id,
          name: `All of ${name}`,
          role: "DEPARTMENT",
          scope: r.scope ?? "",
          subjectType: "DEPT",
          departmentName: name,
          reach: deptReach(workers, s.deptCode, new Set(excluded.map((w) => w.id))),
          excluded: excluded.map((w) => ({ userId: workerSubjectId(w.id), name: w.name })),
        });
      } else if (s.type === "worker" && r.isActive !== false) {
        const w = byWorker.get(s.workerId);
        if (!w) continue; // left the company: not a current holder
        list.push({
          userId: s.id,
          name: w.name,
          role: "WORKER",
          scope: r.scope ?? "",
          subjectType: "WORKER",
          departmentName: w.departmentName,
        });
      }
      factoryByKpi.set(key, list);
    }
  }

  const rules = await loadRules(c);
  const data = [];
  for (const base of KPI_CATALOG) {
    const def = withRules(base, rules.get(base.key));
    // The company-level current value, so a target can be set against reality
    // rather than against a guess. A worker-only KPI has no company figure:
    // it is each worker's own.
    const m = base.workerOnly
      ? { actual: null, sampleSize: 0, detail: "Per worker: open a worker's card" }
      : def.available
        ? await computeMetric(c, def.key, period, null, def)
        : { actual: null, sampleSize: 0, detail: def.blockedBy ?? "" };
    const factory = factoryByKpi.get(def.key) ?? [];
    data.push({
      ...def,
      current: m.actual,
      evidence: m.detail,
      sampleSize: m.sampleSize,
      editableRules: editableRules(def.key),
      assignedTo: factory.length ? [...(byKpi.get(def.key) ?? []), ...factory] : (byKpi.get(def.key) ?? []),
    });
  }
  return c.json({ success: true, period, data, gateCap: GATE_FAIL_CAP });
});

// ---- Scoring rules, one set for the company -------------------------------
//
// Owner 2026-10-05: the numbers behind a KPI (points per 1% late, the early
// bonus) are set from the Library tab instead of in code. Only the fields in
// EDITABLE_RULES are accepted. A settled month keeps the score it was settled
// with; every month not yet settled is recomputed with the new numbers.
// The scoring numbers in force for one KPI (saved, else the defaults), so an AI edit can show them before the change.
app.get("/rules/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  const fields = editableRules(kpiKey);
  if (!def || !fields.length) return c.json({ success: false, error: `${kpiKey} has no editable rules` }, 400);
  const d = withRules(def, (await loadRules(c)).get(kpiKey)) as unknown as Record<string, unknown>;
  return c.json({ success: true, data: Object.fromEntries(fields.map((f) => [f, d[f] ?? null])) });
});

app.put("/rules/:kpiKey", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const fields = editableRules(kpiKey);
  if (!fields.length) {
    return c.json({ success: false, error: `${kpiKey} has no editable rules` }, 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const rules: KpiRules = {};
  for (const f of fields) {
    const v = Number(body[f]);
    if (body[f] == null || !Number.isFinite(v) || v < 0 || v > 100) {
      return c.json({ success: false, error: `${f} must be a number from 0 to 100` }, 400);
    }
    rules[f] = v;
  }
  if (rules.earlyStepPct !== undefined && rules.earlyStepPct <= 0) {
    return c.json({ success: false, error: "earlyStepPct must be more than 0" }, 400);
  }
  if (rules.urgentStepPct !== undefined && rules.urgentStepPct <= 0) {
    return c.json({ success: false, error: "urgentStepPct must be more than 0" }, 400);
  }

  await c.var.DB.prepare(
    `INSERT INTO kpi_rule_settings (kpiKey, orgId, rules, updatedBy, updatedAt)
     VALUES (?, ?, ?, ?, NOW())
     ON CONFLICT (orgId, kpiKey) DO UPDATE
       SET rules = EXCLUDED.rules, updatedBy = EXCLUDED.updatedBy, updatedAt = NOW()`,
  )
    .bind(kpiKey, getOrgId(c), JSON.stringify(rules), ctxGet(c, "userId"))
    .run();
  return c.json({ success: true, data: rules });
});

// ---- People: everyone's score for a period, without clicking in -----------
app.get("/people", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const period = periodOf(c);

  const users = await c.var.DB.prepare(
    `SELECT id, email, displayName, role FROM users
      WHERE role IS NOT NULL AND role <> '' ORDER BY role, email`,
  ).all<{ id: string; email: string; displayName: string | null; role: string }>();

  // Owner 2026-08-06 asked for the previous month alongside. A score with no
  // comparison says nothing about whether anything is being fixed — 22 after a
  // 45 is a different conversation from 22 after a 9.
  const [py, pm] = period.split("-").map(Number);
  const prevDate = new Date(Date.UTC(py, pm - 2, 1));
  const prevPeriod = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, "0")}`;

  const out = [];
  for (const u of users.results ?? []) {
    const role = String(u.role).toUpperCase();
    const card = await buildCard(c, String(u.id), role, period);
    // Only pay for the second computation when there is something to compare.
    const prev = card.lines.length
      ? await buildCard(c, String(u.id), role, prevPeriod)
      : null;
    // Only people who actually carry KPIs are interesting here; the rest are
    // listed with a dash so it is obvious nobody was skipped.
    out.push({
      userId: String(u.id),
      name: u.displayName || String(u.email).split("@")[0],
      email: String(u.email),
      role,
      kpiCount: card.lines.length,
      score: card.score,
      rawScore: card.rawScore,
      gateFailed: card.gateFailed,
      prevPeriod,
      prevScore: prev?.score ?? null,
      delta:
        card.score !== null && prev?.score != null
          ? Math.round((card.score - prev.score) * 10) / 10
          : null,
    });
  }
  return c.json({ success: true, period, data: out });
});

// ---- People: factory employees ---------------------------------------------
//
// A separate call from /people so the office list stays exactly as it was and
// shows at once; the factory list builds one card per worker and takes longer.
// Every active worker is listed, grouped by department; only those with a KPI
// pay for a card (the rest show a dash, so nobody looks skipped).
app.get("/people/workers", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const period = periodOf(c);
  const [py, pm] = period.split("-").map(Number);
  const prevDate = new Date(Date.UTC(py, pm - 2, 1));
  const prevPeriod = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, "0")}`;

  // Everyone on that month's payroll (a worker who left during it included).
  const workers = await loadWorkersForMonth(c, period);
  // Which workers hold anything at all, in ONE read, so the rest cost nothing.
  const held = await c.var.DB.prepare(
    `SELECT DISTINCT userId AS "subjectId" FROM kpi_assignments
      WHERE orgId = ? AND isActive = TRUE AND (userId LIKE 'worker:%' OR userId LIKE 'dept:%')`,
  )
    .bind(getOrgId(c))
    .all<{ subjectId: string }>();
  const holders = new Set((held.results ?? []).map((r) => String(r.subjectId)));

  const out = [];
  for (const w of workers) {
    const subjectId = workerSubjectId(w.id);
    const maybe =
      holders.has(subjectId) || (w.departmentCode !== "" && holders.has(deptSubjectId(w.departmentCode)));
    const card = maybe ? await buildCard(c, subjectId, "WORKER", period, w) : null;
    const prev = card?.lines.length ? await buildCard(c, subjectId, "WORKER", prevPeriod, w) : null;
    out.push({
      userId: subjectId,
      subjectType: "WORKER",
      name: w.name,
      email: "",
      role: "WORKER",
      empNo: w.empNo,
      departmentCode: w.departmentCode,
      departmentName: w.departmentName,
      group: factoryGroupLabel(w.departmentName),
      kpiCount: card?.lines.length ?? 0,
      score: card?.score ?? null,
      rawScore: card?.rawScore ?? null,
      gateFailed: false,
      earnedSen: card?.payout.earnedSen ?? 0,
      settled: card?.locked ?? false,
      prevPeriod,
      prevScore: prev?.score ?? null,
      delta:
        card?.score != null && prev?.score != null
          ? Math.round((card.score - prev.score) * 10) / 10
          : null,
    });
  }
  out.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
  return c.json({ success: true, period, data: out });
});

// ---- The menu Super Admin assigns from ------------------------------------
app.get("/catalog", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const role = (c.req.query("role") ?? "").toUpperCase();
  const data = await refCached(c, `kpi-catalog:${getOrgId(c)}:${role}`, ["kpi_rule_settings"], async () => {
    await ensureKpiTables(c.var.DB);
    const rules = await loadRules(c, freshReads(c.var.DB));
    return (role ? kpisForRole(role) : KPI_CATALOG).map((d) => withRules(d, rules.get(d.key)));
  });
  return c.json({ success: true, data, gateCap: GATE_FAIL_CAP });
});

// ---- Read / set a person's assignments ------------------------------------
app.get("/assignments/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const res = await c.var.DB.prepare(
    `SELECT kpiKey, target, weight, isActive FROM kpi_assignments
      WHERE userId = ? AND orgId = ?`,
  )
    .bind(c.req.param("id"), getOrgId(c))
    .all<AssignmentRow>();
  return c.json({ success: true, data: res.results ?? [] });
});

app.put("/assignments/:id", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  // Same checks as the assignees route: a worker / department id must resolve
  // and is stored normalised; a worker-only KPI never goes on an office account.
  const rawId = c.req.param("id");
  const badSubject = await rejectBadSubject(c, rawId, true);
  if (badSubject) return badSubject;
  const subject = parseSubjectId(rawId);
  if (!subject) return c.json({ success: false, error: "Invalid person" }, 400);
  const userId = subject.id;
  const orgId = getOrgId(c);
  const actor = ctxGet(c, "userId");

  let body: { assignments?: Array<{ kpiKey: string; target: number; weight: number; isActive?: boolean }> };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const rows = Array.isArray(body.assignments) ? body.assignments : [];

  for (const r of rows) {
    const def = kpiByKey(String(r.kpiKey));
    if (!def) {
      return c.json(
        { success: false, error: `Unknown KPI: ${r.kpiKey}` },
        400,
      );
    }
    if (subject.type === "user" && def.workerOnly && r.isActive !== false) {
      return c.json({ success: false, error: `${def.label} is for factory employees only` }, 400);
    }
    const target = Number(r.target);
    const weight = Number(r.weight);
    if (!Number.isFinite(target) || target < 0) {
      return c.json({ success: false, error: `${r.kpiKey}: target must be a number ≥ 0` }, 400);
    }
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      return c.json({ success: false, error: `${r.kpiKey}: weight must be 0–100` }, 400);
    }
    await c.var.DB.prepare(
      `INSERT INTO kpi_assignments (id, userId, kpiKey, target, weight, isActive, assignedBy, orgId)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (userId, kpiKey) DO UPDATE
         SET target = EXCLUDED.target, weight = EXCLUDED.weight,
             isActive = EXCLUDED.isActive, assignedBy = EXCLUDED.assignedBy,
             updatedAt = NOW()`,
    )
      .bind(
        `kpia_${userId}_${r.kpiKey}`,
        userId,
        String(r.kpiKey),
        target,
        weight,
        r.isActive !== false,
        actor,
        orgId,
      )
      .run();
  }
  return c.json({ success: true, saved: rows.length, ...weightAdvice(rows) });
});

/**
 * Assign ONE KPI to several people at once.
 *
 * The per-person route still exists, but the library assigns the other way
 * round — you are looking at a KPI and deciding who carries it. Doing that
 * through the per-person endpoint would mean one request per person and a
 * half-applied state if one failed.
 */
// Who has this KPI now, so an AI edit can show the list before the change.
app.get("/kpi/:kpiKey/assignees", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const res = await c.var.DB.prepare(
    `SELECT userId, target, weight, isActive, scope FROM kpi_assignments WHERE kpiKey = ? AND orgId = ? ORDER BY userId`,
  )
    .bind(c.req.param("kpiKey"), getOrgId(c))
    .all<{ userId: string; target: number; weight: number | null; isActive: unknown; scope: string | null }>();
  return c.json({ success: true, data: { assignees: res.results ?? [] } });
});

app.put("/kpi/:kpiKey/assignees", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  await ensureKpiTables(c.var.DB);
  const kpiKey = c.req.param("kpiKey");
  const def = kpiByKey(kpiKey);
  if (!def) return c.json({ success: false, error: `Unknown KPI: ${kpiKey}` }, 400);

  let body: {
    assignees?: Array<{ userId: string; target: number; weight?: number; isActive?: boolean; scope?: string }>;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ success: false, error: "Invalid JSON body" }, 400);
  }
  const rows = Array.isArray(body.assignees) ? body.assignees : [];
  const orgId = getOrgId(c);
  const actor = ctxGet(c, "userId");

  // Factory employees and departments (owner 2026-12-01). An office id passes
  // through untouched; a worker / department id must resolve, and is stored in
  // its normal form. A worker-only KPI cannot go on an office account: its
  // figure is the worker's own and an office account has none.
  let deptRows = 0;
  for (const r of rows) {
    const raw = String(r.userId ?? "").trim();
    const bad = await rejectBadSubject(c, raw, true);
    if (bad) return bad;
    const s = parseSubjectId(raw);
    if (!s) return c.json({ success: false, error: "userId is required" }, 400);
    if (s.type === "user" && def.workerOnly && r.isActive !== false) {
      return c.json({ success: false, error: `${def.label} is for factory employees only` }, 400);
    }
    if (s.type === "dept") deptRows += 1;
    if (s.type !== "user") r.userId = s.id;
  }

  // DEV-36: a department scope, one or more departments stored as
  // "FAB_CUT,FAB_SEW:SOFA". production_efficiency takes production departments,
  // each optionally Sofa / Bedframe; department_efficiency takes any department
  // (an R&D lead is scored on R&D's workers) and no type, because the dashboard
  // it mirrors has none. Anything else is refused here; stored, it would only
  // ever score "no hours logged" and look like a bad month.
  const scopes = new Map<string, string | null>();
  let allDepts: Array<{ code: string; isProduction: number | boolean | null }> | null = null;
  for (const r of rows) {
    const raw = String(r.scope ?? "").trim();
    if (!raw) {
      scopes.set(String(r.userId), null);
      continue;
    }
    if (kpiKey !== "production_efficiency" && kpiKey !== "department_efficiency") {
      return c.json({ success: false, error: `${def.label} has no department option` }, 400);
    }
    const sc = parseEfficiencyScope(raw);
    if (!allDepts) {
      const res = await c.var.DB.prepare(`SELECT code, isProduction FROM departments`)
        .bind()
        .all<{ code: string; isProduction: number | boolean | null }>();
      allDepts = res.results ?? [];
    }
    const allowed = new Set(
      allDepts
        .filter((d) => kpiKey === "department_efficiency" || d.isProduction)
        .map((d) => String(d.code)),
    );
    if (!sc || !sc.length || sc.some((p) => !allowed.has(p.dept))) {
      return c.json({ success: false, error: `Unknown department: ${raw}` }, 400);
    }
    if (kpiKey === "department_efficiency" && sc.some((p) => p.category)) {
      return c.json({ success: false, error: `${def.label} has no Sofa / Bedframe split` }, 400);
    }
    scopes.set(String(r.userId), formatEfficiencyScope(sc));
  }

  for (const r of rows) {
    const target = Number(r.target);
    // A gate earns no points, so its weight is always 0 whatever is sent.
    const weight = def.shape === "GATE" ? 0 : Number(r.weight ?? def.defaultWeight);
    if (!Number.isFinite(target) || target < 0) {
      return c.json({ success: false, error: `${r.userId}: target must be ≥ 0` }, 400);
    }
    if (!Number.isFinite(weight) || weight < 0 || weight > 100) {
      return c.json({ success: false, error: `${r.userId}: weight must be 0–100` }, 400);
    }
    await c.var.DB.prepare(
      `INSERT INTO kpi_assignments (id, userId, kpiKey, target, weight, isActive, assignedBy, orgId, scope)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (userId, kpiKey) DO UPDATE
         SET target = EXCLUDED.target, weight = EXCLUDED.weight,
             isActive = EXCLUDED.isActive, assignedBy = EXCLUDED.assignedBy,
             scope = EXCLUDED.scope, updatedAt = NOW()`,
    )
      .bind(
        `kpia_${r.userId}_${kpiKey}`,
        String(r.userId), kpiKey, target, weight,
        r.isActive !== false, actor, orgId,
        scopes.get(String(r.userId)) ?? null,
      )
      .run();
  }
  // One KPI across several people — a weight TOTAL is meaningless here (it is
  // per person, not per KPI), so no advice is returned.
  if (!deptRows) return c.json({ success: true, saved: rows.length });
  // A department row reaches every current worker of it (and later joiners).
  // Say how many, so "applies to 14 people" is confirmed by the server.
  const workers = await loadActiveWorkers(c);
  // Workers switched off this KPI by their own row do not count, exactly as
  // the Library chip counts them.
  const off = await c.var.DB.prepare(
    `SELECT userId AS "subjectId" FROM kpi_assignments
      WHERE orgId = ? AND kpiKey = ? AND isActive = FALSE AND userId LIKE 'worker:%'`,
  )
    .bind(orgId, kpiKey)
    .all<{ subjectId: string }>();
  const excluded = new Set(
    (off.results ?? [])
      .map((x) => parseSubjectId(x.subjectId))
      .filter((x): x is { type: "worker"; id: string; workerId: string } => x?.type === "worker")
      .map((x) => x.workerId),
  );
  let appliesTo = 0;
  for (const r of rows) {
    const s = parseSubjectId(r.userId);
    if (s?.type === "dept" && r.isActive !== false) appliesTo += deptReach(workers, s.deptCode, excluded).applies;
  }
  return c.json({ success: true, saved: rows.length, appliesTo });
});

/**
 * Weights should total 100 across a person's RATIO KPIs.
 *
 * Reported, not enforced: a half-finished assignment is a normal state to save
 * in, and refusing it would make the admin juggle the last two rows to get out
 * of the dialog. The card shows what it was actually scored out of either way.
 */
function weightAdvice(rows: Array<{ kpiKey: string; weight?: number; isActive?: boolean }>) {
  let total = 0;
  for (const r of rows) {
    if (r.isActive === false) continue;
    if (kpiByKey(String(r.kpiKey))?.shape === "GATE") continue;
    total += Number(r.weight) || 0;
  }
  return {
    weightTotal: Math.round(total * 10) / 10,
    weightWarning:
      total === 100 ? null : `Weights total ${Math.round(total * 10) / 10}, not 100`,
  };
}

export default app;
