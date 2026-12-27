// ---------------------------------------------------------------------------
// pay-rule-sunday-ot-seed.test.mjs — owner ruling 2026-12-12: every hour worked
// on a Sunday is OT at 1.5x (was 2x), from 2026-12-11. Earlier dates keep 2x,
// public holiday 3x and every other knob stay as the 2026-10-01 rule has them.
// The fixture is the live pay_rule_versions table as read on 2026-12-12.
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
const liveRows = () => [
  { id: "prv-4fe624e1", effectivefrom: "2026-07-01", rulesjson: JSON.stringify(LIVE_JULY), note: "HR correction", createdat: "2026-07-01T07:17:38.382Z", createdby: "Owner" },
  { id: store.HOURS_ONLY_SEED.id, effectivefrom: "2026-10-01", rulesjson: JSON.stringify(LIVE_OCT), note: store.HOURS_ONLY_SEED.note, createdat: "2026-10-08T09:56:20.505Z", createdby: "system" },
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

test("the new version copies the 2026-10-01 rule and changes only Sunday OT to 1.5", () => {
  const rules = store.sundayOtSeedRules(versionsOf(liveRows()));
  assert.deepEqual(rules, { ...pr.normalizePayRules(LIVE_OCT), sundayOtMultiplier: 1.5 });
  assert.equal(rules.holidayOtMultiplier, 3);
  assert.equal(rules.hourRateDivisorMode, "hoursOnly");
  assert.equal(rules.absenceGraceWorkingDays, 1);
});

test("written once from 2026-12-11; old versions untouched; snapshots wiped once", async () => {
  const db = fakeDb(liveRows());
  const before = JSON.stringify(db.rows);
  await Promise.all([store.seedSundayOtRule(db), store.seedSundayOtRule(db)]);
  await store.seedSundayOtRule(db);
  assert.equal(db.log.inserts, 1);
  assert.equal(JSON.stringify(db.rows.slice(0, 2)), before, "the two existing versions are byte-identical");
  const seeded = db.rows.find((r) => r.id === store.SUNDAY_OT_SEED.id);
  assert.equal(seeded.effectivefrom, "2026-12-11");
  assert.deepEqual(db.log.wiped, ["worker_payslips_snapshot", "worker_history_snapshot"]);
  const v = versionsOf(db.rows);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-06").sundayOtMultiplier, 2);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-10").sundayOtMultiplier, 2);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-11").sundayOtMultiplier, 1.5);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-13").sundayOtMultiplier, 1.5);
  assert.equal(pr.resolvePayRulesAsOf(v, "2026-12-25").holidayOtMultiplier, 3);
});

test("December pay: Sunday 6th at 2x, Sunday 13th at 1.5x, a weekday holiday at 3x", async () => {
  const db = fakeDb(liveRows());
  await store.seedSundayOtRule(db);
  const payRuleVersions = versionsOf(db.rows);
  const worker = { basicSalarySen: 260_000, workingDaysPerMonth: 26, workingHoursPerDay: 9, otMultiplier: 1.5 };
  const r = labor.computeMonthlyLabor({
    worker, year: 2026, month: 12, publicHolidays: ["2026-12-25"], absenceThroughDay: 31, payRuleVersions,
    days: [{ date: "2026-12-06", hours: 8 }, { date: "2026-12-13", hours: 8 }, { date: "2026-12-25", hours: 4 }],
  });
  const hourSen = pr.payrollHourRateSen(260_000 / 26, 9, pr.resolvePayRulesAsOf(payRuleVersions, "2026-12-13"));
  assert.equal(hourSen, 1111);
  assert.equal(r.otSundayHours, 16);
  assert.equal(r.payroll.otSundayPaySen, Math.round(8 * hourSen * 2 + 8 * hourSen * 1.5));
  assert.equal(r.payroll.otHolidayPaySen, Math.round(4 * hourSen * 3));
});
