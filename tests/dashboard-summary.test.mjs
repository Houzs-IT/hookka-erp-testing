// D-1: the shell and "Today's problems" read a few numbers worked out on the
// server, not four sections of the feed. Invented data.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildDashboardSummary } from "../src/api/lib/dashboard-summary.ts";
import { pickFeedSections } from "../src/api/lib/dashboard-feed-sections.ts";

const clock = (employeeId, date, clockIn = "08:00") => ({ employeeId, date, clockIn, clockOut: null });
const order = (currentDept, stagesDone, risk = "critical") => ({ currentDept, stagesDone, stagesTotal: 4, risk });
const worker = (id, name, countsToHeadcount = true) => ({ id, name, countsToHeadcount });
const feed = () => ({
  success: true,
  meta: { months: ["2030-01"] },
  sales: {
    byDay: [{ date: "2030-01-04" }, { date: "2030-01-09" }, { date: "2030-01-02" }],
    overdueSets: { totalSets: 7, totalOrders: 3, customers: [{ customerName: "Test Shop A", overdueSets: 5 }, { customerName: "Test Shop B", overdueSets: 2 }] },
  },
  production: { orders: [order("SEWING", 1), order("SEWING", 2), order("PACKING", 3), order(null, 4), order("SEWING", 1, "ok")] },
  service: { cases: [{ daysOverdue: 2 }, { daysOverdue: 0 }, { daysOverdue: 9 }] },
  employee: {
    workers: [worker("a", "Worker A"), worker("b", "Worker B"), worker("c", "Worker C"), worker("login", "Login only"), worker("left", "Left", false)],
    attendance: [clock("a", "2030-01-08"), clock("b", "2030-01-08"), clock("c", "2030-01-07"), clock("left", "2030-01-07"), clock("c", "2030-01-09", null)],
    performance: { byDay: [
      { date: "2030-01-07", workers: [{ workerId: "a", workingMinutes: 60, productionMinutes: 60 }] },
      { date: "2030-01-08", workers: [
        { workerId: "a", workingMinutes: 100, productionMinutes: 50 }, { workerId: "b", workingMinutes: 100, productionMinutes: 120 },
        { workerId: "c", workingMinutes: 30, productionMinutes: 0 }] },
      { date: "2030-01-09", workers: [{ workerId: "a", workingMinutes: 0, productionMinutes: 5 }] },
    ] },
  },
});

test("the summary carries exactly the counts the tiles showed", () => {
  assert.deepEqual(buildDashboardSummary(feed()), {
    latestDay: "2030-01-09",
    overdueOrders: { live: 3, finished: 1, worstDept: "SEWING", worstCount: 2 },
    overdueSets: { totalSets: 7, totalOrders: 3, worst: { customerName: "Test Shop A", sets: 5 } },
    // Not in: ever clocked in, still counted, no clock on the newest day anybody clocked in.
    absent: { day: "2030-01-08", count: 1, roster: 3, names: ["Worker C"] },
    // Newest day with working minutes; under 75% counts from one hour worked.
    efficiency: { day: "2030-01-08", workingMinutes: 230, productionMinutes: 170, low: 1 },
    serviceOverdue: 2,
  });
});

test("a section the person may not see gives nothing, not a zero", () => {
  const none = { latestDay: "", overdueOrders: null, overdueSets: null, absent: null, efficiency: null, serviceOverdue: null };
  assert.deepEqual(buildDashboardSummary({ sales: null, production: null, service: null, employee: null }), none);
  assert.deepEqual(buildDashboardSummary({}), none);
});

test("?sections=summary answers the summary beside the envelope; nobody else gets it", () => {
  const cut = pickFeedSections(feed(), "summary");
  assert.deepEqual(Object.keys(cut).sort(), ["meta", "success", "summary"]);
  assert.equal(cut.summary.latestDay, "2030-01-09");
  assert.equal("summary" in pickFeedSections(feed(), "sales"), false);
  assert.equal("summary" in pickFeedSections(feed(), undefined), false);
});

test("the summary is cut from the feed after the role and customer rules, not from the stored one", () => {
  const route = readFileSync(new URL("../src/api/routes/dashboard-prototype.ts", import.meta.url), "utf8");
  assert.equal(route.split("pickFeedSections(").length - 1, 1);
  assert.ok(route.indexOf("pickFeedSections(") > route.lastIndexOf("insufficient permission"), "redaction comes first");
});

test("hours keyed ahead do not move the efficiency tile past today", () => {
  const at = (date) => ({ date, workers: [{ workerId: "a", workingMinutes: 60, productionMinutes: 60 }] });
  const feed = { employee: { workers: [], attendance: [], performance: { byDay: [at("2020-01-02"), at("2099-01-02")] } } };
  assert.equal(buildDashboardSummary(feed).efficiency.day, "2020-01-02");
});
