// ---------------------------------------------------------------------------
// ship-runway.ts — "what ships, by delivery date" (owner 2026-12-25 22:15).
//
// The planner's morning question answered with the scheduler's own rule: the
// departments work side by side, and each must be done its Lead Times days
// before the delivery date (production-builder: due = anchor - days). An order
// is behind when a piece still sits in a department after that day. The days
// are NOT added up: 7, 5, 4 ... are each counted back from the same date.
//
// READ-ONLY. One rule: the pace math lives here and nowhere else; the page
// words it with the dictionary.
// ---------------------------------------------------------------------------
import { DEPT_ORDER, addDays, leadDaysFor, loadLeadTimes, type LeadTimeMap } from "./lead-times";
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
  /** The day the slowest open piece should leave the department it is in. */
  stepDue: string | null;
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

/** How many days before the delivery date a piece should have left `currentDept`.
 *  A department still to come may be due earlier (Foam Cutting has 0 of its own
 *  days: it goes with Foam Bonding), so the largest one from here on counts. */
export function daysBeforeDelivery(currentDept: string | null, category: string | null, lead: LeadTimeMap): number {
  const from = Math.max(0, (DEPT_ORDER as readonly string[]).indexOf(currentDept ?? ""));
  const cat = String(category ?? "").toUpperCase();
  return Math.max(...DEPT_ORDER.slice(from).map((dept) => leadDaysFor(lead, cat, dept)));
}

/** Behind: past the delivery date, or past the day the department should be done.
 *  Tight: that day is today or tomorrow. */
export function paceOf(row: { stepDue: string | null; dueDate: string | null; today: string; allDone: boolean }): Pace {
  if (row.allDone) return "READY";
  if (!row.dueDate || !row.stepDue) return "NO_DATE";
  if (row.dueDate < row.today || row.stepDue < row.today) return "BEHIND";
  if (row.stepDue <= addDays(row.today, 1)) return "TIGHT";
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
  const leadTimes = await loadLeadTimes(db as never, todayYmd);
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

  const bySo = new Map<string, { soNo: string; customer: string; due: string | null; pieces: RunwayPiece[]; cats: (string | null)[]; anchor: string | null }>();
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
      anchor: ((r.edd ?? null) || (r.dd ?? null) || null)?.slice(0, 10) ?? null,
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
    let lead = -1;
    let gate: string | null = null;
    let anyOpen = false;
    g.pieces.forEach((p, i) => {
      if (!OPEN_PIECE(p.status)) return;
      anyOpen = true;
      const days = daysBeforeDelivery(p.currentDept, g.cats[i], leadTimes);
      if (days > lead) {
        lead = days;
        gate = p.currentDept ?? DEPT_ORDER[0];
      }
    });
    const dueIn = g.due ? workdaysUntil(todayYmd, g.due, holidays) : null;
    // The scheduler counts back from our own date when the order has one.
    const stepDue = anyOpen && g.anchor ? addDays(g.anchor, -lead) : null;
    const pace = paceOf({ stepDue, dueDate: g.due, today: todayYmd, allDone: !anyOpen });
    rows.push({
      soId,
      soNo: g.soNo,
      customer: g.customer,
      dueDate: g.due,
      pieces: g.pieces,
      stepDue,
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
