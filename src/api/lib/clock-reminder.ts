// ---------------------------------------------------------------------------
// clock-reminder.ts — who the clock in / clock out push is true for, on the
// Malaysia day `today`. One query per fact, for everybody at once.
//
//   IN   employed today, no clock-in today, not on approved leave today, and
//        today is an ordinary working day (the pay rules' WEEKDAY: not Sunday,
//        not a public holiday).
//   OUT  clocked in today and not clocked out (any day of the week).
//
// A fact that cannot be read does not silence anybody: the reminder goes out.
// ---------------------------------------------------------------------------
import { employedOnParams, employedOnSql } from "../../lib/employment";
import { payDayType } from "../../lib/labor-engine";
import { loadPublicHolidays } from "./attendance-deduct";

type Row = Record<string, unknown>;

async function rowsOrNull(db: D1Database, what: string, sql: string, ...binds: string[]): Promise<Row[] | null> {
  try {
    const res = await db.prepare(sql).bind(...binds).all<Row>();
    return res.results ?? [];
  } catch (e) {
    console.error(`[clock-reminder] could not read ${what}:`, e);
    return null;
  }
}

/** The subset of `workerIds` the reminder should go to. */
export async function clockReminderTargets(
  db: D1Database,
  kind: "IN" | "OUT",
  today: string,
  workerIds: string[],
): Promise<string[]> {
  if (workerIds.length === 0) return [];

  if (kind === "IN") {
    let holidays: Set<string> = new Set();
    try {
      holidays = await loadPublicHolidays(db);
    } catch (e) {
      console.error("[clock-reminder] could not read public holidays:", e);
    }
    if (payDayType(today, holidays) !== "WEEKDAY") return [];
  }

  const employed = await rowsOrNull(db, "workers", `SELECT id FROM workers WHERE ${employedOnSql("")}`, ...employedOnParams(today));
  const employedIds = employed && new Set(employed.map((r) => String(r.id)));
  let targets = employedIds ? workerIds.filter((id) => employedIds.has(id)) : workerIds;

  const punches = await rowsOrNull(db, "attendance", "SELECT employeeId, clockIn, clockOut FROM attendance_records WHERE date = ?", today);
  const clockedIn = new Set<string>();
  const clockedOut = new Set<string>();
  for (const r of punches ?? []) {
    const id = String(r.employeeId ?? r.employee_id);
    if (r.clockIn ?? r.clock_in) clockedIn.add(id);
    if (r.clockOut ?? r.clock_out) clockedOut.add(id);
  }

  if (kind === "OUT") {
    return punches ? targets.filter((id) => clockedIn.has(id) && !clockedOut.has(id)) : targets;
  }

  targets = targets.filter((id) => !clockedIn.has(id));
  const leaves = await rowsOrNull(
    db,
    "leave",
    "SELECT workerId FROM leaves WHERE status = 'APPROVED' AND startDate <= ? AND endDate >= ?",
    today,
    today,
  );
  const onLeave = new Set((leaves ?? []).map((r) => String(r.workerId ?? r.worker_id)));
  return targets.filter((id) => !onLeave.has(id));
}
