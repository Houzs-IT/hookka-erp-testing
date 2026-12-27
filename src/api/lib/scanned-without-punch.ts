// ---------------------------------------------------------------------------
// scanned-without-punch.ts — who scanned a job card on a day but never clocked
// in (owner 2026-12-27). A card can be scanned without a punch (scan-gate.ts),
// so a forgotten punch no longer stops anybody; the Attendance page says it.
//
// A person counts when a piece carries THEIR OWN scan of that Malaysia day:
// a moment (not the bare date the office completions write) in completed_at for
// the first person of a piece, in last_scan_at for the second. A name the office
// put on a card (office scanner, edit of the sheet) is in job_card_events with
// the office user on it, and does not count.
//
// Left out: outsource workers, test accounts, people no longer active, Sundays,
// public holidays and approved leave (people are encouraged to scan from home on
// free days). Worked out fresh each time, so a late punch removes the person.
// ---------------------------------------------------------------------------
import { isTestWorker } from "../../lib/employment";
import { isOutsourceWorker } from "../../lib/labour-to-date";
import { parsePublicHolidays } from "../../lib/leave-entitlement";
import type { ScannedNoPunch } from "../../lib/scanned-without-punch";
import { deptLabel } from "../../lib/status-labels";

const DAY_MS = 86_400_000;
const MY_OFFSET_MS = 8 * 3_600_000;

/** The Malaysia day `date` as UTC instants, [from, to), in the text the scans are stored in. */
export function malaysiaDayBounds(date: string): [string, string] {
  const from = Date.parse(`${date}T00:00:00Z`) - MY_OFFSET_MS;
  return [new Date(from).toISOString(), new Date(from + DAY_MS).toISOString()];
}

const myTime = (iso: string): string => new Date(Date.parse(iso) + MY_OFFSET_MS).toISOString().slice(11, 16);

type Row = Record<string, unknown>;

export async function loadScannedWithoutPunch(db: D1Database, orgId: string, date: string): Promise<ScannedNoPunch[]> {
  if (new Date(`${date}T00:00:00Z`).getUTCDay() === 0) return [];
  const holidays = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind("public_holidays").first<{ value: string | null }>();
  if (parsePublicHolidays(holidays?.value ?? null).has(date)) return [];

  const [from, to] = malaysiaDayBounds(date);
  // One pass over piece_pics (no index on the scan times); everything else is
  // looked up only for the few pieces of the day.
  const res = await db
    .prepare(
      `WITH day AS (
         SELECT job_card_id, pic1_id, pic2_id, completed_at, last_scan_at FROM piece_pics
          WHERE org_id = ? AND ((completed_at >= ? AND completed_at < ?) OR (last_scan_at >= ? AND last_scan_at < ?))
       ), scans AS (
         SELECT pic1_id AS worker_id, job_card_id, completed_at AS at FROM day
          WHERE completed_at >= ? AND completed_at < ? AND completed_at LIKE '%T%'
         UNION ALL
         SELECT pic2_id AS worker_id, job_card_id, last_scan_at AS at FROM day
          WHERE last_scan_at >= ? AND last_scan_at < ? AND last_scan_at LIKE '%T%'
       )
       SELECT s.worker_id, s.job_card_id, s.at, w.emp_no, w.name, w.department_code, w.is_outsource
         FROM scans s JOIN workers w ON w.id = s.worker_id
        WHERE w.status = 'ACTIVE'
          AND NOT EXISTS (SELECT 1 FROM attendance_records a
                           WHERE a.employee_id = s.worker_id AND a.date = ? AND COALESCE(a.clock_in, '') <> '')
          AND NOT EXISTS (SELECT 1 FROM leaves l
                           WHERE l.worker_id = s.worker_id AND l.status = 'APPROVED' AND l.start_date <= ? AND l.end_date >= ?)
          AND NOT EXISTS (SELECT 1 FROM job_card_events e
                           WHERE e.job_card_id = s.job_card_id AND e.event_type = 'PIC_ASSIGNED' AND e.actor_user_id IS NOT NULL
                             AND e.payload LIKE '%"to":"' || s.worker_id || '"%')`,
    )
    .bind(orgId, from, to, from, to, from, to, from, to, date, date, date)
    .all<Row>();

  const people = new Map<string, { row: Row; cards: Set<string>; first: string; last: string }>();
  for (const r of res.results ?? []) {
    const id = String(r.workerId ?? r.worker_id);
    const at = String(r.at);
    const card = String(r.jobCardId ?? r.job_card_id);
    const p = people.get(id);
    if (!p) people.set(id, { row: r, cards: new Set([card]), first: at, last: at });
    else {
      p.cards.add(card);
      if (at < p.first) p.first = at;
      if (at > p.last) p.last = at;
    }
  }

  return [...people]
    .flatMap(([employeeId, p]) => {
      const empNo = String(p.row.empNo ?? p.row.emp_no ?? "");
      const name = String(p.row.name ?? "");
      const flag = p.row.isOutsource ?? p.row.is_outsource;
      const outsource = flag === true || flag === 1 || flag === "1" || isOutsourceWorker({ empNo, name });
      if (outsource || isTestWorker({ empNo })) return [];
      const dept = (p.row.departmentCode ?? p.row.department_code) as string | null;
      return [{ employeeId, empNo, name, department: dept ? deptLabel(dept) : "", cards: p.cards.size, firstScan: myTime(p.first), lastScan: myTime(p.last) }];
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId));
}
