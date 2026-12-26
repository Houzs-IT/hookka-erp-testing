// ---------------------------------------------------------------------------
// scan-gate.ts — who may complete a job card by scanning it on the worker
// phone (owner 2026-11-17): "they need to scan department and punch card only
// able to scan my jobcard to mark as complete; for outsource dont need".
//
// A worker (x-worker-token caller) must, TODAY (Malaysia day):
//   1. have punched in                                 → else PUNCH_IN_FIRST
//   2. have scanned a department QR                    → else DEPT_SCAN_FIRST
//   3. be completing a card of the department they last scanned
//                                                      → else WRONG_DEPT
// Outsource workers (worker flag, OSC… employee number, OUTSOURCE… name — the
// payroll rule) skip all three. The office scanner (a signed-in dashboard
// user) is not gated here.
//
// After punch-out a worker may still complete cards of the departments they
// scanned that day (owner 2026-12-26 「放工后scan 不可以？」). The work was done
// before they left; what comes late is the scan, because a step before theirs
// was still open. They cannot scan a department any more (that would open new
// hours), so every department of the day counts, not only the last one. Hours,
// overtime and the split of the day are not touched by a scan.
//
// Before this the server checked none of it; the phone checked only the
// department, fell back to the punch / home department when no QR was
// scanned, and let the scan through when its check failed.
// ---------------------------------------------------------------------------
import { isOutsourceWorker } from "../../lib/labour-to-date";
import { deptLabel } from "../../lib/status-labels";
import { todayYmdMalaysia } from "./worker-penalties";

type Db = {
  prepare: (sql: string) => {
    bind: (...v: unknown[]) => {
      first: <T>() => Promise<T | null>;
      all: <T>() => Promise<{ results?: T[] }>;
    };
  };
};

export type ScanGateCode = "PUNCH_IN_FIRST" | "DEPT_SCAN_FIRST" | "WRONG_DEPT" | "PUNCHED_OUT";
export type ScanGateFail = {
  code: ScanGateCode;
  error: string;
  /** WRONG_DEPT only: where the person is. */
  currentDept?: string;
  /** WRONG_DEPT and PUNCHED_OUT: the department of the card, when it is known. */
  cardDept?: string;
  /** PUNCHED_OUT only: the departments whose cards this person may still complete today. */
  okDepts?: string[];
};

/** What is known about one person's day. */
export interface ScanDay {
  isOutsource: boolean;
  clockIn: string | null | undefined;
  clockOut: string | null | undefined;
  /** Every department QR scanned today, oldest first; the last one is where they are. */
  deptScans: readonly (string | null | undefined)[];
}
export interface ScanGateFacts extends ScanDay {
  /** The department of the card being completed; null = the shared Sew /
   *  Upholstery sticker, whose department follows the person who scans it. */
  cardDept: string | null | undefined;
  /** The department such a shared sticker would complete for this person. While
   *  they are punched in any department scan will do; after punch-out it must be
   *  one of the day, like every other card. */
  sharedDept?: string | null;
}

const norm = (s: string | null | undefined) => String(s ?? "").trim().toUpperCase();
const filled = (s: string | null | undefined) => String(s ?? "").trim() !== "";

/** The departments scanned that day, each once, in the order of the day. */
const scannedDepts = (day: ScanDay): string[] => [...new Set(day.deptScans.map(norm).filter(Boolean))];

/** Went home: a day that was opened and closed again. Outsource workers do not punch. */
const punchedOut = (day: ScanDay): boolean => !day.isOutsource && filled(day.clockIn) && filled(day.clockOut);

/** The rule, on plain facts (tested on its own). */
export function decideScanGate(f: ScanGateFacts): ScanGateFail | null {
  if (f.isOutsource) return null;
  if (!filled(f.clockIn)) {
    return { code: "PUNCH_IN_FIRST", error: "Punch in first, then scan your department QR before completing a card." };
  }
  if (punchedOut(f)) {
    const card = norm(f.cardDept) || norm(f.sharedDept);
    const okDepts = scannedDepts(f);
    if (okDepts.length > 0 && (!card || okDepts.includes(card))) return null;
    return { code: "PUNCHED_OUT", error: punchedOutSentence(okDepts), okDepts, ...(card ? { cardDept: card } : {}) };
  }
  const card = norm(f.cardDept);
  const last = f.deptScans.map(norm).filter(Boolean).at(-1);
  if (!last) {
    return { code: "DEPT_SCAN_FIRST", error: "Scan your department QR first, then scan the card." };
  }
  if (card && card !== last) {
    const [mine, here] = [deptLabel(card), deptLabel(last)];
    return {
      code: "WRONG_DEPT",
      error: `This card belongs to ${mine}, but your last department scan is ${here}. Scan the ${mine} QR first.`,
      currentDept: last,
      cardDept: card,
    };
  }
  return null;
}

const punchedOutSentence = (okDepts: string[]): string =>
  okDepts.length > 0
    ? `You have punched out. You can still complete cards of ${okDepts.map(deptLabel).join(", ")}, scanned today. For another department, ask the office.`
    : "You have punched out, and no department was scanned today. Ask the office to complete this card.";

const truthy = (v: unknown) => v === true || v === 1 || v === "1" || v === "t" || v === "true";

/** Today's facts for one worker, read together. */
export async function loadScanDay(db: Db, workerId: string, now: Date = new Date()): Promise<ScanDay> {
  const date = todayYmdMalaysia(now);
  const [w, att, scans] = await Promise.all([
    db.prepare("SELECT empNo, name, isOutsource FROM workers WHERE id = ?").bind(workerId).first<Record<string, unknown>>(),
    db
      .prepare("SELECT clockIn, clockOut FROM attendance_records WHERE employeeId = ? AND date = ? ORDER BY clockIn DESC LIMIT 1")
      .bind(workerId, date)
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT departmentcode FROM dept_scan_events WHERE workerid = ? AND date = ? ORDER BY atmin, createdat")
      .bind(workerId, date)
      .all<Record<string, unknown>>()
      .catch(() => ({ results: [] as Record<string, unknown>[] })), // no table yet = no scan
  ]);
  return {
    isOutsource:
      truthy(w?.isOutsource ?? w?.is_outsource) ||
      isOutsourceWorker({ empNo: (w?.empNo ?? w?.emp_no) as string | null, name: w?.name as string | null }),
    clockIn: (att?.clockIn ?? att?.clock_in) as string | null,
    clockOut: (att?.clockOut ?? att?.clock_out) as string | null,
    deptScans: (scans.results ?? []).map((r) => (r.departmentcode ?? r.departmentCode ?? null) as string | null),
  };
}

/** Load today's facts for a worker and apply the rule. */
export async function checkWorkerScanGate(
  db: Db,
  workerId: string,
  cardDept: string | null | undefined,
  o: { sharedDept?: string; now?: Date } = {},
): Promise<ScanGateFail | null> {
  return decideScanGate({ ...(await loadScanDay(db, workerId, o.now)), cardDept, sharedDept: o.sharedDept });
}

/** What the phone needs to know before it sends a Complete. */
export type PhoneScanDay = {
  /** Set only after punch-out: the departments whose cards may still be completed. */
  okDepts?: string[];
  /** An outsource worker returns every sticker they were given, piece by piece. */
  outsource?: true;
  /** What has to happen before any card counts, so the phone says it at once. */
  first?: "PUNCH_IN_FIRST" | "DEPT_SCAN_FIRST";
};

/** Best effort: the phone's own check is a courtesy, the server decides again on Complete. */
export async function phoneScanDay(db: Db, workerId: string, now: Date = new Date()): Promise<PhoneScanDay> {
  try {
    const day = await loadScanDay(db, workerId, now);
    const stop = decideScanGate({ ...day, cardDept: null })?.code;
    return {
      ...(punchedOut(day) ? { okDepts: scannedDepts(day) } : {}),
      ...(day.isOutsource ? { outsource: true as const } : {}),
      ...(stop === "PUNCH_IN_FIRST" || stop === "DEPT_SCAN_FIRST" ? { first: stop } : {}),
    };
  } catch (e) {
    console.warn("[scan-gate] could not read the worker's day for the phone:", e);
    return {};
  }
}

/**
 * Who could complete a card of this department right now, by the rule above:
 * punched in with the last department scan here, or punched out after working
 * here today. Used for the second person of a phone report. Active staff only,
 * no outsource workers: their work is counted through their own scan.
 */
export async function loadWorkersAtDept(db: D1Database, dept: string, now: Date = new Date()): Promise<{ id: string; name: string }[]> {
  const date = todayYmdMalaysia(now);
  const scans = db
    .prepare("SELECT workerid, departmentcode FROM dept_scan_events WHERE date = ? ORDER BY atmin, createdat")
    .bind(date)
    .all<Record<string, unknown>>()
    .catch(() => ({ results: [] as Record<string, unknown>[] })); // no table yet = no scan
  const [people, punches, deptScans] = await Promise.all([
    db
      .prepare(
        `SELECT id, empNo, name, isOutsource FROM workers
          WHERE status = 'ACTIVE' AND id IN (SELECT a.employeeId FROM attendance_records a WHERE a.date = ?) ORDER BY name, id`,
      )
      .bind(date)
      .all<Record<string, unknown>>(),
    db.prepare("SELECT employeeId, clockIn, clockOut FROM attendance_records WHERE date = ? ORDER BY clockIn").bind(date).all<Record<string, unknown>>(),
    scans,
  ]);
  // Later rows win: the latest punch, as in the check above.
  const punchOf = new Map((punches.results ?? []).map((r) => [String(r.employeeId ?? r.employee_id), r]));
  const scansOf = new Map<string, string[]>();
  for (const r of deptScans.results ?? []) {
    const id = String(r.workerid);
    scansOf.set(id, [...(scansOf.get(id) ?? []), String(r.departmentcode ?? "")]);
  }
  return (people.results ?? []).flatMap((w) => {
    const id = String(w.id);
    const name = String(w.name ?? "");
    const outsource = truthy(w.isOutsource ?? w.is_outsource) || isOutsourceWorker({ empNo: (w.empNo ?? w.emp_no) as string | null, name });
    const p = punchOf.get(id);
    const no = outsource || decideScanGate({
      isOutsource: false, clockIn: (p?.clockIn ?? p?.clock_in) as string | null, clockOut: (p?.clockOut ?? p?.clock_out) as string | null,
      deptScans: scansOf.get(id) ?? [], cardDept: dept,
    });
    return no ? [] : [{ id, name }];
  });
}

export const PIC2_NOT_READY = {
  code: "PIC2_NOT_READY",
  error: "The second person must have punched in and scanned this department's QR today.",
} as const;
