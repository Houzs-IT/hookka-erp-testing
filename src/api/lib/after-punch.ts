// ---------------------------------------------------------------------------
// after-punch: what a punch sets off, done behind the reply (owner 2026-12-27:
// let them punch first, work the hours out afterwards).
//
// The punch writes one row and answers. The rest is work on pay, so it may not
// get lost: the punch leaves a mark on its own row, in the same statement,
// `after_punch_open` = "<ISO time> <what is still to do>":
//   HOURS   working_hour_entries of a day punched out
//   DOCK    its automatic short-hour dock, always AFTER the hours: the dock reads
//           them to see an absent day (BUG-2026-08-01-005)
//   OLDER   days before that the worker never punched out of are to be closed
//   SHIFT   the standard shift of a day closed that way
//   RETRY   it failed in the five-minute job before; no page waits for it
//
// Each step runs in ONE transaction that first locks the row, reads the times as
// they are now, and takes its word out of the mark. So a step is done and gone, or
// not done and still marked, wherever the work is cut off. A second run waits for
// the lock, finds nothing left and changes nothing.
//
// Who does it: the punch itself behind its reply; a page of the same worker that
// is opened before that is through (finishOwnPunches); the five-minute job for
// what is left (finishPunchesLeft). An office correction of the times works
// everything out itself and removes the mark.
// ---------------------------------------------------------------------------
import { computeAttendanceDay, hhmmToMinutes } from "../../lib/attendance-rules";
import { resolvePayRulesAsOf, toAttendanceRules } from "../../lib/pay-rules";
import { metricsNullable } from "../routes/attendance";
import { ensureDeductionSourceColumn, maybeApplyAutoPunchDock } from "./attendance-deduct";
import { ensureAttendanceGeo } from "./attendance-read";
import { freshReads } from "./db-reads";
import { ensurePayRuleVersions, loadPayRuleVersions } from "./pay-rules-store";
import { autofillWorkingHoursFromPunch, ensureDeptScanEvents } from "./punch-autofill";
import type { SupabaseAdapter } from "./supabase-compat";
import { bumpWorkers } from "./worker-pack-version";

// Every write to attendance_records bumps updated_at (BUG-2026-10-01-245). Same
// ISO text the column default and attendance.ts write.
export const BUMP_UPDATED_AT = "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const STEPS = ["SHIFT", "HOURS", "DOCK", "OLDER"] as const;
type Step = (typeof STEPS)[number];

/** The mark for work that begins now. Job and pages compare its first 24 letters as a time. */
export const punchMark = (...steps: Step[]): string => [new Date().toISOString(), ...steps].join(" ");

/** The job leaves younger marks to the punch that made them. */
const LEFT_AFTER_MS = 2 * 60_000;
/** Of the five-minute job. The next run goes on. */
const PUNCHES_A_TIME = 20;

type PunchRow = {
  id: string;
  employeeId: string;
  departmentCode: string | null;
  date: string;
  clockIn: string | null;
  clockOut: string | null;
};
type OpenRow = PunchRow & { mark: string };

/** One transaction on the real database; the in-memory ones of the tests have none. */
function together<T>(db: D1Database, work: (tx: D1Database) => Promise<T>): Promise<T> {
  const whole = (db as Partial<Pick<SupabaseAdapter, "allOrNothing">>).allOrNothing;
  return typeof whole === "function"
    ? whole.call(db, (tx) => work(tx as unknown as D1Database)) as Promise<T>
    : work(db);
}

const workerOf = async (db: D1Database, id: string) => {
  const w = await db
    .prepare("SELECT departmentCode, workingHoursPerDay FROM workers WHERE id = ?")
    .bind(id)
    .first<{ departmentCode: string | null; workingHoursPerDay: number | null }>();
  return { departmentCode: w?.departmentCode ?? null, hours: Number(w?.workingHoursPerDay) || 9 };
};

/**
 * Hours for a BROKEN PUNCH (owner 2026-08-01, 「前期我们松一点通融点」), else 0. A worker
 * who forgot the morning punch and tapped in AND out at knock-off leaves a window
 * with no payable minutes (18:01 in / 18:02 out). The normal path writes nothing
 * for it, so the day logs 0h and counts as a full absence, for someone who was at
 * the factory to punch at all. When `brokenPunchCreditsFullDay` is on, the
 * contracted shift is credited instead, exactly as for a forgotten punch-OUT.
 * The rule is effective-dated: switched off from a date, it is an absence again.
 */
async function brokenPunchHours(db: D1Database, row: PunchRow, shiftHours: number): Promise<number> {
  const cfg = resolvePayRulesAsOf(await loadPayRuleVersions(db), row.date);
  if (!cfg.brokenPunchCreditsFullDay) return 0;
  const inMin = hhmmToMinutes(row.clockIn);
  const outMin = hhmmToMinutes(row.clockOut);
  if (inMin == null || outMin == null || outMin <= inMin) return shiftHours;
  const day = computeAttendanceDay(inMin, outMin, toAttendanceRules(cfg));
  return day.regularWorkMin <= 0 && day.otMin <= 0 ? shiftHours : 0;
}

/**
 * Close a day somebody punched into and never out of. Per Wei Siang 2026-06-16:
 * once it's past midnight with no clock-out it counts as a forgotten punch. That
 * day STILL pays as a NORMAL shift (standard hours, NO overtime, NO short-hour
 * dock; a missed punch isn't a real short/long day) and is FLAGGED in Attendance
 * so the office sees it. Two triggers, sharing this one helper so the rule never
 * drifts: the worker's next clock-in (OLDER) and the midnight cron
 * (autoCloseStalePunches), for a worker who does not return the next day.
 * Never closes twice: `clockOut IS NULL`.
 *
 * BUG-2026-08-01-004: closing the punch is not enough. Pay reads
 * working_hour_entries, NOT attendance_records: a day with no entries is an
 * ABSENCE and docks a full day. So the same statement marks the row SHIFT, and
 * the caller finishes it with finishPunch.
 */
async function autoCloseForgottenPunch(
  db: D1Database,
  row: Pick<PunchRow, "id" | "date" | "clockIn">,
  payRules: Awaited<ReturnType<typeof loadPayRuleVersions>>,
  workingHoursPerDay: number,
  canClearMetrics: boolean,
): Promise<void> {
  if (!row.clockIn) return;
  const { endMin } = toAttendanceRules(resolvePayRulesAsOf(payRules, (row.date || "").slice(0, 10)));
  const outTime = `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(endMin % 60).padStart(2, "0")}`;
  const stdMin = (workingHoursPerDay || 9) * 60;
  // BUG-2026-08-13-103 (C15): the measured columns are cleared, never worked out
  // from the shift. workingMinutes = stdMin stays, because that one is the owner's
  // stated RULE for a forgotten punch and the row says so in `notes`.
  const clearMetrics = canClearMetrics ? "productionTimeMinutes = NULL, efficiencyPct = NULL," : "";
  await db
    .prepare(
      `UPDATE attendance_records
         SET clockOut = ?, workingMinutes = ?, ${clearMetrics}
             overtimeMinutes = 0, ${BUMP_UPDATED_AT},
             notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes END,
             after_punch_open = ?
       WHERE id = ? AND clockOut IS NULL`,
    )
    .bind(outTime, stdMin, "Forgot to punch out — auto-counted as a normal shift", punchMark("SHIFT"), row.id)
    .run();
}

/** One step, inside its transaction. Answers the older days it closed. */
async function doStep(db: D1Database, step: Step, row: OpenRow, canClearMetrics: boolean): Promise<string[]> {
  if (step === "OLDER") {
    const older = await db
      .prepare(
        `SELECT id, date, clockIn FROM attendance_records
          WHERE employeeId = ? AND date < ? AND clockIn IS NOT NULL AND clockOut IS NULL ORDER BY id`,
      )
      .bind(row.employeeId, row.date)
      .all<PunchRow>();
    const days = older.results ?? [];
    if (days.length === 0) return [];
    const { hours } = await workerOf(db, row.employeeId);
    const payRules = await loadPayRuleVersions(db);
    for (const d of days) await autoCloseForgottenPunch(db, d, payRules, hours, canClearMetrics);
    return days.map((d) => d.id);
  }
  // The office has opened the day again since: nothing to work out.
  if (!row.clockIn || !row.clockOut) return [];
  const punch = { workerId: row.employeeId, date: (row.date || "").slice(0, 10), clockIn: row.clockIn, clockOut: row.clockOut };
  if (step === "DOCK") {
    await maybeApplyAutoPunchDock(db, punch);
    return [];
  }
  // Working Hours from the punch and the day's department scans (owner
  // 2026-06-11). Never overwrites rows the office keyed.
  const worker = await workerOf(db, row.employeeId);
  await autofillWorkingHoursFromPunch(db, {
    ...punch,
    attendanceId: row.id,
    // A closed day keeps the department it was punched into. Its hours are the
    // CONTRACTED shift, so a late or inverted punch can't shrink it.
    homeDeptCode: step === "SHIFT" ? row.departmentCode : worker.departmentCode,
    fixedHours: step === "SHIFT" ? worker.hours : (await brokenPunchHours(db, row, worker.hours)) || null,
  });
  return [];
}

/**
 * Does what is still marked on one attendance row. True when nothing is left.
 * A step that fails keeps its word in the mark and does not hold up the others,
 * except the dock, which waits for the hours.
 */
export async function finishPunch(db: D1Database, id: string): Promise<boolean> {
  // Tables and columns first: these must not run inside the transaction.
  await ensureAttendanceGeo(db);
  await ensureDeptScanEvents(db);
  await ensurePayRuleVersions(db);
  await ensureDeductionSourceColumn(db);
  const canClearMetrics = await metricsNullable(db);

  const failed = new Set<string>();
  const closed: string[] = [];
  let workerId: string | null = null;
  let left = true;
  // Four steps, and the few a further punch puts there meanwhile.
  for (let i = 0; left && i < 12; i++) {
    const now: { step?: Step } = {};
    try {
      const done = await together(db, async (tx) => {
        const row = await tx
          .prepare(
            `UPDATE attendance_records SET after_punch_open = after_punch_open, ${BUMP_UPDATED_AT}
              WHERE id = ? AND after_punch_open IS NOT NULL
             RETURNING id, employeeId, departmentCode, date, clockIn, clockOut, after_punch_open AS "mark"`,
          )
          .bind(id)
          .first<OpenRow>();
        if (!row) return null;
        const [since, ...words] = row.mark.split(" ");
        now.step = STEPS.find((s) => words.includes(s) && !failed.has(s) && !(s === "DOCK" && failed.has("HOURS")));
        if (!now.step && failed.size > 0) return null;
        const older = now.step ? await doStep(tx, now.step, row, canClearMetrics) : [];
        const rest = words.filter((w) => w !== now.step);
        const mark = STEPS.some((s) => rest.includes(s)) ? [since, ...rest].join(" ") : null;
        await tx.prepare(`UPDATE attendance_records SET after_punch_open = ?, ${BUMP_UPDATED_AT} WHERE id = ?`).bind(mark, id).run();
        return { workerId: row.employeeId, older, more: mark !== null };
      });
      if (!done) {
        left = failed.size > 0;
        break;
      }
      workerId = done.workerId;
      closed.push(...done.older);
      left = done.more;
    } catch (e) {
      if (!now.step) throw e;
      console.error(`[after-punch] ${now.step} of ${id} failed, it is tried again:`, e);
      failed.add(now.step);
    }
  }
  // The hours and the dock are what My Pay counts.
  await bumpWorkers(db, [workerId]);
  for (const day of closed) {
    if (!(await finishPunch(db, day))) left = true;
  }
  return !left;
}

/** `finishPunch` for a caller that has its own answer to give: never throws. */
export async function finishPunchQuietly(db: D1Database, id: string): Promise<boolean> {
  try {
    return await finishPunch(db, id);
  } catch (e) {
    console.error(`[after-punch] ${id} is left for the five-minute job:`, e);
    return false;
  }
}

/**
 * Before a worker's own page is worked out: what his last punch left open is
 * finished first, so the page never shows a punched-out day without its hours.
 * `reads`: a freshReads handle, asked in the same tick, so the question travels
 * with the page's own. The page has called ensureAttendanceGeo. True when something
 * was finished: what the page has read about hours by then is out of date.
 */
export async function finishOwnPunches(db: D1Database, workerId: string, reads: D1Database): Promise<boolean> {
  try {
    const open = await reads
      .prepare("SELECT id FROM attendance_records WHERE employeeId = ? AND after_punch_open IS NOT NULL AND after_punch_open NOT LIKE '%RETRY%'")
      .bind(workerId)
      .all<{ id: string }>();
    for (const r of open.results ?? []) await finishPunchQuietly(db, r.id);
    return (open.results ?? []).length > 0;
  } catch (e) {
    console.warn("[after-punch] could not look for open work, the page is shown without it:", e);
    return false;
  }
}

/** The five-minute job: work whose request was cut off, or that failed. */
export async function finishPunchesLeft(db: D1Database, hasTime: () => boolean): Promise<{ done: number; failed: number }> {
  await ensureAttendanceGeo(db);
  const res = await freshReads(db)
    .prepare(
      `SELECT id, after_punch_open AS "mark" FROM attendance_records
        WHERE after_punch_open < ? ORDER BY after_punch_open LIMIT ${PUNCHES_A_TIME}`,
    )
    .bind(new Date(Date.now() - LEFT_AFTER_MS).toISOString())
    .all<{ id: string; mark: string }>();
  const out = { done: 0, failed: 0 };
  for (const r of res.results ?? []) {
    if (!hasTime()) break;
    if (await finishPunchQuietly(db, r.id)) {
      out.done++;
      continue;
    }
    out.failed++;
    // To the end of the queue: one that always fails must not keep the others out.
    await db
      .prepare(
        `UPDATE attendance_records
            SET after_punch_open = ? || SUBSTR(after_punch_open, 25) || CASE WHEN after_punch_open LIKE '%RETRY%' THEN '' ELSE ' RETRY' END, ${BUMP_UPDATED_AT}
          WHERE id = ? AND after_punch_open IS NOT NULL`,
      )
      .bind(new Date().toISOString(), r.id)
      .run()
      .catch((e) => console.error(`[after-punch] ${r.id} could not be put back:`, e));
  }
  return out;
}

// Midnight cron entry: close EVERY worker's prior-day open punch (date < today
// MYT, clocked in, never out), even workers who don't return the next day, the
// gap the per-clock-in self-heal can't cover. Joins `workers` for each one's
// standard shift length. Best-effort per row so one bad row never aborts the
// batch; returns a small tally for the cron log. Exposed via the CRON_SECRET-
// gated POST /api/internal/auto-clockout in worker.ts (the app entry).
export async function autoCloseStalePunches(db: D1Database): Promise<{ scanned: number; closed: number }> {
  await ensureAttendanceGeo(db);
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const stale = await freshReads(db)
    .prepare(
      `SELECT a.id, a.employeeId, a.date, a.clockIn, COALESCE(w.workingHoursPerDay, 9) AS whpd
         FROM attendance_records a
         LEFT JOIN workers w ON w.id = a.employeeId
        WHERE a.date < ? AND a.clockIn IS NOT NULL AND a.clockOut IS NULL`,
    )
    .bind(today)
    .all<PunchRow & { whpd: number }>();
  const rows = stale.results ?? [];
  const payRules = await loadPayRuleVersions(db);
  const canClearMetrics = await metricsNullable(db);
  let closed = 0;
  for (const r of rows) {
    try {
      await autoCloseForgottenPunch(db, r, payRules, Number(r.whpd) || 9, canClearMetrics);
      await bumpWorkers(db, [r.employeeId]);
      await finishPunchQuietly(db, r.id);
      closed++;
    } catch (e) {
      console.warn("[auto-clockout] skip row", r.id, e);
    }
  }
  return { scanned: rows.length, closed };
}
