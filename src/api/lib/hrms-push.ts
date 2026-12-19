// Sends Hookka's clock records to Houzs HRMS (Houzs-HRMS docs/erp-attendance.md), every
// 30 minutes from the agent heartbeat. Hookka keeps one clock pair per worker per day as
// Malaysia wall-clock text ("08:00"); HRMS wants full times with an offset, so the offset
// is added here and a clock-out earlier than the clock-in is taken as the next morning.
// HRMS numbers its staff HK0001 / HKFW0001, not EMP-001, so a worker is sent only once
// HR has filled in workers.hrms_employee_no; the rest are listed for HR. Resending is
// safe: HRMS answers "duplicate" and never rewrites a time it already has.
import type { Env } from "../worker";
import { DEFAULT_ORG_ID } from "./tenant";
import { ensureHrmsColumns } from "./ensure-hrms-columns";

export const HRMS_ATTENDANCE_URL = "https://api.hrms.houzscentury.com/integrations/erp/attendance";
export const HRMS_MIN_KEY_LENGTH = 32;
export const HRMS_BATCH = 100;
export const HRMS_WINDOW_DAYS = 2;

export type HrmsRecord = { employee_no: string; clock_in: string; clock_out?: string };

export type HrmsSourceRow = {
  emp_no: string | null;
  hrms_employee_no: string | null;
  date: string | null;
  clock_in: string | null;
  clock_out: string | null;
};

export type HrmsPushResult = {
  state: "off" | "sent";
  records: number;
  saved: number;
  updated: number;
  duplicates: number;
  rejected: number;
  reasons: string[];
  /** Hookka emp_no of workers who clocked in but have no HRMS number yet. */
  notLinked: string[];
};

/** The first Malaysia work date the push covers: today and the days before it. */
export function hrmsWindowStart(now: Date): string {
  return new Date(now.getTime() + 8 * 3600_000 - HRMS_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
}

function hhmm(v: string | null): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec((v ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

function nextDay(ymd: string): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** One HRMS record per worker-day that has a clock-in and an HRMS number. */
export function buildHrmsRecords(rows: ReadonlyArray<HrmsSourceRow>): { records: HrmsRecord[]; notLinked: string[] } {
  const records: HrmsRecord[] = [];
  const notLinked = new Set<string>();
  for (const r of rows) {
    const date = (r.date ?? "").trim();
    const inAt = hhmm(r.clock_in);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !inAt) continue;
    const employee_no = (r.hrms_employee_no ?? "").trim().toUpperCase();
    if (!employee_no) {
      const own = (r.emp_no ?? "").trim();
      if (own) notLinked.add(own);
      continue;
    }
    const clock_in = `${date}T${inAt}:00+08:00`;
    const outAt = hhmm(r.clock_out);
    if (!outAt || outAt === inAt) {
      records.push({ employee_no, clock_in });
      continue;
    }
    const outDate = outAt < inAt ? nextDay(date) : date;
    records.push({ employee_no, clock_in, clock_out: `${outDate}T${outAt}:00+08:00` });
  }
  return { records, notLinked: [...notLinked].sort() };
}

type HrmsReply = { saved?: number; updated?: number; duplicates?: number; rejected?: Array<{ reason?: string }> };

type PushEnv = Pick<Env["Bindings"], "HRMS_ATTENDANCE_KEY" | "HRMS_ATTENDANCE_URL">;

/** Off until HRMS_ATTENDANCE_KEY is set. Throws when HRMS refuses a batch, so the run shows as failed. */
export async function runHrmsAttendancePush(
  db: Env["Variables"]["DB"],
  env: PushEnv,
  now: Date,
  fetchFn: typeof fetch,
): Promise<HrmsPushResult> {
  const result: HrmsPushResult = { state: "off", records: 0, saved: 0, updated: 0, duplicates: 0, rejected: 0, reasons: [], notLinked: [] };
  const key = (env.HRMS_ATTENDANCE_KEY ?? "").trim();
  if (key.length < HRMS_MIN_KEY_LENGTH) return result;
  const url = (env.HRMS_ATTENDANCE_URL ?? "").trim() || HRMS_ATTENDANCE_URL;

  await ensureHrmsColumns(db);
  const res = await db
    .prepare(
      `SELECT w.emp_no, w.hrms_employee_no, a.date, a.clock_in, a.clock_out
         FROM attendance_records a
         JOIN workers w ON w.id = a.employee_id
        WHERE a.org_id = ? AND a.date >= ? AND a.clock_in IS NOT NULL AND a.clock_in <> ''`,
    )
    .bind(DEFAULT_ORG_ID, hrmsWindowStart(now))
    .all<Record<string, string | null>>();
  // The adapter may hand rows back camelCased; read both spellings.
  const rows: HrmsSourceRow[] = (res.results ?? []).map((r) => ({
    emp_no: r.emp_no ?? r.empNo ?? null,
    hrms_employee_no: r.hrms_employee_no ?? r.hrmsEmployeeNo ?? null,
    date: r.date ?? null,
    clock_in: r.clock_in ?? r.clockIn ?? null,
    clock_out: r.clock_out ?? r.clockOut ?? null,
  }));

  const { records, notLinked } = buildHrmsRecords(rows);
  result.state = "sent";
  result.records = records.length;
  result.notLinked = notLinked;
  const reasons = new Map<string, number>();
  for (let i = 0; i < records.length; i += HRMS_BATCH) {
    const reply = await fetchFn(url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ records: records.slice(i, i + HRMS_BATCH) }),
    });
    if (!reply.ok) {
      const why = reply.status === 401 ? " (the key does not match HRMS)" : reply.status === 503 ? " (HRMS has no key set)" : "";
      throw new Error(`HRMS answered HTTP ${reply.status}${why}`);
    }
    const body: HrmsReply = await reply.json();
    result.saved += Number(body.saved ?? 0);
    result.updated += Number(body.updated ?? 0);
    result.duplicates += Number(body.duplicates ?? 0);
    for (const r of body.rejected ?? []) {
      result.rejected += 1;
      const reason = r.reason ?? "rejected";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  result.reasons = [...reasons].map(([reason, n]) => `${n}x ${reason}`);
  return result;
}

/** One line for the agent console: what was sent, and who HR still has to link. */
export function hrmsPushSummary(r: HrmsPushResult): string {
  if (r.state === "off") return "off: HRMS_ATTENDANCE_KEY is not set";
  const parts = [`sent ${r.records}: saved ${r.saved}, updated ${r.updated}, already there ${r.duplicates}, rejected ${r.rejected}`];
  if (r.reasons.length) parts.push(`rejected because ${r.reasons.join("; ")}`);
  if (r.notLinked.length) {
    const shown = r.notLinked.slice(0, 20).join(", ");
    const more = r.notLinked.length > 20 ? ` and ${r.notLinked.length - 20} more` : "";
    parts.push(`no HRMS employee no, not sent: ${shown}${more}`);
  }
  return parts.join(" · ");
}
