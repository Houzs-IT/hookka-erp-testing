// labor-day-cost.test.mjs — one worker-day priced by the Labor Cost rule
// (src/lib/labor-day-cost.ts), shared by Employees › Labor Cost and the merged
// dashboard's Employees tab (owner 2026-10-17: 「看我们的 labor cost 计算方式」).
import test from "node:test";
import assert from "node:assert/strict";
import { workerDayEntryCostsSen, dayTypedOt, costByWorkerDaySen, payslipOtCostSen, premiumDayMults } from "../src/lib/labor-day-cost.ts";
import { computeMonthlyLabor } from "../src/lib/labor-engine.ts";
import { normalizePayRules } from "../src/lib/pay-rules.ts";

const w = { basicSalarySen: 260000, workingHoursPerDay: 9, workingDaysPerMonth: 26, otMultiplier: 1.5 };
const base = { worker: w, effSalarySen: 260000, actualWorkingDays: 26, holidays: [], payRuleVersions: [] };

test("a standard 9h weekday costs salary ÷ working days", () => {
  const [c] = workerDayEntryCostsSen({ ...base, date: "2026-10-15", entryHours: [9] });
  assert.equal(Math.round(c), 10000); // RM 2,600 ÷ 26 days
});

test("weekday OT above the standard day is split pro rata across entries", () => {
  const costs = workerDayEntryCostsSen({ ...base, date: "2026-10-15", entryHours: [5, 6] });
  const hourly = 260000 / 26 / 9;
  const total = 9 * hourly + 2 * hourly * 1.5;
  assert.equal(Math.round(costs[0] + costs[1]), Math.round(total));
  assert.equal(Math.round(costs[0] * 11), Math.round(total * 5)); // 5/11 of the day
});

test("a Sunday prices every hour as OT at the Sunday multiplier", () => {
  assert.equal(dayTypedOt("2026-10-11", [], 8, 9, 1.5, []).otHours, 8);
  const [c] = workerDayEntryCostsSen({ ...base, date: "2026-10-11", entryHours: [8] });
  const ot = dayTypedOt("2026-10-11", [], 8, 9, 1.5, []);
  assert.equal(Math.round(c), Math.round(8 * (260000 / 26 / 9) * ot.mult));
});

test("a monthly worker with no salary costs nothing; a per-day worker costs the day rate", () => {
  assert.deepEqual(workerDayEntryCostsSen({ ...base, worker: { ...w, basicSalarySen: 0 }, date: "2026-10-15", entryHours: [9] }), [0]);
  const daily = { ...w, basicSalarySen: 0, payMode: "DAILY", dailyRateSen: 8500 };
  const costs = workerDayEntryCostsSen({ ...base, worker: daily, date: "2026-10-15", entryHours: [4, 4] });
  assert.equal(Math.round(costs[0] + costs[1]), 8500);
});

test("costByWorkerDaySen groups entries per worker-day and uses that month's effective salary", () => {
  const workers = [{ id: "A", ...w }];
  const entries = [
    { workerId: "A", date: "2026-10-15", hours: 4 },
    { workerId: "A", date: "2026-10-15", hours: "5" },
    { workerId: "A", date: "2026-09-15", hours: 9 },
    { workerId: "GONE", date: "2026-10-15", hours: 9 },
  ];
  const m = costByWorkerDaySen({ workers, entries, effSalaryByMonth: { "2026-09": { A: 520000 } }, holidays: [], payRuleVersions: [] });
  assert.equal(m.size, 2); // an unknown worker is skipped
  // October: falls back to basic salary; 9h on a 9h day = one day's pay.
  const octDays = 27; // Mon–Sat in Oct 2026
  assert.equal(Math.round(m.get("A|2026-10-15")), Math.round(260000 / octDays));
  // September: the effective salary for that month (double) is used.
  assert.ok(m.get("A|2026-09-15") > m.get("A|2026-10-15") * 1.8);
});

test("hours logged after the resignation date cost nothing (unpaid by design)", () => {
  const leaver = { ...w, resignedAt: "2026-09-30" };
  assert.deepEqual(workerDayEntryCostsSen({ ...base, worker: leaver, date: "2026-10-03", entryHours: [9] }), [0]);
  const [c] = workerDayEntryCostsSen({ ...base, worker: leaver, date: "2026-09-30", entryHours: [9] });
  assert.equal(Math.round(c), 10000); // the last day itself is still paid
});

// Owner 2026-12-23: 「Labor Cost 报表的星期天也改成1.5倍」. A per-day worker's
// Sunday was costed at one plain day rate while the payslip paid 1.5x.
const RULES = [
  { id: "a", effectiveFrom: "2026-10-01", rules: normalizePayRules({ hourRateDivisorMode: "hoursOnly", sundayOtMultiplier: 2, holidayOtMultiplier: 3 }) },
  { id: "b", effectiveFrom: "2026-12-11", rules: normalizePayRules({ hourRateDivisorMode: "hoursOnly", sundayOtMultiplier: 1.5, holidayOtMultiplier: 3 }) },
];
const DAILY = { basicSalarySen: 0, workingHoursPerDay: 9, workingDaysPerMonth: 26, otMultiplier: 1.5, payMode: "DAILY", dailyRateSen: 5000 };
const dailyCost = (date, hours, holidays = []) =>
  workerDayEntryCostsSen({ ...base, worker: DAILY, date, entryHours: hours, holidays, payRuleVersions: RULES }).reduce((s, c) => s + c, 0);

test("a per-day worker costs what the payslip pays: weekday, OT, Sunday, holiday", () => {
  const hour = 556; // RM 50 ÷ 9h, rounded to the sen like payroll
  assert.equal(Math.round(dailyCost("2026-12-15", [9])), 5000);
  assert.equal(Math.round(dailyCost("2026-12-15", [11])), 5000 + 2 * hour * 1.5);
  assert.equal(Math.round(dailyCost("2026-12-20", [9])), 9 * hour * 1.5); // RM 75.06, not RM 50
  assert.equal(Math.round(dailyCost("2026-12-06", [9])), 9 * hour * 2); // before the 11 Dec rule
  assert.equal(Math.round(dailyCost("2026-12-25", [9], ["2026-12-25"])), 9 * hour * 3);
  const split = workerDayEntryCostsSen({ ...base, worker: DAILY, date: "2026-12-20", entryHours: [6, 3], payRuleVersions: RULES });
  assert.ok(Math.abs(split[0] - 2 * split[1]) < 1e-6);
});

test("per-day cost equals computeMonthlyLabor's pay for the same days", () => {
  const days = [["2026-12-06", 9], ["2026-12-15", 11], ["2026-12-20", 5], ["2026-12-25", 9]].map(([date, hours]) => ({ date, hours }));
  const r = computeMonthlyLabor({ worker: DAILY, year: 2026, month: 12, days, publicHolidays: ["2026-12-25"], absenceThroughDay: 31, payRuleVersions: RULES });
  const cost = days.reduce((s, d) => s + dailyCost(d.date, [d.hours], ["2026-12-25"]), 0);
  assert.equal(Math.round(cost), r.payroll.grossSen);
});

test("the OT bridge is zero when logged hours already carry the paid OT", () => {
  // Two Sundays either side of the 11 Dec rule change: 2x then 1.5x.
  const entries = [{ workerId: "D", date: "2026-12-06", hours: 9 }, { workerId: "D", date: "2026-12-20", hours: 9 }];
  const mults = premiumDayMults(entries, [], RULES).get("D|2026-12");
  const cost = payslipOtCostSen({ worker: DAILY, basicSalarySen: 0, weekdayHours: 0, sundayHours: 18, holidayHours: 0, monthEndRules: RULES[1].rules, mults });
  assert.equal(cost, 9 * 556 * 2 + 9 * 556 * 1.5);
  // Month-end rule alone would price both Sundays at 1.5x and bridge the rest twice.
  const wrong = payslipOtCostSen({ worker: DAILY, basicSalarySen: 0, weekdayHours: 0, sundayHours: 18, holidayHours: 0, monthEndRules: RULES[1].rules });
  assert.equal(cost - wrong, 9 * 556 * 0.5);
});
