// Owner, 29 Dec 2026: cards scanned on a day without punched hours do not count for the
// efficiency allowance. Pay and the office's Efficiency Overview give one figure.
import test from "node:test";
import assert from "node:assert/strict";
import { computeMonthlyEfficiencyByWorker, resolveEfficiencyAllowanceSen } from "../src/api/lib/efficiency-allowance.ts";
import { buildPerfDays, poolEfficiencyPct } from "../src/api/lib/workforce-perf.ts";
import { countsForEfficiency } from "../src/lib/efficiency-day.ts";
import { makeDb, needsSqlite, factory } from "./_worker-phone-db.mjs";

const at = (month, d) => `${month}-${String(d).padStart(2, "0")}`;
/** 20 worked days of 9 h with 510 standard minutes, and 700 minutes on day 21 without hours. */
function month(ym, extra = {}) {
  const rows = factory();
  const card = (d, minutes, id = `c${d}`) => ({ ...rows.job_cards[0], id, departmentCode: "FAB_SEW", pic1Id: "w1", pic2Id: null, status: "COMPLETED", completedDate: at(ym, d), productionTimeMinutes: minutes, wipQty: 1 });
  const days = Array.from({ length: 20 }, (_, i) => i + 1);
  rows.job_cards = [...days.map((d) => card(d, 510)), card(21, 700)];
  rows.working_hour_entries = [...days.map((d) => ({ workerId: "w1", date: at(ym, d), hours: 9, departmentCode: "FAB_SEW" })), ...(extra.hours ?? [])];
  rows.worker_nonprod_requests = extra.claims ?? [];
  return rows;
}
const figure = async (rows, ym, scope) => (await computeMonthlyEfficiencyByWorker(makeDb(rows).DB, `${ym}-01`, `${ym}-28`, scope)).get("w1");
const pays = (f) => resolveEfficiencyAllowanceSen(f, 10_000, 95);

test("work finished on a day without hours does not pay the allowance, as the office sees it", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-05T04:00:00Z") });
  const rows = month("2026-12");
  const f = await figure(rows, "2026-12");
  assert.equal(Math.round(f.pct * 10) / 10, 94.4);
  assert.deepEqual([f.prodMinutes, f.uncountedMinutes, pays(f)], [10_200, 700, 0]);
  const { perfDays } = buildPerfDays({
    whe: rows.working_hour_entries, approvedExtraTime: [], productionDepts: new Set(["FAB_SEW"]),
    jobCards: rows.job_cards.map((c) => ({ ...c, estMinutes: c.productionTimeMinutes, actualMinutes: null, wipLabel: null })),
  });
  assert.equal(Math.round(poolEfficiencyPct(perfDays, null, () => true).pct * 10) / 10, 94.4);
});

test("the office keys the forgotten punch: the day counts again", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-05T04:00:00Z") });
  const f = await figure(month("2026-12", { hours: [{ workerId: "w1", date: at("2026-12", 21), hours: 9, departmentCode: "FAB_SEW" }] }), "2026-12");
  assert.equal(f.uncountedMinutes, 0);
  assert.equal(pays(f), 10_000);
});

test("hours outside production do not make it a production day; approved extra time follows the same rule", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-05T04:00:00Z") });
  const claim = (id, d) => ({ id, worker_id: "w1", date: at("2026-12", d), department_code: "FAB_SEW", hours: 1, status: "APPROVED", kind: "ADD_PROD" });
  const f = await figure(month("2026-12", {
    hours: [{ workerId: "w1", date: at("2026-12", 21), hours: 9, departmentCode: "REPAIR" }], claims: [claim("a", 2), claim("b", 21)],
  }), "2026-12");
  assert.deepEqual([f.prodMinutes, f.uncountedMinutes], [10_260, 760]);
});

test("one department's figure keeps a day worked in another production department", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-05T04:00:00Z") });
  const rows = month("2026-12", { hours: [{ workerId: "w1", date: at("2026-12", 21), hours: 9, departmentCode: "UPHOLSTERY" }] });
  assert.equal((await figure(rows, "2026-12", [{ dept: "FAB_SEW" }])).uncountedMinutes, 0);
});

test("months before December 2026 keep their figure, and today counts before the clock-out", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T03:00:00Z") });
  const old = await figure(month("2026-11"), "2026-11");
  assert.deepEqual([Math.round(old.pct * 10) / 10, old.uncountedMinutes], [100.9, 0]);
  assert.equal((await figure(month("2026-12"), "2026-12")).uncountedMinutes, 0);
  // 00:30 in Malaysia on the 22nd is still the 21st in UTC.
  t.mock.timers.setTime(Date.parse("2026-12-21T16:30:00Z"));
  assert.equal(countsForEfficiency("2026-12-21", new Set()), false);
});
