// ---------------------------------------------------------------------------
// labor-day-cost.ts — what one worker's logged day costs, by the Labor Cost
// rule (Employees › Labor Cost vs Revenue). Moved out of employees.tsx so the
// merged dashboard's Employees tab prices a worker-day exactly like the Labor
// Cost tab does (owner 2026-10-17: 「看我们的 labor cost 计算方式」).
//
//   monthly worker: regular hours × (effective salary ÷ the month's actual
//     working days ÷ the worker's hours/day) + OT hours × (salary ÷ the
//     worker's days/month ÷ hours/day) × the day's OT multiplier.
//   OT by day type: Sunday → every hour at the Sunday multiplier, public
//     holiday → every hour at the holiday multiplier, weekday → hours above
//     the standard day at the worker's own multiplier. A day's OT is split
//     across its entries pro rata, never by entry order.
//   per-day (outsourced) worker: dailyPaidDayEntryCostsSen — what the payslip
//     pays: the day rate on a weekday plus OT, and only the OT-rate hours on a
//     Sunday / public holiday.
//   a monthly worker with no salary on record has no rate → 0.
// ---------------------------------------------------------------------------
import { isDailyPaidWorker, dailyPaidEntryCostSen, countElapsedWorkingDays, countableOtHours, loggedHours } from "./labor-engine";
import { payrollHourRateSen, resolvePayRulesAsOf, type PayRulesConfig, type PayRuleVersion } from "./pay-rules";

/**
 * Day-typed OT for the COST side — mirrors the engine so logged labor cost
 * values Sunday / public-holiday OT the SAME way payroll pays it. Multipliers
 * come from the effective-dated pay rules in force ON the logged date; no
 * versions → defaults. A holiday on a Sunday is treated as a Sunday.
 */
export function dayTypedOt(
  date: string,
  holidays: readonly string[],
  totalH: number,
  stdHours: number,
  weekdayMult: number,
  payRuleVersions?: PayRuleVersion[],
): { otHours: number; mult: number } {
  const [yy, mm, dd] = date.split("-").map(Number);
  const dow = new Date(yy, (mm || 1) - 1, dd || 1).getDay();
  const cfg = resolvePayRulesAsOf(payRuleVersions, date);
  if (dow === 0) return { otHours: totalH, mult: cfg.sundayOtMultiplier };
  if (holidays.includes(date)) return { otHours: totalH, mult: cfg.holidayOtMultiplier };
  return { otHours: Math.max(0, totalH - stdHours), mult: weekdayMult };
}

/** The fields a per-day (outsourced) worker's cost reads. */
export type DailyCostWorker = Parameters<typeof isDailyPaidWorker>[0] & {
  workingHoursPerDay?: number | null;
  otMultiplier?: number | null;
};

/**
 * Cost (fractional sen) of each of a per-day worker's entries on one date, the
 * way computeMonthlyLabor pays it (owner 2026-12-23: a Sunday costs 1.5x):
 *   weekday          → the day rate, plus OT above the standard day;
 *   Sunday / holiday → every hour at the hour rate × that day's multiplier,
 *                      and no day rate on top.
 * Split across the day's entries by hours.
 */
export function dailyPaidDayEntryCostsSen(args: {
  worker: DailyCostWorker;
  date: string;
  entryHours: number[];
  holidays: readonly string[];
  payRuleVersions?: PayRuleVersion[];
}): number[] {
  const { worker: w, date, entryHours, holidays, payRuleVersions } = args;
  const dayHours = entryHours.reduce((s, h) => s + (Number(h) || 0), 0);
  if (dayHours <= 0) return entryHours.map(() => 0);
  const std = Math.max(0, w.workingHoursPerDay || 0);
  const hourRateSen = payrollHourRateSen(Math.max(0, w.dailyRateSen ?? 0), std, resolvePayRulesAsOf(payRuleVersions, date));
  const day = dayTypedOt(date, holidays, dayHours, std, w.otMultiplier ?? 1.5, payRuleVersions);
  const premiumDay = isSundayYmd(date) || holidays.includes(date);
  const otHours = premiumDay ? dayHours : std > 0 ? countableOtHours(loggedHours(dayHours) - std) : 0;
  const otSen = otHours * hourRateSen * day.mult;
  return entryHours.map((h) => {
    const hours = Number(h) || 0;
    return (premiumDay ? 0 : dailyPaidEntryCostSen(w, hours, dayHours)) + (otSen * hours) / dayHours;
  });
}

function isSundayYmd(date: string): boolean {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1).getDay() === 0;
}

export type PremiumDayMults = { sunday?: number; holiday?: number };

/**
 * The Sunday / public-holiday multipliers each worker's logged hours really
 * carried, hours-weighted, keyed `workerId|YYYY-MM`. The payslip stores one
 * Sunday-hours total per month, so a rule change inside the month (2x → 1.5x
 * from 2026-12-11) cannot be priced with the month-end rule alone: the earlier
 * Sundays were logged AND paid at the old rate.
 */
export function premiumDayMults(
  entries: readonly { workerId: string; date: string; hours: number | string }[],
  holidays: readonly string[],
  payRuleVersions?: PayRuleVersion[],
): Map<string, PremiumDayMults> {
  const sums = new Map<string, { sh: number; sw: number; hh: number; hw: number }>();
  for (const e of entries) {
    const h = Number(e.hours) || 0;
    const date = String(e.date ?? "").slice(0, 10);
    const sunday = isSundayYmd(date);
    if (h <= 0 || (!sunday && !holidays.includes(date))) continue;
    const cfg = resolvePayRulesAsOf(payRuleVersions, date);
    const k = `${e.workerId}|${date.slice(0, 7)}`;
    const s = sums.get(k) ?? { sh: 0, sw: 0, hh: 0, hw: 0 };
    if (sunday) { s.sh += h; s.sw += h * cfg.sundayOtMultiplier; }
    else { s.hh += h; s.hw += h * cfg.holidayOtMultiplier; }
    sums.set(k, s);
  }
  const out = new Map<string, PremiumDayMults>();
  for (const [k, s] of sums) {
    out.set(k, { sunday: s.sh > 0 ? s.sw / s.sh : undefined, holiday: s.hh > 0 ? s.hw / s.hh : undefined });
  }
  return out;
}

/**
 * What the logged-hours cost carries for one payslip's overtime. The reports
 * bridge payroll to cost with (paid OT − this), so it has to price OT exactly
 * like the entries above. A per-day worker has no salary: their base is the
 * day rate's hour rate, otherwise their whole paid OT would be bridged on top
 * of the OT their logged hours already cost.
 */
export function payslipOtCostSen(args: {
  worker?: DailyCostWorker & { workingDaysPerMonth?: number | null };
  basicSalarySen: number;
  weekdayHours: number;
  sundayHours: number;
  holidayHours: number;
  monthEndRules: PayRulesConfig;
  mults?: PremiumDayMults;
}): number {
  const { worker: w, monthEndRules: cfg, mults } = args;
  const mult = w?.otMultiplier && w.otMultiplier > 0 ? w.otMultiplier : 1.5;
  const std = w?.workingHoursPerDay && w.workingHoursPerDay > 0 ? w.workingHoursPerDay : 9;
  const monthDays = w?.workingDaysPerMonth && w.workingDaysPerMonth > 0 ? w.workingDaysPerMonth : 26;
  const baseSen = w && isDailyPaidWorker(w)
    ? payrollHourRateSen(w.dailyRateSen ?? 0, w.workingHoursPerDay, cfg)
    : (args.basicSalarySen || 0) / monthDays / std;
  return Math.round(
    ((args.weekdayHours || 0) * mult +
      (args.sundayHours || 0) * (mults?.sunday ?? cfg.sundayOtMultiplier) +
      (args.holidayHours || 0) * (mults?.holiday ?? cfg.holidayOtMultiplier)) *
      baseSen,
  );
}

export type CostWorker = Parameters<typeof isDailyPaidWorker>[0] & {
  basicSalarySen: number;
  workingHoursPerDay: number;
  workingDaysPerMonth: number;
  otMultiplier?: number | null;
  resignedAt?: string | null;
};

/**
 * Cost (fractional sen) of each of one worker's entries on one date, in the
 * order given. `actualWorkingDays` = the month's Mon–Sat days minus public
 * holidays (the production-cost divisor); `effSalarySen` = the worker's
 * day-weighted effective salary for that month.
 */
export function workerDayEntryCostsSen(args: {
  worker: CostWorker;
  effSalarySen: number;
  date: string;
  entryHours: number[];
  actualWorkingDays: number;
  holidays: readonly string[];
  payRuleVersions?: PayRuleVersion[];
}): number[] {
  const { worker: w, effSalarySen, date, entryHours, actualWorkingDays, holidays, payRuleVersions } = args;
  const dayHours = entryHours.reduce((s, h) => s + (Number(h) || 0), 0);
  // Hours logged after the resignation date are not paid (owner 2026-10-17:
  // the date is set to the last PAID day on purpose — "提早走不给他工钱"),
  // so they cost nothing; the effective-salary endpoint still returns the
  // full month for such a worker.
  const resigned = String(w.resignedAt ?? "").slice(0, 10);
  if (resigned && date > resigned) return entryHours.map(() => 0);
  if (isDailyPaidWorker(w)) {
    return dailyPaidDayEntryCostsSen({ worker: w, date, entryHours, holidays, payRuleVersions });
  }
  if (!w.basicSalarySen) return entryHours.map(() => 0);
  const stdHours = w.workingHoursPerDay > 0 ? w.workingHoursPerDay : 9;
  const monthDays = w.workingDaysPerMonth > 0 ? w.workingDaysPerMonth : 26;
  const regularRateSen = effSalarySen / actualWorkingDays / stdHours;
  const otBaseRateSen = effSalarySen / monthDays / stdHours;
  const otDay = dayTypedOt(date, holidays, dayHours, stdHours, w.otMultiplier ?? 1.5, payRuleVersions);
  const otShare = dayHours > 0 ? otDay.otHours / dayHours : 0;
  return entryHours.map((h) => {
    const hours = Number(h) || 0;
    const otH = hours * otShare;
    return (hours - otH) * regularRateSen + otH * otBaseRateSen * otDay.mult;
  });
}

/**
 * Every logged worker-day priced by the rule above, keyed `workerId|date`
 * (fractional sen — round on display). `effSalaryByMonth[ym][workerId]` is that month's effective
 * salary; a worker missing from it falls back to basic salary. Shared by the
 * merged dashboard's Employees tab and its Output & Cost ratios so both read
 * one labour number.
 */
export function costByWorkerDaySen(args: {
  workers: readonly (CostWorker & { id: string })[];
  entries: readonly { workerId: string; date: string; hours: number | string }[];
  effSalaryByMonth: Record<string, Record<string, number>>;
  holidays: string[];
  payRuleVersions: PayRuleVersion[];
}): Map<string, number> {
  const out = new Map<string, number>();
  const ws = new Map(args.workers.map((w) => [w.id, w]));
  const groups = new Map<string, number[]>();
  for (const e of args.entries) {
    const k = `${e.workerId}|${e.date}`;
    const g = groups.get(k);
    if (g) g.push(Number(e.hours) || 0);
    else groups.set(k, [Number(e.hours) || 0]);
  }
  const workDaysByMonth = new Map<string, number>();
  for (const [k, hours] of groups) {
    const [wid, date] = k.split("|");
    const w = ws.get(wid);
    if (!w) continue;
    const ym = date.slice(0, 7);
    let wd = workDaysByMonth.get(ym);
    if (wd == null) {
      const [y, m] = ym.split("-").map(Number);
      wd = Math.max(1, countElapsedWorkingDays(y, m, new Date(y, m, 0).getDate(), args.holidays));
      workDaysByMonth.set(ym, wd);
    }
    const costs = workerDayEntryCostsSen({
      worker: w,
      effSalarySen: Number(args.effSalaryByMonth[ym]?.[wid]) || w.basicSalarySen,
      date,
      entryHours: hours,
      actualWorkingDays: wd,
      holidays: args.holidays,
      payRuleVersions: args.payRuleVersions,
    });
    // Unrounded, like costByWorkerDayDeptSen: every view sums the same
    // fractional figures and rounds once on display, so totals agree.
    out.set(k, costs.reduce((a, b) => a + b, 0));
  }
  return out;
}

/**
 * Same pricing as costByWorkerDaySen, kept per ENTRY DEPARTMENT: key
 * `workerId|date|departmentCode` → fractional sen. The Labor Cost report groups cost
 * by the department an hour was logged under, so a department table that has
 * to agree with it must too (a Fabric Cutting worker's hours logged in Packing
 * are Packing's cost).
 */
export function costByWorkerDayDeptSen(args: {
  workers: readonly (CostWorker & { id: string })[];
  entries: readonly { workerId: string; date: string; hours: number | string; departmentCode?: string | null }[];
  effSalaryByMonth: Record<string, Record<string, number>>;
  holidays: string[];
  payRuleVersions: PayRuleVersion[];
}): Map<string, number> {
  const out = new Map<string, number>();
  const ws = new Map(args.workers.map((w) => [w.id, w]));
  const groups = new Map<string, { hours: number; dept: string }[]>();
  for (const e of args.entries) {
    const k = `${e.workerId}|${e.date}`;
    const g = groups.get(k) ?? [];
    g.push({ hours: Number(e.hours) || 0, dept: e.departmentCode || "" });
    groups.set(k, g);
  }
  const workDaysByMonth = new Map<string, number>();
  for (const [k, segs] of groups) {
    const [wid, date] = k.split("|");
    const w = ws.get(wid);
    if (!w) continue;
    const ym = date.slice(0, 7);
    let wd = workDaysByMonth.get(ym);
    if (wd == null) {
      const [y, m] = ym.split("-").map(Number);
      wd = Math.max(1, countElapsedWorkingDays(y, m, new Date(y, m, 0).getDate(), args.holidays));
      workDaysByMonth.set(ym, wd);
    }
    const costs = workerDayEntryCostsSen({
      worker: w,
      effSalarySen: Number(args.effSalaryByMonth[ym]?.[wid]) || w.basicSalarySen,
      date,
      entryHours: segs.map((s) => s.hours),
      actualWorkingDays: wd,
      holidays: args.holidays,
      payRuleVersions: args.payRuleVersions,
    });
    segs.forEach((s, i) => {
      const key = `${k}|${s.dept}`;
      out.set(key, (out.get(key) ?? 0) + costs[i]);
    });
  }
  // Not rounded per entry: a department total, and the sum of all of them,
  // must equal the unrounded salary (round on display).
  return out;
}
