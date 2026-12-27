// ---------------------------------------------------------------------------
// attendance-read.ts — read attendance_records WITHOUT the punch selfies.
//
// Each row carries two base64 JPEGs inline (up to 600 KB each), so `SELECT *`
// drags them out of Postgres, and a route that answers with the raw row sends
// them to the phone. Read through here instead: every column but the two
// photos, plus a has-photo flag for each (BUG-2026-08-13-113). The photo itself
// is read only by GET /api/attendance/:id/photo.
// ---------------------------------------------------------------------------

import { onceSelfApply } from "./self-apply";

// Columns the phone punch writes, added at runtime. Additive, nullable and
// IF NOT EXISTS, so a re-run is a no-op.
export const ensureAttendanceGeo = onceSelfApply("worker-punch-geo", [
  // Soft punch-geofence: the location is kept for review.
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockInLat DOUBLE PRECISION",
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockInLng DOUBLE PRECISION",
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockOutLat DOUBLE PRECISION",
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockOutLng DOUBLE PRECISION",
  // Punch selfie (compressed JPEG data URL) — anti-buddy-punching evidence.
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockInPhoto TEXT",
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clockOutPhoto TEXT",
  // Why a phone punch carries no location (lib/punch-location.ts): denied, unavailable or timeout.
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clock_in_no_location TEXT",
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS clock_out_no_location TEXT",
  // What a punch has set off and is not done yet (lib/after-punch.ts).
  "ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS after_punch_open TEXT",
]);

export const ATTENDANCE_NARROW_COLS = [
  "id",
  "employeeId",
  "employeeName",
  "departmentCode",
  "departmentName",
  "date",
  "clockIn",
  "clockOut",
  "status",
  "workingMinutes",
  "productionTimeMinutes",
  "efficiencyPct",
  "overtimeMinutes",
  "deptBreakdown",
  "notes",
  "clockInLat",
  "clockInLng",
  "clockOutLat",
  "clockOutLng",
  "clock_in_no_location",
  "clock_out_no_location",
  "(clockInPhoto IS NOT NULL) AS hasclockinphoto",
  "(clockOutPhoto IS NOT NULL) AS hasclockoutphoto",
].join(", ");

/** The same columns of a joined row `a`, each named "was.<name in small letters>". */
export const ATTENDANCE_WAS_COLS = ATTENDANCE_NARROW_COLS.split(", ").map((col) => {
  const [, photo, flag] = /^\((\w+) IS NOT NULL\) AS (\w+)$/.exec(col) ?? [];
  return photo ? `(a.${photo} IS NOT NULL) AS "was.${flag}"` : `a.${col} AS "was.${col.toLowerCase()}"`;
}).join(", ");

type Db = { prepare(sql: string): { bind(...args: unknown[]): unknown } };
type Bound<T> = { all(): Promise<{ results?: T[] }>; first(): Promise<T | null> };

// What a named column list cannot survive is a database where nobody has punched
// yet: the geo and photo columns are added at the first punch, and naming a
// missing column is a hard error (42703) where `SELECT *` just omits it. Only
// that error falls back; anything else (a pooler blip) is rethrown rather than
// answered with a second, heavier query.
async function narrow<R>(run: (cols: string) => Promise<R>): Promise<R> {
  try {
    return await run(ATTENDANCE_NARROW_COLS);
  } catch (e) {
    const code = (e as { code?: string } | null)?.code ?? "";
    const msg = e instanceof Error ? e.message : String(e);
    if (code !== "42703" && !/column .* does not exist/i.test(msg)) throw e;
    return run("*");
  }
}

const bound = <T>(db: Db, cols: string, tail: string, args: unknown[]) =>
  db.prepare(`SELECT ${cols} FROM attendance_records ${tail}`).bind(...args) as Bound<T>;

/** `tail` = everything after the table name (WHERE …, ORDER BY …). */
export function attendanceRows<T>(db: Db, tail: string, ...args: unknown[]): Promise<T[]> {
  return narrow(async (cols) => (await bound<T>(db, cols, tail, args).all()).results ?? []);
}

export function attendanceRow<T>(db: Db, tail: string, ...args: unknown[]): Promise<T | null> {
  return narrow((cols) => bound<T>(db, cols, tail, args).first());
}
