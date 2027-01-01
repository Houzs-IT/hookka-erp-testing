import { otMinutesAtLeastMinimum } from "../../lib/attendance-rules";
// ---------------------------------------------------------------------------
// D1-backed attendance route.
//
// Mirrors the old src/api/routes/attendance.ts shape:
//   GET  /api/attendance?date=YYYY-MM-DD             → list records for one day
//   GET  /api/attendance?from=YYYY-MM-DD&to=YYYY-MM-DD → list records in a range
//   GET  /api/attendance                             → list all records
//   POST /api/attendance                             → CLOCK_IN / CLOCK_OUT
//
// `deptBreakdown` is stored as JSON in the DB and parsed back into an array
// in the response so the frontend can render per-department minutes.
//
// ── production_time_minutes / efficiency_pct / dept_breakdown are NOT measured ──
// BUG-2026-08-13-103 (C15). Until this fix the CLOCK_OUT branch below wrote
//
//     productionTimeMinutes = round(workingMinutes × 0.85)
//     efficiencyPct         = productionTimeMinutes ÷ standardMinutes × 100
//     deptBreakdown         = one entry carrying that same figure again, under
//                             the worker's home dept and an EMPTY productCode
//
// i.e. a FIXED RATIO of the clock time, published under three captions that all
// read as measured production. Measured on prod for August 2026:
// 180,928 / 212,850 = 0.85005 — the constant showing through. There has never
// been a writer that measured production time here, so EVERY value this column
// has ever held is `clocked × 0.85`; there is nothing to preserve.
//
// The punch now records only what a punch can observe — clock in, clock out,
// the minutes between them, and the overtime rule applied to those minutes —
// and leaves the three derived columns unwritten. `rowToAttendance` publishes
// them as null / [] so an unknown is never mistaken for a measurement.
// The real labour-efficiency metric lives on /api/department-performance
// (earned standard minutes ÷ clocked minutes) and is untouched by this file.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { getOrgId } from "../lib/tenant";
import { emitAudit } from "../lib/audit";
import { autofillWorkingHoursFromPunch, ensureDeptScanEvents } from "../lib/punch-autofill";
import { ensurePayRuleVersions } from "../lib/pay-rules-store";
import { refusedReads, stopIfRefused } from "../lib/refused-reads";
import { isNoAnswer, type SupabaseAdapter } from "../lib/supabase-compat";
import { hhmmToMinutes } from "../../lib/attendance-rules";
import { AUTO_DOCK_SOURCE, ensureDeductionSourceColumn, maybeApplyAutoPunchDock } from "../lib/attendance-deduct";
import { isPayrollLocked, PAYROLL_LOCKED_ERROR } from "../lib/remove-worker-day";
import { runSelfApply, memoizeSelfApply } from "../lib/self-apply";
import { bumpWorkers } from "../lib/worker-pack-version";
import { attendanceRow, attendanceRows, ensureAttendanceGeo } from "../lib/attendance-read";
import { loadScannedWithoutPunch } from "../lib/scanned-without-punch";
import { todayYmdMY } from "../../lib/utils";
import { upgradeCode } from "../lib/system-upgrade";
import { clearRefusedClockIns, refusedClockIns } from "../lib/system-upgrade-held";

const app = new Hono<Env>();

// ---------------------------------------------------------------------------
// Runtime self-apply — make the two unmeasured metric columns NULLABLE.
//
// 0018_attendance.sql declared them `INTEGER NOT NULL DEFAULT 0`, so "not
// measured" could not be expressed: the only writable values were a number.
// A stored 0 is a claim ("zero production time"), which is the same C15 defect
// one step quieter — so the columns are widened to accept NULL and their
// DEFAULT is dropped, letting an omitted column mean "unknown".
//
// Both statements are idempotent: DROP NOT NULL / DROP DEFAULT on a column
// that already permits NULL / has no default is a no-op in Postgres.
//
// Deliberately NOT awaited as a hard precondition — a punch must never fail
// because a DDL round tripped. `metricsNullable()` reports whether NULL is
// writable, and the write paths below fall back to leaving the columns ALONE
// (never to writing a number) when it is not.
// ---------------------------------------------------------------------------
const NULLABLE_METRIC_DDL = [
  `ALTER TABLE attendance_records ALTER COLUMN production_time_minutes DROP NOT NULL`,
  `ALTER TABLE attendance_records ALTER COLUMN production_time_minutes DROP DEFAULT`,
  `ALTER TABLE attendance_records ALTER COLUMN efficiency_pct DROP NOT NULL`,
  `ALTER TABLE attendance_records ALTER COLUMN efficiency_pct DROP DEFAULT`,
];

let _pendingNullableMetrics: Promise<void> | null = null;
export function ensureAttendanceMetricsNullable(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => _pendingNullableMetrics, (p) => { _pendingNullableMetrics = p; }, async () => {
    await runSelfApply(db, "attendance", NULLABLE_METRIC_DDL);
  });
}

/**
 * True when `production_time_minutes` / `efficiency_pct` can be written NULL.
 * On failure returns false — the caller then OMITS the columns from its write.
 * It must never respond by computing a value: that is the bug this fixes.
 */
export async function metricsNullable(db: D1Database): Promise<boolean> {
  try {
    await ensureAttendanceMetricsNullable(db);
    return true;
  } catch (e) {
    console.warn("[attendance] metric columns still NOT NULL; leaving them unwritten:", e);
    return false;
  }
}

type AttendanceRow = {
  id: string;
  employeeId: string;
  employeeName: string;
  departmentCode: string;
  departmentName: string;
  date: string;
  clockIn: string | null;
  clockOut: string | null;
  clockInLat: number | null;
  clockInLng: number | null;
  clockOutLat: number | null;
  clockOutLng: number | null;
  clockInPhoto: string | null;
  clockOutPhoto: string | null;
  status: string;
  workingMinutes: number;
  productionTimeMinutes: number;
  efficiencyPct: number;
  overtimeMinutes: number;
  deptBreakdown: string;
  notes: string;
  created_at: string;
  updated_at: string;
};

type WorkerRow = {
  id: string;
  name: string;
  departmentId: string | null;
  departmentCode: string | null;
  workingHoursPerDay: number | null;
};

type DepartmentRow = {
  id: string;
  shortName: string;
};

// The per-department split the response shape still declares. `parseDeptBreakdown`
// — which read `dept_breakdown` back out of the row — was DELETED with
// BUG-2026-08-13-103 rather than left unused: the only thing that column has
// ever held is one entry carrying the fabricated production minutes under an
// empty productCode, so a parser for it is a loaded gun. Restoring per-department
// minutes means a writer that measures them first.
type DeptBreakdownEntry = {
  deptCode: string;
  minutes: number;
  productCode: string;
};

function rowToAttendance(r: AttendanceRow) {
  // Runtime-added columns (geo + punch selfie) were created through the
  // d1-compat adapter, whose identifier rewrite only knows the STATIC rename
  // map — unknown camelCase identifiers pass through unquoted and Postgres
  // folds them to all-lowercase ("clockinlat"). Writes target the same folded
  // names (consistent), but a SELECT * returns the folded key, so reading
  // r.clockInLat alone is forever null. Read BOTH keys.
  const rr = r as unknown as Record<string, unknown>;
  const dual = <T>(camel: T | null | undefined, folded: string): T | null =>
    (camel ?? (rr[folded] as T | null | undefined) ?? null);
  return {
    id: r.id,
    employeeId: r.employeeId,
    employeeName: r.employeeName,
    departmentCode: r.departmentCode,
    departmentName: r.departmentName,
    date: r.date,
    clockIn: r.clockIn,
    clockOut: r.clockOut,
    // Soft-geofence punch coordinates (null when the phone gave no GPS). The
    // Attendance view flags out-of-fence punches from these.
    clockInLat: dual(r.clockInLat, "clockinlat"),
    clockInLng: dual(r.clockInLng, "clockinlng"),
    clockOutLat: dual(r.clockOutLat, "clockoutlat"),
    clockOutLng: dual(r.clockOutLng, "clockoutlng"),
    // Punch selfies: the list returns only a HAS-flag (the base64 image is heavy,
    // fetched on demand via GET /:id/photo when the operator clicks to view).
    //
    // THREE key spellings, in order (BUG-2026-08-13-113). The list query no
    // longer SELECTs the blob at all — it asks Postgres for
    // `(clockInPhoto IS NOT NULL) AS hasclockinphoto` — so the flag arrives
    // pre-computed under that alias. The two `dual()` reads behind it are what
    // the POST responses and the fallback `SELECT *` path still return, and
    // they must keep working: a `??` chain, not `||`, because `false` is a
    // legitimate answer from the aliased form and would be swallowed by `||`.
    hasClockInPhoto:
      (rr.hasclockinphoto as boolean | undefined) ??
      !!dual(r.clockInPhoto, "clockinphoto"),
    hasClockOutPhoto:
      (rr.hasclockoutphoto as boolean | undefined) ??
      !!dual(r.clockOutPhoto, "clockoutphoto"),
    status: r.status,
    workingMinutes: r.workingMinutes,
    // ── UNMEASURED — always null. See the file header (BUG-2026-08-13-103). ──
    // These are not read from the row on purpose. Every value the column has
    // ever held was `workingMinutes × 0.85` (a constant, not an observation),
    // so publishing the stored number would republish the fabrication for the
    // ~2,780 historic rows that still carry it. There is no measured value to
    // fall back to, so the honest answer is "unknown": null, rendered "—".
    //
    // Restoring a number here requires a WRITER that measures production time
    // (a scan-in/scan-out per department, or job-card actual durations keyed to
    // the day) — not a ratio of the clock time.
    productionTimeMinutes: null,
    efficiencyPct: null,
    // Same story: the split was one entry carrying that same fabricated number
    // under an EMPTY productCode. An empty array says "no per-department split
    // was recorded", which is true; the stored JSON says something false.
    deptBreakdown: [] as DeptBreakdownEntry[],
    overtimeMinutes: r.overtimeMinutes,
    notes: r.notes,
  };
}

function genId(): string {
  return `att-${crypto.randomUUID().slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// GET /api/attendance?date=YYYY-MM-DD            → single day
// GET /api/attendance?from=YYYY-MM-DD&to=YYYY-MM-DD → date range
// GET /api/attendance                            → all records
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  // Permission gate. getOrgId() below answers WHICH COMPANY, not whether
  // this person may see it — every logged-in account of every role could
  // read this until now. RBAC audit 2026-09-11.
  const denied = await requirePermission(c, "attendance", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const date = c.req.query("date");
  const from = c.req.query("from");
  const to = c.req.query("to");
  // Mobile employee-detail card (dc12) needs per-employee attendance for the
  // current month — without this filter the phone would pull every worker's
  // month, then drop 49/50ths client-side. Composes with date/from-to filters.
  const employeeId = c.req.query("employeeId");
  const clauses: string[] = ["orgId = ?"];
  const binds: (string | number)[] = [orgId];
  if (from && to) {
    clauses.push("date >= ?", "date <= ?");
    binds.push(from, to);
  } else if (date) {
    clauses.push("date = ?");
    binds.push(date);
  }
  if (employeeId) {
    clauses.push("employeeId = ?");
    binds.push(employeeId);
  }
  const orderBy = date && !employeeId ? "employeeId" : "date DESC, employeeId";
  // BUG-2026-08-13-113 — never `SELECT *` here: two selfies per worker-day, and
  // the Working Hours tab asks for a whole month (lib/attendance-read.ts).
  const where = `WHERE ${clauses.join(" AND ")} ORDER BY ${orderBy}`;
  const results = await attendanceRows<AttendanceRow>(c.var.DB, where, ...binds);
  const data = results.map(rowToAttendance);
  return c.json({ success: true, data, total: data.length });
});

// ---------------------------------------------------------------------------
// GET /api/attendance/scanned-without-punch?date=YYYY-MM-DD (default today in
// Malaysia) → who scanned job cards that day but did not clock in.
// ---------------------------------------------------------------------------
app.get("/scanned-without-punch", async (c) => {
  const denied = await requirePermission(c, "attendance", "read");
  if (denied) return denied;
  const date = c.req.query("date") || todayYmdMY();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
    return c.json({ success: false, error: "date must be YYYY-MM-DD." }, 400);
  }
  const data = await loadScannedWithoutPunch(c.var.DB, getOrgId(c), date);
  return c.json({ success: true, date, data, total: data.length });
});

// ---------------------------------------------------------------------------
// GET  /api/attendance/refused-clock-ins        → who pressed clock in / out while the
//      system was under maintenance. Not clock-ins: HR asks the person and keys the time.
// POST /api/attendance/refused-clock-ins/clear  → { ids } have been dealt with.
// ---------------------------------------------------------------------------
app.get("/refused-clock-ins", async (c) => {
  const denied = await requirePermission(c, "attendance", "read");
  if (denied) return denied;
  const code = upgradeCode(c.env, c.req.url);
  const lines = code ? await refusedClockIns(c.env, code) : [];
  if (lines.length === 0) return c.json({ success: true, data: [] });
  const tokens = [...new Set(lines.map((l) => l.who))].slice(0, 500);
  const found = await c.var.DB.prepare(
    `SELECT t.token, w.emp_no, w.name FROM worker_tokens t JOIN workers w ON w.id = t.worker_id
      WHERE w.org_id = ? AND t.token IN (${tokens.map(() => "?").join(",")})`,
  ).bind(getOrgId(c), ...tokens).all<Record<string, string | undefined>>();
  const people = new Map((found.results ?? []).map((r) => [r.token, { empNo: r.empNo ?? r.emp_no ?? "", name: r.name ?? "" }]));
  const data = lines.map((l) => ({ id: l.id, at: l.at, out: l.out, empNo: people.get(l.who)?.empNo ?? "", name: people.get(l.who)?.name ?? "" }));
  return c.json({ success: true, data });
});

app.post("/refused-clock-ins/clear", async (c) => {
  const denied = await requirePermission(c, "attendance", "update");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown } | null;
  const ids = Array.isArray(body?.ids) ? body.ids.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
  const code = upgradeCode(c.env, c.req.url);
  if (code) await clearRefusedClockIns(c.env, code, ids);
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// DELETE /api/attendance/:id — remove one attendance record (admin cleanup,
// e.g. test-account punches before go-live). Org-scoped; RBAC-gated.
// ---------------------------------------------------------------------------
/**
 * One transaction. An optional step may fail and is undone alone, as before; but when the
 * database did not answer a question, nothing is saved: "try again" (503).
 */
async function inOneTransaction<T>(db: D1Database, work: (tx: D1Database) => Promise<T>): Promise<T> {
  const before = refusedReads(db).length;
  const all = async (tx: D1Database): Promise<T> => {
    const out = await work(tx);
    stopIfRefused(db, before);
    return out;
  };
  const real = db as D1Database & Partial<Pick<SupabaseAdapter, "transaction">>;
  return real.transaction ? real.transaction((tx) => all(tx as unknown as D1Database)) : all(db);
}

/**
 * Write a day's punch times and recompute everything the punch fed (the record's minutes /
 * overtime, the "Auto from punch" working-hour rows, the automatic short-hour dock).
 * Shared by PUT /:id/times and POST /punch. The caller has validated the times and checked the
 * payroll lock.
 */
async function applyPunchTimes(
  c: Context<Env>,
  row: { id: string; employeeId: string; departmentCode: string | null; date: string; clockIn: string | null; clockOut: string | null },
  newIn: string,
  newOut: string | null,
) {
  const orgId = getOrgId(c);
  const id = row.id;
  const db = c.var.DB;
  const inMin = hhmmToMinutes(newIn);
  const outMin = newOut ? hhmmToMinutes(newOut) : null;
  // Tables and columns first: these must not run inside the transaction below.
  await ensureDeductionSourceColumn(db);
  await ensureDeptScanEvents(db);
  await ensurePayRuleVersions(db);
  const w = await db.prepare("SELECT workingHoursPerDay FROM workers WHERE id = ?").bind(row.employeeId).first<{ workingHoursPerDay: number | null }>();
  let workingMinutes = 0;
  let overtimeMinutes = 0;
  if (newOut && inMin != null && outMin != null) {
    const total = outMin - inMin;
    workingMinutes = Math.max(0, total);
    overtimeMinutes = otMinutesAtLeastMinimum(total - (w?.workingHoursPerDay ?? 9) * 60);
  }
  // Same rule as a punch-out: the measured columns are cleared, never computed.
  const clearMetrics = (await metricsNullable(c.var.DB)) ? "productionTimeMinutes = NULL, efficiencyPct = NULL," : "";
  // Everything is worked out again below, so what a punch from the phone has left
  // open on this day (lib/after-punch.ts) must not be worked out beside it.
  const nothingLeft = await ensureAttendanceGeo(db).then(() => "after_punch_open = NULL,", () => "");
  // The times, the hours and the dock are saved together or not at all: a database that stops
  // answering half way would leave the day without hours, an absence (BUG-2026-12-28-054844).
  const saved = await inOneTransaction(db, async (tx) => {
    await tx.prepare(
      `UPDATE attendance_records
         SET clockIn = ?, clockOut = ?, workingMinutes = ?, ${clearMetrics} ${nothingLeft}
             overtimeMinutes = ?, deptBreakdown = '[]',
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ? AND orgId = ?`,
    )
      .bind(newIn, newOut, workingMinutes, overtimeMinutes, id, orgId)
      .run();
    // A released day (clockOut null) has no punch-out any more: the old punch-out selfie and location go with it
    // (owner 2026-12-20: the Out photo was still showing), so the next real punch-out starts clean.
    if (!newOut) {
      try {
        // Built in a variable: these self-applied columns are not in column-rename-map.json.
        const cols = "clockOutLat = NULL, clockOutLng = NULL, clockOutPhoto = NULL";
        await tx.prepare(`UPDATE attendance_records SET ${cols}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ? AND orgId = ?`).bind(id, orgId).run();
      } catch {
        /* the punch-geo columns are self-applied by the phone punch; none yet = nothing to clear */
      }
    }
    // The "Auto from punch" rows came from the old times: drop them and let the same autofill a punch-out runs
    // write them again. Rows the office keyed or edited by hand (any other note) are left alone, and then
    // nothing is regenerated beside them.
    const entries = await tx.prepare("SELECT id, notes FROM working_hour_entries WHERE attendanceId = ?").bind(id).all<{ id: string; notes: string | null }>();
    const rows = entries.results ?? [];
    const auto = rows.filter((r) => String(r.notes ?? "").startsWith("Auto from punch"));
    const handKeyed = rows.length - auto.length;
    if (handKeyed === 0 && auto.length > 0) {
      await tx.prepare("DELETE FROM working_hour_entries WHERE attendanceId = ? AND notes LIKE 'Auto from punch%'").bind(id).run();
    }
    let hoursRefreshed = false;
    if (handKeyed === 0 && newOut) {
      try {
        const made = await autofillWorkingHoursFromPunch(tx, { attendanceId: id, workerId: row.employeeId, date: row.date, clockIn: newIn, clockOut: newOut, homeDeptCode: row.departmentCode });
        hoursRefreshed = made.created > 0;
      } catch (e) {
        if (isNoAnswer(e)) throw e; // cut off half way: undo the times too, a day without hours counts as absent
        /* best-effort, like the punch itself: the times are saved; the office can key the hours */
      }
    }
    // The automatic dock came from the old punch: clear it, then let the same rule decide again.
    await tx.prepare("DELETE FROM payroll_hour_deductions WHERE workerId = ? AND date = ? AND source = ?").bind(row.employeeId, row.date, AUTO_DOCK_SOURCE).run();
    if (newOut) {
      try {
        await maybeApplyAutoPunchDock(tx, { workerId: row.employeeId, date: row.date, clockIn: newIn, clockOut: newOut });
      } catch (e) {
        if (isNoAnswer(e)) throw e;
        /* "no dock" is the safe fallback */
      }
    }
    return { hoursRefreshed, handKeyed };
  });
  // The times, the hours and the dock above are what My Pay counts.
  await bumpWorkers(db, [row.employeeId]);
  await emitAudit(c, {
    resource: "attendance",
    resourceId: id,
    action: newOut ? "times-edit" : "reopen",
    before: { employeeId: row.employeeId, date: row.date, clockIn: row.clockIn, clockOut: row.clockOut },
    after: { employeeId: row.employeeId, date: row.date, clockIn: newIn, clockOut: newOut },
  });
  return c.json({ success: true, data: { id, employeeId: row.employeeId, date: row.date, clockIn: newIn, clockOut: newOut, changed: true, hoursRefreshed: saved.hoursRefreshed, handKeyedRows: saved.handKeyed } });
}

// ---------------------------------------------------------------------------
// POST /api/attendance/punch — the office keys a day's punch for a worker who has
// none (forgot to punch in, or the phone failed): { employeeId, date, clockIn,
// clockOut? }. A day that already has a clock-in is refused (use PUT /:id/times);
// a bare record the Working Hours grid created with no times is filled in.
// Recomputes exactly like PUT /:id/times. Refused once the month's payroll is approved.
// ---------------------------------------------------------------------------
app.post("/punch", async (c) => {
  const denied = await requirePermission(c, "attendance", "create");
  if (denied) return denied;
  const orgId = getOrgId(c);
  let body: { employeeId?: unknown; date?: unknown; clockIn?: unknown; clockOut?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
  const hhmm = (v: unknown): string | null => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? v.trim() : null);
  const employeeId = typeof body.employeeId === "string" ? body.employeeId.trim() : "";
  const date = typeof body.date === "string" ? body.date.trim() : "";
  const clockIn = hhmm(body.clockIn);
  const clockOut = body.clockOut === undefined || body.clockOut === null || body.clockOut === "" ? null : hhmm(body.clockOut);
  if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ success: false, error: "employeeId and date (YYYY-MM-DD) are required." }, 400);
  if (!clockIn) return c.json({ success: false, error: "clockIn must be HH:MM (24-hour)." }, 400);
  if (body.clockOut !== undefined && body.clockOut !== null && body.clockOut !== "" && !clockOut) {
    return c.json({ success: false, error: "clockOut must be HH:MM (24-hour)." }, 400);
  }
  const inMin = hhmmToMinutes(clockIn);
  const outMin = clockOut ? hhmmToMinutes(clockOut) : null;
  if (clockOut && (inMin == null || outMin == null || outMin <= inMin)) {
    return c.json({ success: false, error: "Clock-out must be later than clock-in." }, 400);
  }
  if (await isPayrollLocked(c.var.DB, date)) return c.json({ success: false, error: PAYROLL_LOCKED_ERROR }, 409);
  const worker = await c.var.DB.prepare(
    'SELECT w.id AS "id", w.name AS "name", w.departmentCode AS "departmentCode", d.shortName AS "deptShortName" FROM workers w LEFT JOIN departments d ON d.id = w.departmentId WHERE w.id = ?',
  )
    .bind(employeeId)
    .first<{ id: string; name: string; departmentCode: string | null; deptShortName: string | null }>();
  if (!worker) return c.json({ success: false, error: "Worker not found" }, 404);
  const existing = await c.var.DB.prepare(
    "SELECT id, employeeId, departmentCode, date, clockIn, clockOut FROM attendance_records WHERE employeeId = ? AND date = ? AND orgId = ?",
  )
    .bind(worker.id, date, orgId)
    .first<{ id: string; employeeId: string; departmentCode: string | null; date: string; clockIn: string | null; clockOut: string | null }>();
  if (existing?.clockIn) {
    return c.json({ success: false, error: `${worker.name} already has a punch on ${date} (clock-in ${existing.clockIn}). Use Edit times.` }, 409);
  }
  let row = existing;
  if (!row) {
    const id = genId();
    await c.var.DB.prepare(
      `INSERT INTO attendance_records (
         id, employeeId, employeeName, departmentCode, departmentName,
         date, clockIn, clockOut, status, workingMinutes,
         overtimeMinutes, deptBreakdown, notes
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'PRESENT', 0, 0, '[]', '')`,
    )
      .bind(id, worker.id, worker.name, worker.departmentCode ?? "", worker.deptShortName ?? "", date)
      .run();
    row = { id, employeeId: worker.id, departmentCode: worker.departmentCode, date, clockIn: null, clockOut: null };
  }
  return applyPunchTimes(c, row, clockIn, clockOut);
});

// ---------------------------------------------------------------------------
// PUT /api/attendance/:id/times — the office corrects a day's punch times
// (owner 2026-12-20): a phone that punched everyone at 12:00 is put back to
// 08:00 here, and a day punched out by mistake (a double tap) is reopened by
// sending clockOut: null, which keeps the clock-in so the worker can scan job
// cards again and punch out at the end of the day.
//   Body: { clockIn?: "HH:MM", clockOut?: "HH:MM" | null }   (a key left out is kept)
// Everything the punch fed is recomputed the way a punch-out does it: the
// record's minutes / overtime, the "Auto from punch" working-hour rows, and
// the automatic short-hour dock. Working-hour rows the office keyed by hand
// are never touched (the reply says how many). Refused once the month's
// payroll is approved. The record is never deleted.
// ---------------------------------------------------------------------------
app.put("/:id/times", async (c) => {
  const denied = await requirePermission(c, "attendance", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const id = c.req.param("id");
  let body: { clockIn?: unknown; clockOut?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
  if (body.clockIn === undefined && body.clockOut === undefined) {
    return c.json({ success: false, error: "Send clockIn and / or clockOut (HH:MM; clockOut null reopens the day)." }, 400);
  }
  const row = await c.var.DB.prepare(
    "SELECT id, employeeId, departmentCode, date, clockIn, clockOut FROM attendance_records WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<{ id: string; employeeId: string; departmentCode: string | null; date: string; clockIn: string | null; clockOut: string | null }>();
  if (!row) return c.json({ success: false, error: "Attendance record not found" }, 404);
  const hhmm = (v: unknown): string | null => (typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? v.trim() : null);
  if (body.clockIn !== undefined && !hhmm(body.clockIn)) return c.json({ success: false, error: "clockIn must be HH:MM (24-hour)." }, 400);
  if (body.clockOut !== undefined && body.clockOut !== null && body.clockOut !== "" && !hhmm(body.clockOut)) {
    return c.json({ success: false, error: "clockOut must be HH:MM (24-hour), or null to reopen the day." }, 400);
  }
  const newIn = body.clockIn !== undefined ? hhmm(body.clockIn) : row.clockIn;
  const newOut = body.clockOut === undefined ? row.clockOut : body.clockOut === null || body.clockOut === "" ? null : hhmm(body.clockOut);
  if (!newIn) return c.json({ success: false, error: "This record has no clock-in: send clockIn." }, 400);
  const inMin = hhmmToMinutes(newIn);
  const outMin = newOut ? hhmmToMinutes(newOut) : null;
  if (newOut && (inMin == null || outMin == null || outMin <= inMin)) {
    return c.json({ success: false, error: "Clock-out must be later than clock-in." }, 400);
  }
  if (await isPayrollLocked(c.var.DB, row.date)) {
    return c.json({ success: false, error: PAYROLL_LOCKED_ERROR }, 409);
  }
  if (newIn === row.clockIn && newOut === row.clockOut) {
    return c.json({ success: true, data: { id, clockIn: newIn, clockOut: newOut, changed: false } });
  }
  return applyPunchTimes(c, row, newIn, newOut);
});

app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "attendance", "delete");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const id = c.req.param("id");
  const gone = await c.var.DB.prepare("SELECT employeeId FROM attendance_records WHERE id = ? AND orgId = ?")
    .bind(id, orgId)
    .first<{ employeeId: string }>();
  const res = await c.var.DB.prepare(
    "DELETE FROM attendance_records WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .run();
  await bumpWorkers(c.var.DB, [gone?.employeeId]);
  if ((res.meta?.changes ?? 0) === 0) {
    return c.json({ success: false, error: "Attendance record not found" }, 404);
  }
  return c.json({ success: true });
});

// ---------------------------------------------------------------------------
// GET /api/attendance/:id/photo?which=in|out → the punch selfie as a real JPEG
// response (Content-Type image/jpeg), so the Attendance view can render it with
// a plain <img src> (browser lazy-loads + caches; the list itself stays lean).
// Fetched on demand. Scoped by org — no cross-tenant read.
// ---------------------------------------------------------------------------
app.get("/:id/photo", async (c) => {
  // Permission gate. getOrgId() below answers WHICH COMPANY, not whether
  // this person may see it — every logged-in account of every role could
  // read this until now. RBAC audit 2026-09-11.
  const denied = await requirePermission(c, "attendance", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const id = c.req.param("id");
  const which = c.req.query("which") === "out" ? "out" : "in";
  // SELECT * (not an explicit camelCase projection): the d1-compat adapter
  // translates snake_case columns back to camelCase on a `SELECT *` row (same
  // path the geo columns use), and a row missing the column simply yields
  // undefined instead of a 500 — so this also survives before the first punch
  // has self-applied the photo columns.
  const row = await c.var.DB.prepare(
    "SELECT * FROM attendance_records WHERE id = ? AND orgId = ?",
  )
    .bind(id, orgId)
    .first<{ clockInPhoto?: string | null; clockOutPhoto?: string | null }>();
  // Dual-key read — the runtime-added photo columns are folded-lowercase on
  // prod (see rowToAttendance), so check both key spellings.
  const rowAny = (row ?? {}) as Record<string, unknown>;
  const dataUrl =
    which === "out"
      ? ((row?.clockOutPhoto ?? rowAny.clockoutphoto) as string | null | undefined)
      : ((row?.clockInPhoto ?? rowAny.clockinphoto) as string | null | undefined);
  if (!dataUrl) return c.json({ success: false, error: "No photo" }, 404);
  // Stored as a data URL (data:image/jpeg;base64,...). Decode to raw bytes so an
  // <img> can render it directly and the browser can cache it.
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  let buf: ArrayBuffer;
  try {
    const bin = atob(b64);
    buf = new ArrayBuffer(bin.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch {
    return c.json({ success: false, error: "Bad photo data" }, 500);
  }
  return new Response(buf, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "private, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

// ---------------------------------------------------------------------------
// POST /api/attendance — CLOCK_IN | CLOCK_OUT
// ---------------------------------------------------------------------------
app.post("/", async (c) => {
  const denied = await requirePermission(c, "attendance", "create");
  if (denied) return denied;
  try {
    const body = await c.req.json();

    const worker = await c.var.DB.prepare(
      "SELECT id, name, departmentId, departmentCode, workingHoursPerDay FROM workers WHERE id = ?",
    )
      .bind(body.employeeId ?? null)
      .first<WorkerRow>();
    if (!worker) {
      return c.json({ success: false, error: "Worker not found" }, 400);
    }

    // Defaults on the Malaysia clock (UTC+8), not the UTC Workers runtime;
    // same shift as worker.ts malaysiaNow() (BUG-2026-10-01-243).
    const my = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
    const date = body.date || my.slice(0, 10);
    const time = body.time || my.slice(11, 16);

    const existing = await attendanceRow<AttendanceRow>(
      c.var.DB,
      "WHERE employeeId = ? AND date = ?",
      worker.id,
      date,
    );

    if (body.action === "CLOCK_IN") {
      if (existing) {
        // Update the clock-in time on an existing row.
        await c.var.DB.prepare(
          `UPDATE attendance_records
             SET clockIn = ?, status = 'PRESENT',
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id = ?`,
        )
          .bind(time, existing.id)
          .run();
        await bumpWorkers(c.var.DB, [worker.id]);
        const row = await attendanceRow<AttendanceRow>(c.var.DB, "WHERE id = ?", existing.id);
        return c.json({ success: true, data: rowToAttendance(row!) });
      }

      const dept = worker.departmentId
        ? await c.var.DB.prepare(
            "SELECT id, shortName FROM departments WHERE id = ?",
          )
            .bind(worker.departmentId)
            .first<DepartmentRow>()
        : null;

      const id = genId();
      // productionTimeMinutes / efficiencyPct are OMITTED from the column list:
      // at clock-in nothing about production has been observed yet, and an
      // explicit 0 would claim "no production time" (C15's first corollary).
      // With the self-apply above they land NULL; without it they land on the
      // legacy DEFAULT 0 — either way this route never publishes them.
      // deptBreakdown starts as an empty array rather than one zero-minute
      // entry for the worker's home department, for the same reason.
      await c.var.DB.prepare(
        `INSERT INTO attendance_records (
           id, employeeId, employeeName, departmentCode, departmentName,
           date, clockIn, clockOut, status, workingMinutes,
           overtimeMinutes, deptBreakdown, notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'PRESENT', 0, 0, '[]', '')`,
      )
        .bind(
          id,
          worker.id,
          worker.name,
          worker.departmentCode ?? "",
          dept?.shortName ?? "",
          date,
          time,
        )
        .run();
      await bumpWorkers(c.var.DB, [worker.id]);

      const row = await attendanceRow<AttendanceRow>(c.var.DB, "WHERE id = ?", id);
      return c.json({ success: true, data: rowToAttendance(row!) }, 201);
    }

    if (body.action === "CLOCK_OUT") {
      if (!existing) {
        return c.json(
          { success: false, error: "No clock-in record found for this date" },
          400,
        );
      }

      const clockIn = existing.clockIn;
      let workingMinutes = 0;
      let overtimeMinutes = 0;

      if (clockIn) {
        const [inH, inM] = clockIn.split(":").map(Number);
        const [outH, outM] = time.split(":").map(Number);
        const total = outH * 60 + outM - (inH * 60 + inM);
        // The two things a punch actually measures: how long the worker was on
        // the clock, and how much of that is overtime under the shift rules.
        workingMinutes = Math.max(0, total);
        const standardMinutes = (worker.workingHoursPerDay ?? 9) * 60;
        // Same 30-minute OT minimum the payroll engine and the punch use.
        overtimeMinutes = otMinutesAtLeastMinimum(total - standardMinutes);
      }

      // productionTimeMinutes / efficiencyPct / deptBreakdown are CLEARED, not
      // computed (BUG-2026-08-13-103). Clearing rather than leaving them lets a
      // re-punch scrub the fabricated value a pre-fix clock-out already wrote.
      // If the columns are still NOT NULL (self-apply could not run) they are
      // dropped from the SET list entirely — the fallback is silence, never a
      // number. `metricsNullable` is a fixed internal literal, not user input.
      const canNull = await metricsNullable(c.var.DB);
      const clearMetrics = canNull
        ? "productionTimeMinutes = NULL, efficiencyPct = NULL, deptBreakdown = '[]',"
        : "deptBreakdown = '[]',";

      await c.var.DB.prepare(
        `UPDATE attendance_records
           SET clockOut = ?, workingMinutes = ?, ${clearMetrics}
               overtimeMinutes = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`,
      )
        .bind(
          time,
          workingMinutes,
          overtimeMinutes,
          existing.id,
        )
        .run();
      await bumpWorkers(c.var.DB, [worker.id]);

      const row = await attendanceRow<AttendanceRow>(c.var.DB, "WHERE id = ?", existing.id);
      return c.json({ success: true, data: rowToAttendance(row!) });
    }

    return c.json(
      { success: false, error: "Invalid action. Use CLOCK_IN or CLOCK_OUT" },
      400,
    );
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// GET /:id — one record as it is stored now: the AI connector shows it as "before" and checks it again
// just before the change runs (owner 2026-12-22: every change shows its before value).
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "attendance", "read");
  if (denied) return denied;
  // Never the punch selfies (see GET /): only the fields an edit can change, and what names the record.
  const row = await c.var.DB.prepare(
    "SELECT id, employeeId, employeeName, departmentCode, date, clockIn, clockOut, status, notes FROM attendance_records WHERE id = ? AND orgId = ?",
  )
    .bind(c.req.param("id"), getOrgId(c))
    .first<Record<string, unknown>>();
  if (!row) return c.json({ success: false, error: "Attendance record not found" }, 404);
  return c.json({ success: true, data: row });
});

export default app;
