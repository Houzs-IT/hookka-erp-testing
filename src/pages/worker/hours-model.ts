// ============================================================
// Hours on the worker app: what /api/worker/history sends, and how an hour
// figure is written. Home, History and Scan share this, so one day never shows
// two different numbers (BUG-2026-12-25-094125).
// ============================================================

/** SUNDAY / HOLIDAY: every hour of the day is paid as OT. */
export type DayType = "WEEKDAY" | "SUNDAY" | "HOLIDAY";
export type DeptHours = { name: string; category: string | null; hours: number };
export type DailyRow = {
  date: string;
  /** The full hours of the day, OT included: what the office sees and payroll pays. */
  totalMinutes: number;
  /** The part of totalMinutes that is paid as OT. */
  overtimeMinutes: number;
  dayType: DayType;
  productionMinutes: number;
  /** DEV-31: the day's Working Hours rows by department (office-grid split). */
  deptHours: DeptHours[];
  /** Production Hours: the day's hours in production departments only. */
  prodDeptMinutes: number;
};
export type AttRow = {
  date: string;
  clockIn: string | null;
  clockOut: string | null;
  lateMinutes: number;
};
export type MonthHistory = { daily: DailyRow[]; attendance: AttRow[]; isHelper?: boolean };

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object";
}
function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Minutes as hours, exact to the hundredth payroll keeps: 645 -> "10.75", 540 -> "9". */
export function fmtHours(mins: number): string {
  return String(Math.round((mins / 60) * 100) / 100);
}

/** Punched in, not out yet: the hours are only known at the punch-out, so the day shows a dash. */
export function isStillIn(att: AttRow | undefined, totalMinutes: number): boolean {
  return !!att?.clockIn && !att.clockOut && totalMinutes === 0;
}

export function asMonthHistory(v: unknown): MonthHistory | null {
  if (!isRecord(v) || !isRecord(v.data)) return null;
  const d = v.data;
  if (!Array.isArray(d.daily) || !Array.isArray(d.attendance)) return null;
  const daily = d.daily
    .map((r): DailyRow | null =>
      isRecord(r) && typeof r.date === "string"
        ? {
            date: r.date,
            totalMinutes: asNumber(r.totalMinutes) ?? asNumber(r.workingMinutes) ?? 0,
            overtimeMinutes: asNumber(r.overtimeMinutes) ?? 0,
            dayType: r.dayType === "SUNDAY" || r.dayType === "HOLIDAY" ? r.dayType : "WEEKDAY",
            productionMinutes: asNumber(r.productionMinutes) ?? 0,
            prodDeptMinutes: asNumber(r.prodDeptMinutes) ?? 0,
            deptHours: (Array.isArray(r.deptHours) ? r.deptHours : [])
              .map((x) =>
                isRecord(x) && typeof x.name === "string"
                  ? {
                      name: x.name,
                      category: typeof x.category === "string" ? x.category : null,
                      hours: asNumber(x.hours) ?? 0,
                    }
                  : null,
              )
              .filter((x): x is DeptHours => !!x && x.hours > 0),
          }
        : null,
    )
    .filter((x): x is DailyRow => !!x);
  const attendance = d.attendance
    .map((r): AttRow | null =>
      isRecord(r) && typeof r.date === "string"
        ? {
            date: r.date,
            clockIn: typeof r.clockIn === "string" ? r.clockIn : null,
            clockOut: typeof r.clockOut === "string" ? r.clockOut : null,
            lateMinutes: asNumber(r.lateMinutes) ?? 0,
          }
        : null,
    )
    .filter((x): x is AttRow => !!x);
  return { daily, attendance, isHelper: isRecord(d.totals) && d.totals.isHelper === true };
}
