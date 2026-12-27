// ---------------------------------------------------------------------------
// pay-rule-holiday-ot-seed.test.mjs — owner ruling 2026-12-25: every hour worked
// on a public holiday is OT at 1.5x, the same as a Sunday (was 3x), from
// 2026-12-25. Earlier holidays keep 3x; every other knob stays as it was.
// The fixture is the live pay_rule_versions table as read on 2026-12-25.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type-stripping on Node 22+ */
}

const pr = await import(pathToFileURL(resolve(process.cwd(), "src/lib/pay-rules.ts")).href);
const store = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/pay-rules-store.ts")).href);
const labor = await import(pathToFileURL(resolve(process.cwd(), "src/lib/labor-engine.ts")).href);

const LIVE_JULY = { dayRateDivisorMode: "fixed26", hourRateDivisorMode: "hoursPlusLunch", shiftStartMin: 480, shiftEndMin: 1080, lunchMin: 60, lateGraceMin: 15, lateBlockMin: 1, otBlockMin: 15, rateHoursPerDay: 10, sundayOtMultiplier: 2, holidayOtMultiplier: 3, absenceGraceWorkingDays: 1, brokenPunchCreditsFullDay: true, epfEmployeePct: 11, epfEmployerPct: 13, socsoEmployeeSen: 745, socsoEmployerSen: 2615, eisEmployeeSen: 390, eisEmployerSen: 390 };
const LIVE_OCT = { ...LIVE_JULY, hourRateDivisorMode: "hoursOnly" };
const LIVE_DEC = { ...LIVE_OCT, sundayOtMultiplier: 1.5 };
const liveRows = () => [
  { id: "prv-4fe624e1", effectivefrom: "2026-07-01", rulesjson: JSON.stringify(LIVE_JULY), note: "HR correction", createdat: "2026-07-01T07:17:38.382Z", createdby: "Owner" },
  { id: store.HOURS_ONLY_SEED.id, effectivefrom: "2026-10-01", rulesjson: JSON.stringify(LIVE_OCT), note: store.HOURS_ONLY_SEED.note, createdat: "2026-10-08T09:56:20.505Z", createdby: "system" },
  { id: store.SUNDAY_OT_SEED.id, effectivefrom: "2026-12-11", rulesjson: JSON.stringify(LIVE_DEC), note: store.SUNDAY_OT_SEED.note, createdat: "2026-12-12T15:11:51.678Z", createdby: "system" },
];
const versionsOf = (rows) => rows.map((r) => ({ id: r.id, effectiveFrom: r.effectivefrom, rules: pr.normalizePayRules(JSON.parse(r.rulesjson)) }));

function fakeDb(rows) {
  const log = { inserts: 0, wiped: [] };
  const stmt = (sql) => ({
    args: [],
    bind(...a) { this.args = a; return this; },
    async all() { return { results: rows.map((r) => ({ ...r })) }; },
    async run() {
      if (sql.startsWith("INSERT INTO pay_rule_versions")) {
        const [id, effectivefrom, rulesjson, note, createdat, createdby] = this.args;
        if (rows.some((r) => r.id === id)) return { meta: { changes: 0 } };
        rows.push({ id, effectivefrom, rulesjson, note, createdat, createdby });
        log.inserts++;
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith("DELETE FROM")) log.wiped.push(sql.slice("DELETE FROM ".length));
      return { meta: { changes: 0 } };
    },
  });
  return { rows, log, prepare: stmt, async batch(stmts) { return Promise.all(stmts.map((s) => s.all())); } };
}

const WORKER = { basicSalarySen: 260_000, workingDaysPerMonth: 26, workingHoursPerDay: 9, otMultiplier: 1.5 };
const december = (days, publicHolidays, payRuleVersions) =>
  labor.computeMonthlyLabor({ worker: WORKER, year: 2026, month: 12, publicHolidays, absenceThroughDay: 0, payRuleVersions, days });

test("the new version copies the rule in force and changes only the holiday multiplier to 1.5", () => {
  const rules = store.holidayOtSeedRules(versionsOf(liveRows()));
  assert.deepEqual(rules, { ...pr.normalizePayRules(LIVE_DEC), holidayOtMultiplier: 1.5 });
  assert.equal(rules.sundayOtMultiplier, 1.5);
  assert.equal(rules.hourRateDivisorMode, "hoursOnly");
  assert.equal(rules.absenceGraceWorkingDays, 1);
});

test("written once from 2026-12-25; old versions untouched; worker snapshots wiped once", async () => {
  const db = fakeDb(liveRows());
  const before = JSON.stringify(db.rows);
  await Promise.all([store.seedHolidayOtRule(db), store.seedHolidayOtRule(db)]);
  await store.seedHolidayOtRule(db);
  assert.equal(db.log.inserts, 1);
  assert.equal(JSON.stringify(db.rows.slice(0, 3)), before, "the existing versions are byte-identical");
  assert.equal(db.rows.find((r) => r.id === store.HOLIDAY_OT_SEED.id).effectivefrom, "2026-12-25");
  assert.deepEqual(db.log.wiped, ["worker_payslips_snapshot", "worker_history_snapshot"]);
  const v = versionsOf(db.rows);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-24").holidayOtMultiplier, 3);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-25").holidayOtMultiplier, 1.5);
  assert.equal(pr.resolvePayRulesAsOf(v, "2027-02-06").holidayOtMultiplier, 1.5);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-27").sundayOtMultiplier, 1.5);
});

test("nothing is written when the office already set 1.5 from that day", async () => {
  const rows = liveRows();
  rows.push({ id: "prv-office", effectivefrom: "2026-12-25", rulesjson: JSON.stringify({ ...LIVE_DEC, holidayOtMultiplier: 1.5 }), note: null, createdat: null, createdby: "Office" });
  const db = fakeDb(rows);
  await store.seedHolidayOtRule(db);
  assert.equal(db.log.inserts, 0);
  assert.deepEqual(db.log.wiped, []);
});

test("a holiday pays exactly what a Sunday pays: the whole day at 1.5x", async () => {
  const db = fakeDb(liveRows());
  await store.seedHolidayOtRule(db);
  const v = versionsOf(db.rows);
  const holiday = december([{ date: "2026-12-25", hours: 9 }], ["2026-12-25"], v);
  const sunday = december([{ date: "2026-12-27", hours: 9 }], ["2026-12-25"], v);
  const hourSen = pr.payrollHourRateSen(260_000 / 26, 9, pr.resolvePayRulesAsOf(v, "2026-12-25"));
  assert.equal(hourSen, 1111);
  assert.equal(holiday.otHolidayHours, 9);
  assert.equal(holiday.payroll.otHolidayPaySen, Math.round(9 * hourSen * 1.5));
  assert.equal(holiday.payroll.otPaySen, sunday.payroll.otPaySen);
  assert.equal(holiday.otHours, sunday.otHours);
});

test("a holiday before 2026-12-25 keeps 3x, and staying home on a holiday is no absence", async () => {
  const db = fakeDb(liveRows());
  await store.seedHolidayOtRule(db);
  const v = versionsOf(db.rows);
  const r = december([{ date: "2026-12-11", hours: 4 }, { date: "2026-12-25", hours: 4 }], ["2026-12-11", "2026-12-25"], v);
  assert.equal(r.payroll.otHolidayPaySen, Math.round(4 * 1111 * 3 + 4 * 1111 * 1.5));
  const home = labor.computeMonthlyLabor({ worker: WORKER, year: 2026, month: 12, publicHolidays: ["2026-12-25"], absenceThroughDay: 25, payRuleVersions: v, days: [] });
  const without = labor.computeMonthlyLabor({ worker: WORKER, year: 2026, month: 12, publicHolidays: [], absenceThroughDay: 25, payRuleVersions: v, days: [] });
  assert.equal(without.payroll.absentDays - home.payroll.absentDays, 1);
});

test("holidayOtMultiplierPaid prints the multiplier the holiday was paid at", async () => {
  const db = fakeDb(liveRows());
  await store.seedHolidayOtRule(db);
  const v = versionsOf(db.rows);
  assert.equal(pr.holidayOtMultiplierPaid(v, "2026-12", 9, 11_826, 876), 1.5);
  assert.equal(pr.holidayOtMultiplierPaid(v, "2026-11", 9, 23_652, 876), 3);
  assert.equal(pr.holidayOtMultiplierPaid(v, "2026-12", 9, 23_652, 876), 3); // 11 December
  assert.equal(pr.holidayOtMultiplierPaid(v, "2026-12", 0, 0, 876), 1.5);
});
