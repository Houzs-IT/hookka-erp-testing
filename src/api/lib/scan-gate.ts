// ---------------------------------------------------------------------------
// scan-gate.ts — who may complete a job card by scanning it on the worker
// phone.
//
// A job card can be scanned at any time, also by somebody who has not punched
// in today or has already punched out (owner 2026-12-27: 「我要就算没有打卡也是
// 可以 scan 这个 job card」; after work already since 2026-12-26). The scan says
// that the piece is done. It opens no hours and changes none.
//
// Only while a worker is ON SHIFT (punched in, not yet out) does a scan also
// say where the hours of the day go, so there the card has to be of the
// department they are in → else WRONG_DEPT (rule of 2026-11-17). A punch puts
// them in their OWN department, no QR needed (owner 2026-12-27: 「每一次他们一
// 打卡，他们就有进他们自己部门的」), exactly as the hours of the day are split;
// a department QR moves them to another one. Only somebody without a department
// on their record still has to scan one first → DEPT_SCAN_FIRST.
//
// The shared Sew / Upholstery sticker is held to the same rule (owner
// 2026-12-27: nobody whose hours go to Warehouse finishes production WIP there):
// `sharedScanGate` below says which half it is, and whether they are in it.
//
// Outsource workers (worker flag, OSC… employee number, OUTSOURCE… name — the
// payroll rule) skip both. The office scanner (a signed-in dashboard user) is
// not gated here.
// ---------------------------------------------------------------------------
import { isOutsourceWorker } from "../../lib/labour-to-date";
import { deptLabel } from "../../lib/status-labels";
import { isNoAnswer } from "./supabase-compat";
import { todayYmdMalaysia } from "./worker-penalties";

type Db = {
  prepare: (sql: string) => {
    bind: (...v: unknown[]) => {
      first: <T>() => Promise<T | null>;
      all: <T>() => Promise<{ results?: T[] }>;
    };
  };
};

export type ScanGateFail = {
  code: "DEPT_SCAN_FIRST" | "WRONG_DEPT";
  error: string;
  /** WRONG_DEPT only: where the person is, and the department of the card. */
  currentDept?: string;
  cardDept?: string;
};

/** What is known about one person's day. */
export interface ScanDay {
  isOutsource: boolean;
  clockIn: string | null | undefined;
  clockOut: string | null | undefined;
  /** Their own department: where a punch puts them until they scan another one. */
  homeDept?: string | null;
  /** Every department QR scanned today, oldest first; the last one is where they are. */
  deptScans: readonly (string | null | undefined)[];
}
export interface ScanGateFacts extends ScanDay {
  /** The department of the card being completed ("" = the card has none on
   *  record, which holds nobody back). A shared sticker has `decideSharedScan`. */
  cardDept: string;
}

const norm = (s: string | null | undefined) => String(s ?? "").trim().toUpperCase();
const filled = (s: string | null | undefined) => String(s ?? "").trim() !== "";

/** Where they worked that day, in order: the departments they scanned, or their
 *  own as long as they scanned none. */
const workedDepts = (day: ScanDay): string[] => {
  const scanned = day.deptScans.map(norm).filter(Boolean);
  const home = norm(day.homeDept);
  return scanned.length > 0 || !home ? scanned : [home];
};

/** At work: punched in and not yet out. Outsource workers do not punch. */
const onShift = (day: ScanDay): boolean => !day.isOutsource && filled(day.clockIn) && !filled(day.clockOut);

/** The rule, on plain facts (tested on its own). */
export function decideScanGate(f: ScanGateFacts): ScanGateFail | null {
  if (!onShift(f)) return null;
  const card = norm(f.cardDept);
  const here = workedDepts(f).at(-1);
  if (!here) {
    return { code: "DEPT_SCAN_FIRST", error: "Scan your department QR first, then scan the card." };
  }
  if (card && card !== here) {
    const theirs = deptLabel(card);
    return {
      code: "WRONG_DEPT",
      error: `This card belongs to ${theirs}, but you are working in ${deptLabel(here)} now. Scan the ${theirs} QR first.`,
      currentDept: here,
      cardDept: card,
    };
  }
  return null;
}

/** Worked in this department today: they are there now, or were before they went home. */
export function workedAtDept(day: ScanDay, dept: string): boolean {
  if (day.isOutsource || !filled(day.clockIn)) return false;
  const depts = workedDepts(day);
  return onShift(day) ? depts.at(-1) === norm(dept) : depts.includes(norm(dept));
}

const truthy = (v: unknown) => v === true || v === 1 || v === "1" || v === "t" || v === "true";

type Row = Record<string, unknown>;
/** The department on today's punch, else the one on the worker's record. */
const homeDeptOf = (punch: Row | null | undefined, worker: Row | null | undefined): string | null => {
  const of = (r: Row | null | undefined) => norm((r?.departmentCode ?? r?.department_code) as string | null);
  return of(punch) || of(worker) || null;
};

/** No table yet = no scan. A busy database is not "no scan": the worker would
 *  be told to scan a department QR that they already scanned. */
const noScans = (e: unknown): { results: Row[] } => {
  if (isNoAnswer(e)) throw e;
  return { results: [] };
};

/** Today's facts for one worker, read together. */
export async function loadScanDay(db: Db, workerId: string, now: Date = new Date()): Promise<ScanDay> {
  const date = todayYmdMalaysia(now);
  const [w, att, scans] = await Promise.all([
    db.prepare("SELECT empNo, name, isOutsource, departmentCode FROM workers WHERE id = ?").bind(workerId).first<Record<string, unknown>>(),
    db
      .prepare("SELECT clockIn, clockOut, departmentCode FROM attendance_records WHERE employeeId = ? AND date = ? ORDER BY clockIn DESC LIMIT 1")
      .bind(workerId, date)
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT departmentcode FROM dept_scan_events WHERE workerid = ? AND date = ? ORDER BY atmin, createdat")
      .bind(workerId, date)
      .all<Record<string, unknown>>()
      .catch(noScans),
  ]);
  return {
    isOutsource:
      truthy(w?.isOutsource ?? w?.is_outsource) ||
      isOutsourceWorker({ empNo: (w?.empNo ?? w?.emp_no) as string | null, name: w?.name as string | null }),
    clockIn: (att?.clockIn ?? att?.clock_in) as string | null,
    clockOut: (att?.clockOut ?? att?.clock_out) as string | null,
    homeDept: homeDeptOf(att, w),
    deptScans: (scans.results ?? []).map((r) => (r.departmentcode ?? r.departmentCode ?? null) as string | null),
  };
}

/** Load today's facts for a worker and apply the rule. */
export async function checkWorkerScanGate(db: Db, workerId: string, cardDept: string): Promise<ScanGateFail | null> {
  return decideScanGate({ ...(await loadScanDay(db, workerId)), cardDept });
}

/** The two halves of a shared sticker. */
export type SharedHalf = "FAB_SEW" | "UPHOLSTERY";

/**
 * Which half of a shared Sew / Upholstery sticker this person finishes now, and
 * the refusal when they are at work somewhere else. `own` = the half of their own
 * section (sewing-scope.ts `sharedScanDept`; owner 2026-06-15: it never moves on
 * to the other half because the first one is done).
 *
 * On shift it is the half they are in: in Fabric Cutting or Fabric Sewing the
 * sewing (cut and sew work as one section), in Upholstery the upholstery. In any
 * other department neither: they first scan the QR of the half they work on.
 * Off shift, and for outsource workers, it is their own half and nothing is asked.
 */
export function decideSharedScan(day: ScanDay, own: SharedHalf): { dept: SharedHalf; refused: ScanGateFail | null } {
  const here = onShift(day) ? workedDepts(day).at(-1) : undefined;
  if (here === "FAB_SEW" || here === "FAB_CUT") return { dept: "FAB_SEW", refused: null };
  if (here === "UPHOLSTERY") return { dept: "UPHOLSTERY", refused: null };
  return { dept: own, refused: decideScanGate({ ...day, cardDept: own }) };
}

/** Load today's facts and say it for one worker. */
export async function sharedScanGate(db: Db, workerId: string, own: SharedHalf) {
  return decideSharedScan(await loadScanDay(db, workerId), own);
}

/** What the phone needs to know before it sends a Complete. */
export type PhoneScanDay = {
  /** Which half of a shared Sew / Upholstery sticker is theirs now. */
  sharedDept: SharedHalf;
  /** An outsource worker returns every sticker they were given, piece by piece. */
  outsource?: true;
  /** Not on shift: any card may be completed. `notIn` = no punch today, which the phone mentions. */
  offShift?: "notIn" | "out";
  /** Where they worked today: the cards of these departments come first when a number has several. */
  depts?: string[];
  /** On shift, without a department of their own and no QR scanned yet: the phone says so at once. */
  first?: "DEPT_SCAN_FIRST";
  /** The day could not be read. The phone then holds nothing back, so it gets no department either. */
  unknown?: true;
};

/** Best effort: the phone's own check is a courtesy, the server decides again on Complete. */
export async function phoneScanDay(db: Db, workerId: string, own: SharedHalf, now: Date = new Date()): Promise<PhoneScanDay> {
  try {
    const day = await loadScanDay(db, workerId, now);
    const sharedDept = decideSharedScan(day, own).dept;
    if (day.isOutsource) return { sharedDept, outsource: true };
    const depts = [...new Set(workedDepts(day))];
    if (!onShift(day)) return { sharedDept, offShift: filled(day.clockIn) ? "out" : "notIn", ...(depts.length > 0 ? { depts } : {}) };
    return depts.length > 0 ? { sharedDept } : { sharedDept, first: "DEPT_SCAN_FIRST" };
  } catch (e) {
    console.warn("[scan-gate] could not read the worker's day for the phone:", e);
    return { sharedDept: own, unknown: true };
  }
}

/**
 * Who worked in this department today: punched in and here now (their own
 * department, or the last one they scanned), or punched out after working here. Used for the second person of a phone
 * report. Active staff only, no outsource workers: their work is counted through
 * their own scan.
 */
export async function loadWorkersAtDept(db: D1Database, dept: string, now: Date = new Date()): Promise<{ id: string; name: string }[]> {
  const date = todayYmdMalaysia(now);
  const scans = db
    .prepare("SELECT workerid, departmentcode FROM dept_scan_events WHERE date = ? ORDER BY atmin, createdat")
    .bind(date)
    .all<Record<string, unknown>>()
    .catch(noScans);
  const [people, punches, deptScans] = await Promise.all([
    db
      .prepare(
        `SELECT id, empNo, name, isOutsource, departmentCode FROM workers
          WHERE status = 'ACTIVE' AND id IN (SELECT a.employeeId FROM attendance_records a WHERE a.date = ?) ORDER BY name, id`,
      )
      .bind(date)
      .all<Record<string, unknown>>(),
    db.prepare("SELECT employeeId, clockIn, clockOut, departmentCode FROM attendance_records WHERE date = ? ORDER BY clockIn").bind(date).all<Record<string, unknown>>(),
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
    const day: ScanDay = {
      isOutsource: outsource, homeDept: homeDeptOf(p, w), deptScans: scansOf.get(id) ?? [],
      clockIn: (p?.clockIn ?? p?.clock_in) as string | null, clockOut: (p?.clockOut ?? p?.clock_out) as string | null,
    };
    return workedAtDept(day, dept) ? [{ id, name }] : [];
  });
}

export const PIC2_NOT_READY = {
  code: "PIC2_NOT_READY",
  error: "The second person must have punched in today and work in this department.",
} as const;
