// ---------------------------------------------------------------------------
// ship-runway.ts — "what ships, by delivery date" (owner 2026-12-25 22:15).
//
// The planner's morning question answered with ONE rule: an order's pace is
// its customer delivery date measured against the WORKING DAYS still needed
// from each piece's CURRENT department to the end of the chain, per the
// Lead Times table (loadLeadTimeSettings — the same numbers auto-schedule
// uses). No scheduling engine required: this reads what is true on the floor
// right now, so it works whether or not auto-schedule is on.
//
// READ-ONLY. One rule: the pace math lives here and nowhere else; the page
// words it with the dictionary.
// ---------------------------------------------------------------------------
import { DEPT_ORDER, loadLeadTimes, type LeadTimeMap } from "./lead-times";
import { loadHolidaySet } from "./agent-learning";

export interface RunwayPiece {
  poNo: string | null;
  productCode: string;
  currentDept: string | null;
  status: string;
}

export type Pace = "READY" | "ON_PACE" | "TIGHT" | "BEHIND" | "NO_DATE";

export interface RunwayRow {
  soId: string;
  soNo: string;
  customer: string;
  /** customerDeliveryDate, else hookkaExpectedDD, else null. */
  dueDate: string | null;
  pieces: RunwayPiece[];
  /** Working days of work left on the slowest open piece (0 when all done). */
  remainingLeadDays: number;
  /** Working days from tomorrow through the due date; negative = that many
   *  working days past it. Null without a date. */
  dueInWorkdays: number | null;
  /** The department of the slowest open piece — the gate. */
  gateDept: string | null;
  pace: Pace;
}

/** Sundays and holidays are not working days (same rule Capacity Loading
 *  states: "Mon-Sat working days, Sundays excluded"). */
export function isWorkday(ymd: string, holidays: Set<string>): boolean {
  const d = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  if (d.getUTCDay() === 0) return false;
  return !holidays.has(ymd);
}

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Working days from the day AFTER `fromYmd` through `toYmd` inclusive.
 *  0 = due today (no full working day left); negative = `toYmd` is that many
 *  working days in the past. Capped at ±370 calendar days for safety. */
export function workdaysUntil(fromYmd: string, toYmd: string, holidays: Set<string>): number {
  if (!fromYmd || !toYmd) return 0;
  const sign = toYmd >= fromYmd ? 1 : -1;
  const [a, b] = sign === 1 ? [fromYmd, toYmd] : [toYmd, fromYmd];
  let n = 0;
  let cur = a;
  for (let i = 0; i < 370 && cur < b; i++) {
    cur = addDays(cur, 1);
    if (isWorkday(cur, holidays)) n++;
  }
  return sign * n;
}

/** Working days still needed from `currentDept` (inclusive — its work is not
 *  done) to the end of the chain, for the piece's category. Unknown or null
 *  dept = the whole chain (the piece has not started). */
export function remainingLeadDaysFor(
  currentDept: string | null,
  category: string | null,
  lead: LeadTimeMap,
): number {
  const cat = lead[String(category ?? "").toUpperCase()] ? String(category).toUpperCase() : "BEDFRAME";
  const days = lead[cat] ?? {};
  const idx = currentDept ? (DEPT_ORDER as readonly string[]).indexOf(currentDept) : 0;
  const from = idx < 0 ? 0 : idx;
  let sum = 0;
  for (let i = from; i < DEPT_ORDER.length; i++) sum += Number(days[DEPT_ORDER[i]] ?? 0);
  return sum;
}

export function paceOf(row: { remainingLeadDays: number; dueInWorkdays: number | null; allDone: boolean }): Pace {
  if (row.allDone) return "READY";
  if (row.dueInWorkdays === null) return "NO_DATE";
  if (row.dueInWorkdays < row.remainingLeadDays) return "BEHIND";
  if (row.dueInWorkdays <= row.remainingLeadDays + 1) return "TIGHT";
  return "ON_PACE";
}

const OPEN_PIECE = (s: string) => !["COMPLETED", "TRANSFERRED", "CANCELLED"].includes(s.toUpperCase());

type DbLike = { prepare(sql: string): { bind(...a: unknown[]): { all<T>(): Promise<{ results?: T[] }> } } };

interface PieceRow {
  soId?: string; so_id?: string;
  soNo?: string; so_no?: string;
  customer?: string | null;
  dd?: string | null; edd?: string | null;
  poNo?: string | null; po_no?: string | null;
  productCode?: string; product_code?: string;
  currentDepartment?: string | null; current_department?: string | null;
  status?: string | null;
  itemCategory?: string | null; item_category?: string | null;
}

export async function buildShipRunway(db: DbLike, todayYmd: string): Promise<RunwayRow[]> {
  const lead = await loadLeadTimes(db as never, todayYmd);
  const holidays = await loadHolidaySet(db as never);
  const res = await db
    .prepare(
      `SELECT so.id AS so_id, so.companySOId AS so_no, so.customerName AS customer,
              so.customerDeliveryDate AS dd, so.hookkaExpectedDD AS edd,
              po.poNo AS po_no, po.productCode AS product_code,
              po.currentDepartment AS current_department, po.status, po.itemCategory AS item_category
         FROM production_orders po
         JOIN sales_orders so ON so.id = po.salesOrderId
        WHERE po.status NOT IN ('CANCELLED', 'ON_HOLD')
          AND so.status IN ('CONFIRMED', 'IN_PRODUCTION', 'READY_TO_SHIP')
          AND NOT (CASE WHEN so.isStock THEN TRUE ELSE FALSE END)
          AND NOT (CASE WHEN so.isServiceOrder THEN TRUE ELSE FALSE END)`,
    )
    .bind()
    .all<PieceRow>();

  const bySo = new Map<string, { soNo: string; customer: string; due: string | null; pieces: RunwayPiece[]; cats: (string | null)[] }>();
  for (const r of res.results ?? []) {
    const soId = String(r.soId ?? r.so_id ?? "");
    if (!soId) continue;
    const due = ((r.dd ?? null) || (r.edd ?? null) || null)?.slice(0, 10) ?? null;
    const cur = bySo.get(soId) ?? {
      soNo: String(r.soNo ?? r.so_no ?? ""),
      customer: String(r.customer ?? ""),
      due,
      pieces: [],
      cats: [],
    };
    cur.pieces.push({
      poNo: (r.poNo ?? r.po_no ?? null) as string | null,
      productCode: String(r.productCode ?? r.product_code ?? ""),
      currentDept: (r.currentDepartment ?? r.current_department ?? null) as string | null,
      status: String(r.status ?? ""),
    });
    cur.cats.push((r.itemCategory ?? r.item_category ?? null) as string | null);
    bySo.set(soId, cur);
  }

  const rows: RunwayRow[] = [];
  for (const [soId, g] of bySo) {
    let remaining = 0;
    let gate: string | null = null;
    let anyOpen = false;
    g.pieces.forEach((p, i) => {
      if (!OPEN_PIECE(p.status)) return;
      anyOpen = true;
      const r = remainingLeadDaysFor(p.currentDept, g.cats[i], lead);
      if (r >= remaining) {
        remaining = r;
        gate = p.currentDept ?? DEPT_ORDER[0];
      }
    });
    const dueIn = g.due ? workdaysUntil(todayYmd, g.due, holidays) : null;
    const pace = paceOf({ remainingLeadDays: remaining, dueInWorkdays: dueIn, allDone: !anyOpen });
    rows.push({
      soId,
      soNo: g.soNo,
      customer: g.customer,
      dueDate: g.due,
      pieces: g.pieces,
      remainingLeadDays: remaining,
      dueInWorkdays: dueIn,
      gateDept: gate,
      pace,
    });
  }

  // Worst first inside each date: Behind, Tight, then the rest; dated before undated.
  const paceRank: Record<Pace, number> = { BEHIND: 0, TIGHT: 1, ON_PACE: 2, NO_DATE: 3, READY: 4 };
  rows.sort((a, b) =>
    (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || paceRank[a.pace] - paceRank[b.pace] || a.soNo.localeCompare(b.soNo),
  );
  return rows;
}
