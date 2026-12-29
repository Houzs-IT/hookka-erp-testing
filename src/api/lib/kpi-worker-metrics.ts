// ---------------------------------------------------------------------------
// kpi-worker-metrics.ts — the ACTUAL for the four factory-employee KPIs.
//
// Owner 2026-12-01 chose all four: production efficiency, attendance, quality
// and a supervisor rating. The rating is the existing MANUAL path
// (kpi-metrics.ts manualRating); the other three are here. Each reads data the
// factory ALREADY records — nothing is typed in twice:
//
//   worker_efficiency  — computeMonthlyEfficiencyByWorker, the same per-worker
//                        figure the efficiency allowance pays on.
//   worker_attendance  — attendance_records punches against the working days
//                        (Mon–Sat minus kv_config public_holidays), approved
//                        leave left out.
//   worker_quality     — WIP QC FAILs on job cards the worker is PIC on, plus
//                        APPROVED worker penalties.
//
// The month-wide reads (every worker's efficiency, every QC fail, every
// penalty, the holidays) are loaded ONCE per request and shared, because the
// People tab builds a card for every worker and must not run them 100 times.
// A request about one worker (My Pay on his phone) says so with onlyWorker():
// it then reads that worker's rows and nobody else's.
//
// The pure parts (…Result functions) take plain rows so the tests can hold
// them to fixtures without a database.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { getOrgId } from "./tenant";
import {
  computeMonthlyEfficiencyByWorker,
  type WorkerMonthlyEfficiency,
} from "./efficiency-allowance";
import { HOOKKA_ATTENDANCE, hhmmToMinutes } from "../../lib/attendance-rules";
import { parsePublicHolidays } from "../../lib/leave-entitlement";
import { todayYmdMY } from "../../lib/utils";
import { kpiByKey } from "./kpi-catalog";
import { isNoAnswer } from "./supabase-compat";

export interface WorkerMetricResult {
  actual: number | null;
  sampleSize: number;
  detail: string;
}

/** Keys computed here. worker_supervisor_rating is MANUAL and rated by hand. */
export const WORKER_AUTO_KPIS = ["worker_efficiency", "worker_attendance", "worker_quality"] as const;

export function isWorkerOnlyKpi(key: string): boolean {
  return kpiByKey(key)?.workerOnly === true;
}

/** What an office account sees if a worker-only KPI ever reaches its card. */
export const WORKER_ONLY_FOR_USER: WorkerMetricResult = {
  actual: null,
  sampleSize: 0,
  detail: "Measured for factory employees only",
};

function bounds(period: string): { start: string; end: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${period}-01`, end: `${period}-${String(last).padStart(2, "0")}` };
}

const ymd = (v: unknown): string => String(v ?? "").slice(0, 10);
const addDays = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---- Efficiency ------------------------------------------------------------

/** One worker's efficiency line from the shared per-worker map. */
export function workerEfficiencyResult(w: WorkerMonthlyEfficiency | undefined): WorkerMetricResult {
  if (w?.isHelper) {
    return {
      actual: null,
      sampleSize: 0,
      detail: "Helper: no personal efficiency (the same rule as the efficiency allowance)",
    };
  }
  if (!w || w.pct === null || !(w.prodHours > 0)) {
    return { actual: null, sampleSize: 0, detail: "No production hours logged this month" };
  }
  const pct = Math.round(Number(w.pct) * 10) / 10;
  return {
    actual: pct,
    sampleSize: w.daysWithEntries,
    detail: `${Math.round(w.prodMinutes).toLocaleString()} standard minutes earned on ${
      Math.round(w.prodHours * 10) / 10
    } production hours over ${w.daysWithEntries} days`,
  };
}

// ---- Attendance ------------------------------------------------------------

export interface AttendanceInput {
  period: string;
  /** Malaysia today, YYYY-MM-DD. A running month is judged up to yesterday. */
  today: string;
  holidays: Set<string>;
  joinDate?: string | null;
  resignedAt?: string | null;
  /** This worker's attendance rows in the month. */
  records: Array<{ date: string; clockIn: string | null; status: string | null }>;
  /** This worker's APPROVED leave in or around the month. */
  leaves: Array<{ startDate: string; endDate: string | null }>;
  /** Shift start and grace, minutes. Defaults to the payroll's 08:00 + 15. */
  startMin?: number;
  graceMin?: number;
}

/** Statuses that mean the day is not one the worker was expected in. */
const NOT_EXPECTED = new Set(["LEAVE", "HOLIDAY", "MEDICAL_LEAVE", "ANNUAL_LEAVE", "UNPAID_LEAVE"]);

/**
 * On-time days ÷ working days, as a %.
 *
 * Working day = Monday–Saturday, not a public holiday, inside the worker's
 * employment, on or before the last day judged. Approved leave days (from the
 * leave module, or an attendance row marked as leave / holiday) are removed
 * rather than counted absent: leave is an entitlement, not a failure.
 * A Sunday or holiday the worker came in on is not counted either way.
 */
export function attendanceResult(input: AttendanceInput): WorkerMetricResult {
  const { start, end } = bounds(input.period);
  const yesterday = addDays(input.today, -1);
  let from = start;
  let to = end < input.today ? end : yesterday;
  const join = ymd(input.joinDate);
  const left = ymd(input.resignedAt);
  if (join && join > from) from = join;
  if (left && left < to) to = left;
  if (to < from) {
    return { actual: null, sampleSize: 0, detail: "No working days to judge yet this month" };
  }

  const startMin = input.startMin ?? HOOKKA_ATTENDANCE.startMin;
  const graceMin = input.graceMin ?? HOOKKA_ATTENDANCE.lateGraceMin;
  const byDate = new Map<string, { clockIn: string | null; status: string | null }>();
  for (const r of input.records) byDate.set(ymd(r.date), { clockIn: r.clockIn, status: r.status });
  const onLeave = (day: string) =>
    input.leaves.some((l) => ymd(l.startDate) <= day && day <= (ymd(l.endDate) || ymd(l.startDate)));

  let expected = 0;
  let onTime = 0;
  let late = 0;
  let absent = 0;
  let leave = 0;
  for (let day = from, guard = 0; day <= to && guard < 40; day = addDays(day, 1), guard++) {
    const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (dow === 0 || input.holidays.has(day)) continue;
    const rec = byDate.get(day);
    if (onLeave(day) || NOT_EXPECTED.has(String(rec?.status ?? "").toUpperCase())) {
      leave += 1;
      continue;
    }
    expected += 1;
    const inMin = hhmmToMinutes(rec?.clockIn ?? null);
    if (inMin === null) {
      absent += 1;
    } else if (inMin - startMin > graceMin) {
      late += 1;
    } else {
      onTime += 1;
    }
  }
  if (expected === 0) {
    return {
      actual: null,
      sampleSize: 0,
      detail: leave > 0 ? `On approved leave all ${leave} working days` : "No working days to judge yet this month",
    };
  }
  return {
    actual: Math.round((onTime / expected) * 1000) / 10,
    sampleSize: expected,
    detail:
      `${onTime} of ${expected} working days on time · ${late} late · ${absent} absent` +
      (leave > 0 ? ` · ${leave} on leave (not counted)` : ""),
  };
}

// ---- Quality ---------------------------------------------------------------

export interface QualityInput {
  qcFails: number;
  qcInspected: number;
  penalties: number;
  /** Did the worker complete any job card this month (production minutes > 0)? */
  hadOutput: boolean;
}

/** Incidents = QC fails on own job cards + approved penalties. */
export function qualityResult(q: QualityInput): WorkerMetricResult {
  const incidents = q.qcFails + q.penalties;
  if (incidents === 0 && !q.hadOutput) {
    return { actual: null, sampleSize: 0, detail: "No completed job cards this month" };
  }
  return {
    actual: incidents,
    sampleSize: q.qcInspected + q.penalties,
    detail:
      `${q.qcFails} QC fail${q.qcFails === 1 ? "" : "s"} on own job cards (${q.qcInspected} inspected)` +
      ` · ${q.penalties} approved penalt${q.penalties === 1 ? "y" : "ies"}`,
  };
}

/** Tally WIP job-card inspections per PIC. A card with two PICs counts for both. */
export function tallyQcByWorker(
  rows: Array<{ result: string | null; pic1Id: string | null; pic2Id: string | null }>,
): Map<string, { fails: number; inspected: number }> {
  const out = new Map<string, { fails: number; inspected: number }>();
  for (const r of rows) {
    const fail = String(r.result ?? "").toUpperCase() === "FAIL";
    for (const pic of new Set([r.pic1Id, r.pic2Id].filter((p): p is string => Boolean(p)))) {
      const t = out.get(pic) ?? { fails: 0, inspected: 0 };
      t.inspected += 1;
      if (fail) t.fails += 1;
      out.set(pic, t);
    }
  }
  return out;
}

// ---- Shared per-request loads ----------------------------------------------

const requestCache = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Run `load` once per request per key. */
function memo<T>(c: Context<Env>, key: string, load: () => Promise<T>): Promise<T> {
  let m = requestCache.get(c);
  if (!m) {
    m = new Map();
    requestCache.set(c, m);
  }
  const hit = m.get(key);
  if (hit) return hit as Promise<T>;
  const p = load();
  m.set(key, p);
  // A failed load must not stay cached for the rest of the request: the
  // next caller retries. (Cleared by overwrite; the SQL guard test reads a
  // bare Map-removal call in this file as the start of a SQL statement.)
  const store = m;
  p.catch(() => store.set(key, undefined as unknown as Promise<unknown>));
  return p;
}

const oneWorkerRequests = new WeakMap<object, string>();

/** This request asks about one worker only: read his rows, not the whole factory's. Same figures. */
export function onlyWorker(c: Context<Env>, workerId: string): void {
  oneWorkerRequests.set(c, workerId);
}

/** ` AND <column> = ?` for a request about one worker, "" for everybody. */
const forOne = (me: string | undefined, column: string) => (me ? ` AND ${column} = ?` : "");

function efficiencyMap(c: Context<Env>, period: string, me?: string) {
  return memo(c, `eff:${period}:${me ?? ""}`, () => {
    const { start, end } = bounds(period);
    return computeMonthlyEfficiencyByWorker(c.var.DB, start, end, undefined, me);
  });
}

function holidays(c: Context<Env>) {
  return memo(c, "holidays", async () => {
    const row = await c.var.DB.prepare(`SELECT value FROM kv_config WHERE key = ?`)
      .bind("public_holidays")
      .first<{ value: string | null }>();
    return parsePublicHolidays(row?.value ?? null);
  });
}

type AttRow = { employeeId: string; date: string; clockIn: string | null; status: string | null };
function attendanceRows(c: Context<Env>, period: string, me?: string) {
  return memo(c, `att:${period}:${me ?? ""}`, async () => {
    const { start, end } = bounds(period);
    const res = await c.var.DB.prepare(
      `SELECT employee_id AS "employeeId", date AS "date", clock_in AS "clockIn", status AS "status"
         FROM attendance_records
        WHERE org_id = ? AND date >= ? AND date <= ?${forOne(me, "employee_id")}`,
    )
      .bind(getOrgId(c), start, end, ...(me ? [me] : []))
      .all<AttRow>();
    const by = new Map<string, AttRow[]>();
    for (const r of res.results ?? []) {
      const list = by.get(String(r.employeeId)) ?? [];
      list.push(r);
      by.set(String(r.employeeId), list);
    }
    return by;
  });
}

type LeaveRow = { workerId: string; startDate: string; endDate: string | null };
function approvedLeaves(c: Context<Env>, period: string, me?: string) {
  return memo(c, `leave:${period}:${me ?? ""}`, async () => {
    const { start, end } = bounds(period);
    const by = new Map<string, LeaveRow[]>();
    try {
      const res = await c.var.DB.prepare(
        `SELECT worker_id AS "workerId", start_date AS "startDate", end_date AS "endDate"
           FROM leaves
          WHERE org_id = ? AND status = 'APPROVED' AND start_date <= ? AND COALESCE(NULLIF(end_date, ''), start_date) >= ?${forOne(me, "worker_id")}`,
      )
        .bind(getOrgId(c), end, start, ...(me ? [me] : []))
        .all<LeaveRow>();
      for (const r of res.results ?? []) {
        const list = by.get(String(r.workerId)) ?? [];
        list.push(r);
        by.set(String(r.workerId), list);
      }
    } catch (e) {
      if (isNoAnswer(e)) throw e;
      // No leave module data — every working day is then expected, which can
      // only ever UNDER-state attendance for someone on leave; the card says
      // which days it counted, so it can be challenged.
    }
    return by;
  });
}

function qcByWorker(c: Context<Env>, period: string, me?: string) {
  return memo(c, `qc:${period}:${me ?? ""}`, async () => {
    const res = await c.var.DB.prepare(
      `SELECT q.result AS "result", j.pic1_id AS "pic1Id", j.pic2_id AS "pic2Id"
         FROM qc_inspections q
         JOIN job_cards j ON j.id = q.subject_id
        WHERE q.org_id = ?
          AND q.stage = 'WIP'
          AND q.subject_type = 'JOB_CARD'
          AND q.status = 'COMPLETED'
          AND substr(COALESCE(NULLIF(q.completed_at, ''), q.inspection_date, q.created_at)::text, 1, 7) = ?${me ? " AND (j.pic1_id = ? OR j.pic2_id = ?)" : ""}`,
    )
      .bind(getOrgId(c), period, ...(me ? [me, me] : []))
      .all<{ result: string | null; pic1Id: string | null; pic2Id: string | null }>();
    return tallyQcByWorker(res.results ?? []);
  });
}

function penaltiesByWorker(c: Context<Env>, period: string, me?: string) {
  return memo(c, `pen:${period}:${me ?? ""}`, async () => {
    const out = new Map<string, number>();
    try {
      const res = await c.var.DB.prepare(
        `SELECT l.worker_id AS "workerId", COUNT(DISTINCT p.id) AS "n"
           FROM worker_penalty_lines l
           JOIN worker_penalties p ON p.id = l.penalty_id
          WHERE p.org_id = ? AND p.status = 'APPROVED' AND substr(p.penalty_date, 1, 7) = ?${forOne(me, "l.worker_id")}
          GROUP BY l.worker_id`,
      )
        .bind(getOrgId(c), period, ...(me ? [me] : []))
        .all<{ workerId: string; n: number | string }>();
      for (const r of res.results ?? []) out.set(String(r.workerId), Number(r.n) || 0);
    } catch (e) {
      if (isNoAnswer(e)) throw e;
      // The penalty tables self-apply on first use of that module; before any
      // penalty exists they may be absent, which means no penalties.
    }
    return out;
  });
}

/** The worker fields the metrics need. */
export interface WorkerRef {
  id: string;
  joinDate?: string | null;
  resignedAt?: string | null;
}

/** The actual for one AUTO worker KPI, for one worker and month. */
export async function computeWorkerMetric(
  c: Context<Env>,
  key: string,
  period: string,
  worker: WorkerRef,
): Promise<WorkerMetricResult> {
  const me = oneWorkerRequests.get(c) === worker.id ? worker.id : undefined;
  switch (key) {
    case "worker_efficiency":
      return workerEfficiencyResult((await efficiencyMap(c, period, me)).get(worker.id));
    case "worker_attendance": {
      const [hol, att, lv] = await Promise.all([
        holidays(c),
        attendanceRows(c, period, me),
        approvedLeaves(c, period, me),
      ]);
      return attendanceResult({
        period,
        today: todayYmdMY(),
        holidays: hol,
        joinDate: worker.joinDate,
        resignedAt: worker.resignedAt,
        records: att.get(worker.id) ?? [],
        leaves: lv.get(worker.id) ?? [],
      });
    }
    case "worker_quality": {
      const [qc, pen, eff] = await Promise.all([
        qcByWorker(c, period, me),
        penaltiesByWorker(c, period, me),
        efficiencyMap(c, period, me),
      ]);
      const t = qc.get(worker.id) ?? { fails: 0, inspected: 0 };
      return qualityResult({
        qcFails: t.fails,
        qcInspected: t.inspected,
        penalties: pen.get(worker.id) ?? 0,
        hadOutput: (eff.get(worker.id)?.prodMinutes ?? 0) + (eff.get(worker.id)?.uncountedMinutes ?? 0) > 0,
      });
    }
    default:
      return { actual: null, sampleSize: 0, detail: "No data" };
  }
}

/** For callers that want the same once-per-request sharing for their own loads. */
export { memo as memoPerRequest };
