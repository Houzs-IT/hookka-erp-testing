// m-planning.test.mjs — the rules behind the PHONE Planning v2 screens
// (src/pages/m/lib/planning-*.ts). Capacity, Loading and Tracker are ports of
// desktop code (src/pages/planning/index.tsx), so each block asserts the phone
// answer on a hand-computed fixture AND that the desktop source still says the
// same thing. The schedule blocks pin the safe production-order matching.
// Batch 5 (main): the rolling capacity window is 12 working days (= the
// dashboard's CAPACITY_WORKING_DAYS, owner 2026-11-12; desktop Planning still
// uses 7) and every default "now" is the Malaysia wall clock (nowMY).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  recentWorkingDays, upcomingWorkingDays, countWorkingDays, scopeRange, buildCapacity, buildLoading,
  dailyCapacityOf, pressureBand, loadingLevel, hoursLabel, ROLLING_WINDOW_DAYS, LOADING_PAST_DAYS, LOADING_FUTURE_DAYS, nowMY,
} from "../src/pages/m/lib/planning-capacity.ts";
import {
  parseSchedule, SCHEDULE_DEPT_BY_CODE, SCHEDULE_DEPTS, jobsOnDay, groupByLane, summarize, buildOrderIndex, resolveJob,
  lineLabelOf, soOfLabel, scopeTokens, mondayOf, addDays, weekDays, isCustomerDdOverdue, commonValue, shortDate, todayLocal,
} from "../src/pages/m/lib/planning-schedule.ts";
import { targetState, isLate, segments, progressOf, filterTracker, matchesSearch, deptLabel } from "../src/pages/m/lib/planning-tracker.ts";
import { buildLeadView } from "../src/pages/m/lib/planning-leadtimes.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const DESKTOP = read("src/pages/planning/index.tsx");
const API_SCHEDULE = read("src/api/routes/planning-schedule.ts");

// Wed 2026-10-28, 10:00 local.
const NOW = new Date(2026, 9, 28, 10, 0, 0);
const none = new Set();

// ── Desktop still says what the port says ───────────────────────────────────
test("desktop constants and filters the port copies are unchanged", () => {
  // The rolling window deliberately differs from desktop (see the capacity-window test below).
  assert.match(DESKTOP, /const LOADING_CHART_PAST_DAYS = 14;/);
  assert.match(DESKTOP, /const LOADING_CHART_FUTURE_DAYS = 21;/);
  assert.equal(LOADING_PAST_DAYS, 14);
  assert.equal(LOADING_FUTURE_DAYS, 21);
  // Working day = not Sunday, not a public holiday; recent window starts YESTERDAY.
  assert.match(DESKTOP, /cursor\.setDate\(cursor\.getDate\(\) - 1\); \/\/ exclude today/);
  assert.match(DESKTOP, /cursor\.getDay\(\) !== 0 && !holidays\.has\(iso\)/);
  // Rolling capacity = completed/transferred minutes in the window / N.
  assert.match(DESKTOP, /Math\.round\(windowTotalMinutes \/ ROLLING_WINDOW_DAYS\)/);
  assert.match(DESKTOP, /jc\.status !== "COMPLETED" && jc\.status !== "TRANSFERRED"\) continue;\s+if \(!jc\.completedDate\) continue;/);
  // Scope load = active job cards due on/before the scope end, IN_PROGRESS / PENDING orders only.
  assert.match(DESKTOP, /jc\.dueDate && jc\.dueDate <= scopeTo/);
  assert.match(DESKTOP, /order\.status !== "IN_PROGRESS" && order\.status !== "PENDING"\) continue;/);
  // Pressure bands and loading levels.
  assert.match(DESKTOP, /if \(pct > 90\) return \{ bar: "bg-\[#9A3A2D\]"/);
  assert.match(DESKTOP, /if \(pct >= 70\) return \{ bar: "bg-\[#9C6F1E\]"/);
  assert.match(DESKTOP, /if \(utilization > 100\) level = "critical";\s+else if \(utilization > 90\) level = "high";\s+else if \(utilization > 70\) level = "medium";/);
  // Late = not completed and Target End before today (local midnight diff).
  assert.match(DESKTOP, /if \(diffDays < 0\) \{\s+return \{ label: `\$\{Math\.abs\(diffDays\)\}d overdue`/);
});

// ── Capacity window: one constant, equal to the dashboard's ─────────────────
test("capacity window: mobile ROLLING_WINDOW_DAYS = dashboard CAPACITY_WORKING_DAYS = 12", () => {
  const dash = read("src/api/routes/dashboard-overview.ts").match(/const CAPACITY_WORKING_DAYS = (\d+);/);
  assert.ok(dash, "dashboard-overview.ts still declares CAPACITY_WORKING_DAYS");
  assert.equal(ROLLING_WINDOW_DAYS, Number(dash[1]));
  assert.equal(ROLLING_WINDOW_DAYS, 12);
  const LIB = read("src/pages/m/lib/planning-capacity.ts");
  assert.match(LIB, /export const ROLLING_WINDOW_DAYS = 12;/);
  assert.match(LIB, /recentWorkingDays\(ROLLING_WINDOW_DAYS, holidays, now\)/);
  assert.match(LIB, /Math\.round\(total \/ ROLLING_WINDOW_DAYS\)/);
  // Labels derive from the constant; no hard-coded window copy left.
  for (const f of ["CapacityTab.tsx", "LoadingSheet.tsx"]) {
    const src = read(`src/pages/m/screens/planning/${f}`);
    assert.ok(!/14-day|14 working|12-day avg"|12 working days"/.test(src), `${f} has a hard-coded window label`);
    assert.match(src, /ROLLING_WINDOW_DAYS/, `${f} derives the label from ROLLING_WINDOW_DAYS`);
  }
  assert.match(read("src/pages/m/screens/planning/CapacityTab.tsx"), /sub: `\$\{ROLLING_WINDOW_DAYS\}-day avg`/);
  // Same "12-day avg" wording as phone Home.
  assert.match(read("src/pages/m/screens/Home.tsx"), /"12-day avg"/);
});

test("Malaysia time: every default 'now' is nowMY()", () => {
  const LIBS = ["planning-capacity.ts", "planning-schedule.ts", "planning-tracker.ts"].map((f) => read(`src/pages/m/lib/${f}`));
  for (const src of LIBS) {
    assert.ok(!/now: Date = new Date\(\)/.test(src), "no device-clock default");
    assert.ok(!/toISOString\(\)\.slice\(0, ?10\)/.test(src), "no UTC today");
  }
  assert.match(read("src/pages/m/screens/planning/ScheduleTab.tsx"), /function initialDay\(now: Date = nowMY\(\)\)/);
  // nowMY reads the MY wall clock: 2026-11-30 19:00 UTC is 1 Dec 03:00 in Malaysia.
  const realNow = Date.now;
  try {
    Date.now = () => Date.UTC(2026, 10, 30, 19, 0, 0);
    const n = nowMY();
    assert.deepEqual([n.getFullYear(), n.getMonth(), n.getDate(), n.getHours()], [2026, 11, 1, 3]);
    assert.equal(todayLocal(), "2026-12-01");
    assert.equal(isCustomerDdOverdue("2026-11-30"), true, "the UTC date would still say 30 Nov");
    assert.deepEqual(targetState({ status: "IN_PROGRESS", targetEndDate: "2026-11-30" }), { kind: "late", days: 1 });
    assert.deepEqual(targetState({ status: "IN_PROGRESS", targetEndDate: "2026-12-01T00:00:00.000Z" }), { kind: "left", days: 0 });
    // Window: yesterday (MY) = Mon 30 Nov is the last capacity day.
    assert.equal(recentWorkingDays(1, none).at(-1), "2026-11-30");
  } finally {
    Date.now = realNow;
  }
});

test("touch targets >= 44px and tablet grids", () => {
  const SCHED = read("src/pages/m/screens/planning/ScheduleTab.tsx");
  assert.match(SCHED, /style=\{\{ height: 44, padding: 0, border: "none", background: "none"[^}]*\}\}\s*>\s*<span[^>]*>Today<\/span>/);
  assert.match(SCHED, /aria-label=\{label\}\s+style=\{\{ width: 44, height: 44, flex: "none"/, "week chevrons");
  assert.match(SCHED, /flex: "none", height: 44, display: "inline-flex"/, "Unscheduled button");
  assert.match(read("src/pages/m/screens/planning/TrackerTab.tsx"), /aria-label="Clear search" style=\{\{ width: 44, height: 44/);
  assert.match(read("src/pages/m/screens/planning/CapacityTab.tsx"), /width: 44, height: 44, marginTop: -4/);
  for (const f of ["ScheduleTab.tsx", "CapacityTab.tsx", "TrackerTab.tsx"]) {
    assert.match(read(`src/pages/m/screens/planning/${f}`), /<ResponsiveGrid maxColumns=\{gridMaxColumns\}/, f);
  }
});

test("restricted states: navGate /planning and production-orders:read", () => {
  const SCREEN = read("src/pages/m/screens/planning/PlanningScreen.tsx");
  assert.match(SCREEN, /isNavAllowed\("\/planning"\)/);
  assert.match(SCREEN, /if \(!navAllowed\) \{/);
  assert.match(read("src/pages/m/screens/planning/CapacityTab.tsx"), /if \(!canReadProposals\) \{\s+return \(\s+<div[^>]*>\s+<NoAccessState/);
  assert.match(read("src/pages/m/screens/planning/TrackerTab.tsx"), /if \(!canRead\) \{\s+return \(\s+<div[^>]*>\s+<NoAccessState/);
});

test("Planning still couples to the Delivery kit names it imports", () => {
  const TOK = read("src/pages/m/screens/delivery/ui-tokens.ts");
  for (const name of ["DL", "sem", "SHADOW_MENU", "SHADOW_SECTION", "SHADOW_FIELD", "INPUT"]) {
    assert.match(TOK, new RegExp(`export (const|function) ${name}\\b`), name);
  }
  assert.match(read("src/pages/m/screens/delivery/ui-hooks.tsx"), /export function useMobileToast\b/);
});

// ── Working days & scopes ───────────────────────────────────────────────────
test("recentWorkingDays ends yesterday, skips Sundays and holidays", () => {
  const d = recentWorkingDays(14, none, NOW);
  assert.equal(d.length, 14);
  assert.equal(d[d.length - 1], "2026-10-27");
  assert.ok(!d.includes("2026-10-25"), "Sunday skipped");
  assert.equal(d[0], "2026-10-12");
  const h = recentWorkingDays(14, new Set(["2026-10-27"]), NOW);
  assert.equal(h[h.length - 1], "2026-10-26");
  assert.ok(!h.includes("2026-10-27"));
});

test("upcomingWorkingDays starts today and skips Sunday", () => {
  const d = upcomingWorkingDays(5, none, NOW);
  assert.deepEqual(d, ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-02"]);
});

test("scopeRange: today / Mon-Sat week / calendar month, holidays removed from the count", () => {
  assert.deepEqual(scopeRange("today", none, NOW), { from: "2026-10-28", to: "2026-10-28", workingDays: 1, label: "Today" });
  const w = scopeRange("week", none, NOW);
  assert.equal(w.from, "2026-10-26");
  assert.equal(w.to, "2026-10-31");
  assert.equal(w.workingDays, 6);
  assert.equal(scopeRange("week", new Set(["2026-10-29"]), NOW).workingDays, 5);
  const m = scopeRange("month", none, NOW);
  assert.equal(m.from, "2026-10-01");
  assert.equal(m.to, "2026-10-31");
  assert.equal(m.workingDays, 27); // 31 days - 4 Sundays (4, 11, 18, 25)
  assert.equal(countWorkingDays(new Date(2026, 9, 26), new Date(2026, 9, 31), none), 6);
});

// ── Capacity fixture ────────────────────────────────────────────────────────
// FRAMING: 12 working days ending 2026-10-27 (10-14 .. 10-27). Completed minutes in the window:
//   2026-10-27: 639 (est 639, qty 1)  +  2026-10-20: 560 (actual 280 x qty 2)  +  1 transferred  => 1200 / 12 = 100 / day.
// Active: SOFA 2 cards (est 100 x qty 3 = 300 due 10-26 OVERDUE; est 200 due 10-28),
//         BEDFRAME 1 card (est 150 due 11-05). Order on hold is ignored.
const jc = (departmentCode, status, extra = {}) => ({ departmentCode, status, ...extra });
const ORDERS = [
  { id: "p1", poNo: "SO-1-01", itemCategory: "SOFA", status: "IN_PROGRESS", jobCards: [
    jc("FRAMING", "COMPLETED", { completedDate: "2026-10-27", estMinutes: 639, wipQty: 1 }),
    jc("FRAMING", "COMPLETED", { completedDate: "2026-10-20", estMinutes: 999, actualMinutes: 280, wipQty: 2 }),
    jc("FRAMING", "WAITING", { dueDate: "2026-10-26", estMinutes: 100, wipQty: 3 }),
    jc("FRAMING", "WAITING", { dueDate: "2026-10-28", estMinutes: 200, wipQty: 1 }),
    jc("FRAMING", "COMPLETED", { completedDate: "2026-09-01", estMinutes: 5000 }), // outside the window
  ] },
  { id: "p2", poNo: "SO-2-01", itemCategory: "BEDFRAME", status: "PENDING", jobCards: [
    jc("FRAMING", "WAITING", { dueDate: "2026-11-05", estMinutes: 150, wipQty: 1 }),
    jc("FRAMING", "TRANSFERRED", { completedDate: "2026-10-27", estMinutes: 1, wipQty: 1 }), // counts as done: +1 min
  ] },
  { id: "p3", poNo: "SO-3-01", itemCategory: "SOFA", status: "ON_HOLD", jobCards: [
    jc("FRAMING", "WAITING", { dueDate: "2026-10-01", estMinutes: 7777, wipQty: 1 }),
  ] },
  { id: "p4", poNo: "SO-4-01", itemCategory: "ACCESSORY", status: "IN_PROGRESS", jobCards: [
    jc("FRAMING", "WAITING", { dueDate: "2026-10-01", estMinutes: 4444, wipQty: 1 }), // not SOFA/BEDFRAME
  ] },
  { id: "p5", poNo: "SO-5-01", itemCategory: "SOFA", status: "IN_PROGRESS", jobCards: [
    jc("FAB_CUT", "WAITING", { dueDate: "2026-10-27", estMinutes: 90, wipQty: 6 }), // FAB_CUT: per-set total, NOT x wipQty
  ] },
];

test("dailyCapacityOf = completed + transferred minutes in the window / 12 (actual wins, x wipQty)", () => {
  // 639 + 280*2 + 1 = 1200 -> /12 = 100
  assert.equal(dailyCapacityOf(ORDERS, "FRAMING", none, NOW), 100);
  assert.equal(dailyCapacityOf(ORDERS, "PACKING", none, NOW), 0);
});

test("buildCapacity: backlog, scope load, pressure and overdue for a department", () => {
  const today = buildCapacity(ORDERS, "today", none, NOW);
  const f = today.depts.find((d) => d.code === "FRAMING");
  assert.equal(f.dailyCapacity, 100);
  assert.equal(f.sofaBacklog, 100 * 3 + 200); // 500
  assert.equal(f.bfBacklog, 150);
  assert.equal(f.totalBacklog, 650);
  assert.equal(f.totalBacklogDays, 6.5);
  // Today scope: due <= 2026-10-28 => both sofa cards (overdue included) = 500; scope capacity 100 x 1.
  assert.equal(f.totalScopeLoad, 500);
  assert.equal(f.scopeCapacity, 100);
  assert.equal(f.totalScopeUtilization, 500);
  assert.equal(f.jobsInScope, 2);
  assert.equal(f.overdueCount, 1); // only the 10-26 card; hold + accessory ignored
  // Week scope: 6 working days -> capacity 600, load still 500 (11-05 is later).
  const week = buildCapacity(ORDERS, "week", none, NOW);
  const fw = week.depts.find((d) => d.code === "FRAMING");
  assert.equal(fw.scopeCapacity, 600);
  assert.equal(fw.totalScopeUtilization, Math.round((500 / 600) * 100));
  assert.equal(pressureBand(fw.totalScopeUtilization), "busy");
  // Month scope includes the 11-05 card? No: month ends 10-31.
  const month = buildCapacity(ORDERS, "month", none, NOW);
  assert.equal(month.depts.find((d) => d.code === "FRAMING").totalScopeLoad, 500);
  // FAB_CUT cards are per-set totals: 90, not 90 x 6.
  assert.equal(today.depts.find((d) => d.code === "FAB_CUT").sofaBacklog, 90);
});

test("buildCapacity totals and split", () => {
  const s = buildCapacity(ORDERS, "week", none, NOW);
  assert.equal(s.totalCapacity, 100); // only FRAMING has completions
  assert.equal(s.totalScopeCapacity, 600);
  assert.equal(s.totalScopeLoad, 500 + 90);
  assert.equal(s.sofaScopeUtilization, Math.round(((500 + 90) / 600) * 100));
  assert.equal(s.bfScopeUtilization, 0);
});

test("pressure bands and loading levels use the desktop thresholds", () => {
  assert.equal(pressureBand(91), "high");
  assert.equal(pressureBand(90), "busy");
  assert.equal(pressureBand(70), "busy");
  assert.equal(pressureBand(69), "normal");
  assert.equal(loadingLevel(101), "critical");
  assert.equal(loadingLevel(100), "high");
  assert.equal(loadingLevel(91), "high");
  assert.equal(loadingLevel(90), "medium");
  assert.equal(loadingLevel(71), "medium");
  assert.equal(loadingLevel(70), "low");
});

test("buildLoading: 14 past + 21 future working days, category share, job drilldown", () => {
  const all = buildLoading(ORDERS, "FRAMING", "ALL", none, NOW);
  assert.equal(all.past.length, 14);
  assert.equal(all.future.length, 21);
  assert.equal(all.future[0].date, "2026-10-28"); // today is the first PLAN day
  assert.equal(all.past[all.past.length - 1].date, "2026-10-27");
  assert.equal(all.dailyCapacityMinutes, 100);
  const last = all.past[all.past.length - 1];
  assert.equal(last.minutes, 640); // 639 completed + 1 transferred on 10-27
  assert.equal(last.utilization, 640);
  assert.equal(all.future[0].minutes, 200);
  assert.equal(all.future[0].jobs.length, 1);
  assert.equal(all.future[0].jobs[0].orderId, "p1");
  // The 10-26 overdue card is before today: not on a plan bar. 11-05 is inside the 21-day window.
  const nov5 = all.future.find((d) => d.date === "2026-11-05");
  assert.equal(nov5.minutes, 150);
  // Category share: past mix (14-day chart window) is sofa 639 + 560 = 1199, bedframe 1 => bedframe share 1/1200.
  const bf = buildLoading(ORDERS, "FRAMING", "BEDFRAME", none, NOW);
  assert.ok(Math.abs(bf.dailyCapacityMinutes - 100 * (1 / 1200)) < 1e-9);
  assert.equal(bf.future.find((d) => d.date === "2026-11-05").jobs.length, 1);
  assert.equal(bf.future[0].minutes, 0); // the sofa card is filtered out
  // No capacity -> no percentages (desktop guard), not a division blow-up.
  const none2 = buildLoading(ORDERS, "PACKING", "ALL", none, NOW);
  assert.equal(none2.dailyCapacityMinutes, 0);
  assert.ok(none2.future.every((d) => d.utilization === 0));
});

test("hoursLabel", () => {
  assert.equal(hoursLabel(0), "0h");
  assert.equal(hoursLabel(450), "7.5h");
  assert.equal(hoursLabel(660), "11h");
});

// ── Master Tracker ──────────────────────────────────────────────────────────
test("tracker: Late = not completed and Target End before today; labels follow the desktop", () => {
  assert.deepEqual(targetState({ status: "IN_PROGRESS", targetEndDate: "2026-10-27" }, NOW), { kind: "late", days: 1 });
  assert.deepEqual(targetState({ status: "IN_PROGRESS", targetEndDate: "2026-10-28" }, NOW), { kind: "left", days: 0 });
  assert.deepEqual(targetState({ status: "PENDING", targetEndDate: "2026-11-02" }, NOW), { kind: "left", days: 5 });
  assert.deepEqual(targetState({ status: "COMPLETED", targetEndDate: "2020-01-01" }, NOW), { kind: "done" });
  assert.deepEqual(targetState({ status: "PENDING", targetEndDate: "" }, NOW), { kind: "none" });
  assert.equal(isLate({ status: "IN_PROGRESS", targetEndDate: "2026-10-27", jobCards: [] }, NOW), true);
});

const T = (id, over) => ({ id, poNo: id, itemCategory: "SOFA", status: "IN_PROGRESS", targetEndDate: "2026-11-01", jobCards: [], customerName: "Acme", productName: "Aspen", ...over });
test("tracker: search, chips and Target End sort", () => {
  const list = [
    T("PO-3", { targetEndDate: "2026-11-09", itemCategory: "BEDFRAME", customerName: "Beta" }),
    T("PO-1", { targetEndDate: "2026-10-20" }),
    T("PO-2", { targetEndDate: "2026-10-30", salesOrderNo: "SO-77", productCode: "ASP-3S" }),
  ];
  assert.deepEqual(filterTracker(list, "", "ALL", NOW).map((o) => o.id), ["PO-1", "PO-2", "PO-3"]);
  assert.deepEqual(filterTracker(list, "", "BEDFRAME", NOW).map((o) => o.id), ["PO-3"]);
  assert.deepEqual(filterTracker(list, "", "LATE", NOW).map((o) => o.id), ["PO-1"]);
  assert.deepEqual(filterTracker(list, "so-77", "ALL", NOW).map((o) => o.id), ["PO-2"]);
  assert.deepEqual(filterTracker(list, "asp-3s", "ALL", NOW).map((o) => o.id), ["PO-2"]);
  assert.deepEqual(filterTracker(list, "beta", "ALL", NOW).map((o) => o.id), ["PO-3"]);
  assert.equal(matchesSearch(list[0], "   "), true);
});

test("tracker: department progress follows the desktop cell rules", () => {
  const o = T("PO-9", { currentDepartment: "WOOD_CUT", jobCards: [
    jc("FAB_CUT", "COMPLETED"), jc("FAB_SEW", "TRANSFERRED"), jc("WOOD_CUT", "IN_PROGRESS"), jc("PACKING", "WAITING"),
  ] });
  const s = Object.fromEntries(segments(o).map((x) => [x.code, x.state]));
  assert.equal(s.FAB_CUT, "done");
  assert.equal(s.FAB_SEW, "done");
  assert.equal(s.WOOD_CUT, "current");
  assert.equal(s.PACKING, "pending");
  assert.equal(s.FIBRE, "none");
  assert.deepEqual(progressOf(o), { done: 2, total: 4 });
  assert.equal(deptLabel(o), "Wood Cut");
  assert.equal(deptLabel({ ...o, status: "COMPLETED" }), "Done");
});

// ── Schedule parsing ────────────────────────────────────────────────────────
const SEP = (d, n = 15) => { const r = Array(n).fill(""); r[0] = `${d}  Tue   (Day 1)`; return r; };
const CUT_HEADER = Array(15).fill("h");
const CUT_ROW = (arrow, lane, cut, soPo, customer, label, fabric, sets, cdd) =>
  [arrow, lane, cut, "cfg", "Q", soPo, customer, label, fabric, sets, 2, cdd, "", "", "—"];

test("schedule: day = scheduler separator; rows before the first separator are Unscheduled", () => {
  const snap = { generatedAt: "x", department: "Fabric Cutting", sheets: { "Cut Calendar": [
    CUT_HEADER,
    CUT_ROW("", "Sofa", "B9", "SO-1-01", "Acme", "Seat", "VLV", 2, "2026-10-01"),
    SEP("2026-10-29"),
    CUT_ROW("", "Bedframe", "B1", "SO-2-03", "Beta", "Headboard", "KN", 1, "2026-12-01"),
    CUT_ROW("", "", "", "SO-2-04", "Beta", "Rail", "KN", 3, ""),
    SEP("2026-10-30"),
    CUT_ROW("", "Sofa", "C1", "SO-3-01", "Gamma", "Arm", "LN", 1, ""),
  ] } };
  const cfg = SCHEDULE_DEPT_BY_CODE.FAB_CUT;
  const jobs = parseSchedule(snap, cfg);
  assert.equal(jobs.length, 4);
  assert.equal(jobs[0].day, null);
  assert.equal(jobs[1].day, "2026-10-29");
  assert.equal(jobs[2].lane, "BEDFRAME", "lane carries to the next row of the same cut");
  assert.equal(jobs[2].groupKey, "B1");
  assert.equal(jobs[2].soKey, "SO-2");
  assert.equal(jobs[2].soPo, "SO-2-04");
  assert.equal(jobs[3].day, "2026-10-30");
  assert.equal(jobsOnDay(jobs, "UNSCHED").length, 1);
  assert.equal(jobsOnDay(jobs, "2026-10-29").length, 2);
  assert.equal(jobs[1].cdd, "2026-12-01");
  assert.equal(jobs[2].cdd, null);
  const lanes = groupByLane(jobsOnDay(jobs, "2026-10-29"));
  assert.deepEqual(lanes.map((g) => g.label), ["Bedframe"]);
  assert.equal(summarize(jobsOnDay(jobs, "2026-10-29"), cfg), "2 orders · 4 set");
});

test("schedule: SO-level departments carry SO / customer / lane from the first row of the unit", () => {
  const cfg = SCHEDULE_DEPT_BY_CODE.FRAMING;
  const row = (lane, so, models, label, pcs, mins, customer, cdd) => ["", lane, so, models, label, pcs, mins, 1, "-", "-", customer, cdd, "", ""];
  const snap = { sheets: { "Framing Calendar": [
    Array(14).fill("h"),
    SEP("2026-11-02", 14),
    row("Sofa", "SO-9", "Aspen", "Frame A", 2, 120, "Acme", "2026-11-20"),
    row("", "", "", "Frame B", 1, 60, "", "2026-11-20"),
  ] } };
  const jobs = parseSchedule(snap, cfg);
  assert.equal(jobs.length, 2);
  assert.deepEqual([jobs[1].soKey, jobs[1].lane, jobs[1].customer], ["SO-9", "SOFA", "Acme"]);
  assert.equal(summarize(jobs, cfg), "2 items · 3 pc · 180 min");
});

test("schedule: Foam Cutting and Fibre have no schedule on the server, and the screens say so", () => {
  for (const code of ["FOAM_CUTTING", "FIBRE"]) {
    const cfg = SCHEDULE_DEPT_BY_CODE[code];
    assert.equal(cfg.slug, null);
    assert.deepEqual(parseSchedule(null, cfg), []);
  }
  // The API has no such slug, so neither the phone nor the desktop page asks for it.
  assert.ok(!/"foam-cutting"|\bfibre:/.test(API_SCHEDULE.slice(API_SCHEDULE.indexOf("DEPT_SLUGS"), API_SCHEDULE.indexOf("DEPT_SLUGS") + 400)));
  // Every other department maps to a slug the API knows.
  for (const d of SCHEDULE_DEPTS.filter((x) => x.slug)) {
    assert.ok(API_SCHEDULE.includes(`"${d.slug}"`) || API_SCHEDULE.includes(`${d.slug}:`), d.slug);
  }
});

test("schedule: sheet layouts match the engine rows (header counts)", () => {
  const CHAIN = read("src/api/lib/planning-chain.ts");
  assert.match(CHAIN, /"Sew Calendar": calRows/);
  assert.match(CHAIN, /"Wood Cut Calendar": calRows/);
  assert.match(CHAIN, /"Framing Calendar": calRows/);
  assert.match(CHAIN, /"Foam Calendar": calRows/);
  assert.match(CHAIN, /"Uph Calendar": calRows/);
  assert.match(CHAIN, /"Pack Calendar": calRows/);
  assert.match(CHAIN, /"Webbing Calendar": calRows/);
});

// ── Safe order matching ─────────────────────────────────────────────────────
const O = (id, so, lineNo, cat, jcs, extra = {}) => ({ id, poNo: `${so}-${String(lineNo).padStart(2, "0")}`, companySOId: so, lineNo, itemCategory: cat, status: "IN_PROGRESS", jobCards: jcs, customerName: "Acme", customerDeliveryDate: "2026-12-01", ...extra });

test("lineLabelOf mirrors the API's soPoOf", () => {
  assert.equal(lineLabelOf({ id: "a", poNo: "PO-5", companySOId: "SO-1", lineNo: 3 }), "SO-1-03");
  assert.equal(lineLabelOf({ id: "a", poNo: "PO-5", companySOId: "", lineNo: 3 }), "PO-5");
  assert.match(API_SCHEDULE, /const line = r\.lineNo != null \? `-\$\{String\(r\.lineNo\)\.padStart\(2, "0"\)\}` : "";/);
  assert.equal(soOfLabel("SO-2610-012-01"), "SO-2610-012");
});

test("resolveJob: per-line labels need exactly one order", () => {
  const orders = [O("a", "SO-1", 1, "SOFA", []), O("b", "SO-1", 2, "SOFA", [])];
  const idx = buildOrderIndex(orders);
  const job = (soPo) => ({ id: "j", dept: "FAB_CUT", day: null, lane: "SOFA", groupKey: "B1", soKey: soOfLabel(soPo), soPo, label: "Seat", model: "", customer: "", fabric: "", qty: 1, mins: null, cdd: null });
  assert.equal(resolveJob(job("SO-1-02"), idx).order.id, "b");
  assert.equal(resolveJob(job("SO-1-09"), idx).order, null);
  // Two orders claiming the same label -> ambiguous -> null.
  const dup = buildOrderIndex([O("a", "SO-1", 1, "SOFA", []), O("c", "SO-1", 1, "SOFA", [])]);
  assert.equal(resolveJob(job("SO-1-01"), dup).order, null);
});

test("resolveJob: SO-level rows open an order only when SO + lane + dept (+ WIP label) leave one", () => {
  const w = (label, due) => jc("FRAMING", "WAITING", { wipLabel: label, dueDate: due });
  const job = (label, lane = "SOFA") => ({ id: "j", dept: "FRAMING", day: "2026-11-02", lane, groupKey: "SO-9", soKey: "SO-9", soPo: "", label, model: "", customer: "", fabric: "", qty: 1, mins: 60, cdd: null });
  // One sofa order waiting in Framing -> unambiguous.
  let idx = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [w("Frame A", "2026-10-30")]), O("b", "SO-9", 2, "BEDFRAME", [w("Frame A", "2026-10-30")])]);
  let r = resolveJob(job("Frame A"), idx);
  assert.equal(r.order.id, "a");
  assert.equal(r.jobCard.dueDate, "2026-10-30");
  assert.equal(resolveJob(job("Frame A", "BEDFRAME"), idx).order.id, "b");
  // Two sofa orders, different WIP labels -> the label settles it.
  idx = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [w("Frame A", "2026-10-30")]), O("b", "SO-9", 2, "SOFA", [w("Frame B", "2026-10-31")])]);
  assert.equal(resolveJob(job("Frame B"), idx).order.id, "b");
  // Two sofa orders, same label -> ambiguous, never a guess.
  idx = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [w("Frame A", "2026-10-30")]), O("b", "SO-9", 2, "SOFA", [w("Frame A", "2026-10-31")])]);
  r = resolveJob(job("Frame A"), idx);
  assert.equal(r.order, null);
  assert.equal(r.soOrders.length, 2, "SO-level facts stay available");
  // No order waiting in this department -> none.
  idx = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [jc("PACKING", "WAITING")])]);
  assert.equal(resolveJob(job("Frame A"), idx).order, null);
  // Unknown SO -> none.
  assert.equal(resolveJob({ ...job("x"), soKey: "SO-0" }, idx).order, null);
});

test("resolveJob: dept due date only when the department job card is unambiguous", () => {
  const w = (label, due) => jc("FRAMING", "WAITING", { wipLabel: label, dueDate: due });
  const job = { id: "j", dept: "FRAMING", day: null, lane: "SOFA", groupKey: "SO-9", soKey: "SO-9", soPo: "", label: "", model: "", customer: "", fabric: "", qty: 1, mins: null, cdd: null };
  const same = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [w("A", "2026-10-30"), w("B", "2026-10-30")])]);
  assert.equal(resolveJob(job, same).jobCard.dueDate, "2026-10-30");
  const diff = buildOrderIndex([O("a", "SO-9", 1, "SOFA", [w("A", "2026-10-30"), w("B", "2026-10-31")])]);
  assert.equal(resolveJob(job, diff).order.id, "a");
  assert.equal(resolveJob(job, diff).jobCard, null);
});

test("commonValue / scopeTokens / dates / customer DD overdue", () => {
  assert.equal(commonValue([{ customerDeliveryDate: "d1" }, { customerDeliveryDate: "d1" }], (o) => o.customerDeliveryDate), "d1");
  assert.equal(commonValue([{ customerDeliveryDate: "d1" }, { customerDeliveryDate: "d2" }], (o) => o.customerDeliveryDate), "");
  const jobs = [{ soKey: "SO-1", soPo: "" }, { soKey: "", soPo: "SO-2-03" }, { soKey: "SO-1", soPo: "" }];
  assert.deepEqual(scopeTokens(jobs), ["SO-1", "SO-2"]);
  assert.equal(mondayOf("2026-10-29"), "2026-10-26");
  assert.equal(mondayOf("2026-11-01"), "2026-10-26", "Sunday belongs to the week before");
  assert.deepEqual(weekDays("2026-10-26"), ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"]);
  assert.equal(addDays("2026-10-31", 2), "2026-11-02");
  assert.equal(shortDate("2026-10-29"), "29 Oct");
  assert.equal(shortDate(""), "—");
  // Desktop isOverdueDate compares with the Malaysia date; mobile uses the same day (nowMY).
  assert.match(read("src/pages/planning/dept/_DepartmentSchedulePage.tsx"), /const todayISO = todayYmdMY\(\);/);
  assert.equal(isCustomerDdOverdue("2026-10-01", NOW), true);
  assert.equal(isCustomerDdOverdue("2026-10-28", NOW), false);
  assert.equal(isCustomerDdOverdue("2026-10-27", NOW), true);
  assert.equal(isCustomerDdOverdue("", NOW), false);
});

// ── Lead times view ─────────────────────────────────────────────────────────
test("lead times: rows, longest lead, buffer, pending and derived 'from -> to' (no actor in the API)", () => {
  const lead = { BEDFRAME: { FAB_CUT: 1, WOOD_CUT: 2, UPHOLSTERY: 2 }, SOFA: { FAB_SEW: 2 }, hookkaDDBuffer: { BEDFRAME: 2, SOFA: 1 }, autoScheduleEnabled: false };
  const hist = {
    leadTimes: [
      { id: "1", kind: "leadTime", category: "SOFA", deptCode: "FAB_SEW", days: 1, effectiveFrom: "2026-09-01", status: "Past" },
      { id: "2", kind: "leadTime", category: "SOFA", deptCode: "FAB_SEW", days: 2, effectiveFrom: "2026-10-01", status: "Active", notes: "Second line" },
      { id: "3", kind: "leadTime", category: "SOFA", deptCode: "FAB_SEW", days: 3, effectiveFrom: "2026-11-15", status: "Pending" },
    ],
    hookkaBuffer: [{ id: "4", kind: "hookkaBuffer", category: "BEDFRAME", days: 2, effectiveFrom: "2026-10-02", status: "Active" }],
  };
  const v = buildLeadView(lead, hist, "BEDFRAME");
  assert.equal(v.rows.length, 10);
  assert.equal(v.rows[0].dept, "Fabric Cutting");
  assert.equal(v.longest, 2); // parallel offsets: the LONGEST department, never the sum (1 + 2 + 2 = 5)
  assert.equal(v.buffer, 2);
  assert.equal(v.autoSchedule, false);
  assert.equal(v.pending.length, 1);
  assert.equal(v.pending[0].change, "2 days → 3 days");
  assert.equal(v.pending[0].title, "Fabric Sewing · Sofa");
  assert.deepEqual(v.history.map((h) => h.id), ["4", "2", "1"]);
  assert.equal(v.history.find((h) => h.id === "2").change, "1 day → 2 days");
  assert.equal(v.history.find((h) => h.id === "1").change, "1 day");
  assert.equal(v.history.find((h) => h.id === "4").title, "Hookka Expected DD · Bedframe");
  assert.equal(buildLeadView(null, null, "SOFA").rows[0].days, 0);
  // A pending row with NO earlier history changes from the live value in the lead-time map.
  const onlyPending = { leadTimes: [{ id: "9", kind: "leadTime", category: "SOFA", deptCode: "FAB_SEW", days: 1, effectiveFrom: "2026-12-01", status: "Pending" }], hookkaBuffer: [] };
  assert.equal(buildLeadView({ SOFA: { FAB_SEW: 2 } }, onlyPending, "SOFA").pending[0].change, "2 days → 1 day");
});

test("unmatched jobs stay in the list: matching only decides tappability, never visibility", () => {
  const cfg = SCHEDULE_DEPT_BY_CODE.FRAMING;
  const row = (lane, so, label) => ["", lane, so, "M", label, 1, 30, 1, "-", "-", "Acme", "2026-12-01", "", ""];
  const snap = { sheets: { "Framing Calendar": [Array(14).fill("h"), SEP("2026-11-02", 14), row("Sofa", "SO-1", "A"), row("Weird lane", "SO-2", "B"), row("Sofa", "SO-NOPE", "C")] } };
  const jobs = parseSchedule(snap, cfg);
  const day = jobsOnDay(jobs, "2026-11-02");
  assert.equal(day.length, 3);
  // Every job is rendered in some lane group, including the one with an unknown lane.
  assert.equal(groupByLane(day).reduce((n, g) => n + g.jobs.length, 0), 3);
  assert.ok(groupByLane(day).some((g) => g.label === "Other"));
  // With no orders loaded at all, nothing resolves — and nothing is dropped.
  const idx = buildOrderIndex([]);
  assert.ok(day.every((j) => resolveJob(j, idx).order === null));
  assert.equal(jobsOnDay(jobs, "2026-11-02").length, 3);
});

// ── Phase 10: Lead Times semantics, Hookka DD source, proposals cap ──────────
test("lead times: headline is the longest department (parallel), not the sum; calendar days", () => {
  const lead = { BEDFRAME: { FAB_CUT: 7, FAB_SEW: 5, WOOD_CUT: 4, FRAMING: 3, UPHOLSTERY: 2, PACKING: 2, FOAM: 3, WEBBING: 3 }, hookkaDDBuffer: { BEDFRAME: 2 }, autoScheduleEnabled: true };
  const v = buildLeadView(lead, null, "BEDFRAME");
  assert.equal(v.longest, 7);
  assert.equal(v.autoSchedule, true);
  const SERVER = read("src/api/routes/production-leadtimes.ts");
  assert.match(SERVER, /Parallel-dept schedule/); // the server rule the headline relies on
  const SCREEN = read("src/pages/m/screens/planning/LeadTimesScreen.tsx");
  assert.doesNotMatch(SCREEN, /TOTAL LEAD TIME|working days/);
  assert.match(SCREEN, /calendar day/);
  // The Auto-schedule line follows the real setting, in both directions.
  assert.match(SCREEN, /view\.autoSchedule\s*\?\s*"Auto-schedule is on/);
  assert.match(SCREEN, /: "Auto-schedule is off/);
});

test("lead times: buffer rows read 'Hookka Expected DD' and are listed once", () => {
  const lead = { BEDFRAME: {}, hookkaDDBuffer: { BEDFRAME: 2 } };
  const hist = {
    leadTimes: [{ id: "a", kind: "leadTime", category: "BEDFRAME", deptCode: "HOOKKA_DD", days: 2, effectiveFrom: "2026-10-01", status: "Active", notes: "Migrated" }],
    hookkaBuffer: [{ id: "b", kind: "hookkaBuffer", category: "BEDFRAME", days: 2, effectiveFrom: "2026-10-01", status: "Active", notes: "Migrated" }],
  };
  const v = buildLeadView(lead, hist, "BEDFRAME");
  assert.equal(v.history.length, 1);
  assert.equal(v.history[0].title, "Hookka Expected DD · Bedframe");
  assert.doesNotMatch(JSON.stringify(v), /HOOKKA_DD/);
  // Desktop wording, and the desktop's 11th row is HOOKKA_DD.
  assert.match(DESKTOP, /code: "HOOKKA_DD",\s+label: "Hookka Expected DD"/);
  assert.match(DESKTOP, /Hookka Expected DD is the\s+offset from customer DD/);
});

test("Tracker Hookka DD is the order's own hookkaExpectedDD; /api/scheduling is gone from the phone", () => {
  const TAB = read("src/pages/m/screens/planning/TrackerTab.tsx");
  const DATA = read("src/pages/m/lib/planning-data.ts");
  assert.match(TAB, /o\.hookkaExpectedDD/);
  assert.doesNotMatch(TAB + DATA, /useHookkaDd|\/api\/scheduling/);
  // The list payload the Tracker reads carries it (joined onto every minimal row), and the overdue rule uses the same column.
  assert.match(read("src/api/routes/production-orders/_helpers.ts"), /p\.hookkaExpectedDD = dates\?\.hookkaExpectedDD/);
  assert.match(read("src/api/routes/production-orders.ts"), /so\.hookkaExpectedDD FROM sales_orders so/);
});

test("proposals: a list at the server cap is shown as loaded, never as complete", async () => {
  const P = await import("../src/pages/m/lib/planning-proposals.ts");
  const mk = (status, n) => Array.from({ length: n }, () => ({ status }));
  assert.equal(P.PROPOSAL_SERVER_CAP, 1000);
  assert.equal(P.PROPOSAL_PAGE, 100);
  assert.equal(P.loadedLabel(1000), "1,000 loaded");
  assert.equal(P.loadedLabel(999), "999");
  assert.equal(P.chipCount(1000, true), "1,000 loaded");
  assert.equal(P.chipCount(1003, true), "1,003 loaded");
  assert.equal(P.chipCount(5, false), "5");
  const rows = [...mk("APPROVED", 1000), ...mk("PENDING", 3)];
  assert.deepEqual(P.capState(rows, "APPROVED"), { cappedStatuses: ["APPROVED"], showWarning: true });
  assert.equal(P.capState(rows, "ALL").showWarning, true);
  assert.equal(P.capState(rows, "PENDING").showWarning, false);
  assert.equal(P.capState(mk("PENDING", 999), "ALL").showWarning, false);
  assert.match(P.CAP_WARNING, /may be missing/);
  assert.match(P.CAP_WARNING, /only reveals more of the 1,000 already loaded/);
  const fmt = (s) => s.slice(0, 10);
  assert.equal(P.decidedLine({ status: "APPROVED", decidedAt: "2026-10-01", decidedBy: "AGENT_AUTO" }, fmt), "Decided 2026-10-01 · Auto");
  assert.equal(P.decidedLine({ status: "PENDING", decidedAt: "2026-10-01" }, fmt), "");
  // The server cap this mirrors.
  // One row more than the cap is read, and capList hands back the cap.
  assert.match(read("src/api/routes/schedule-proposals.ts"), /ORDER BY so_ref, dept, jc_id\s+LIMIT 1001/);
  assert.match(read("src/api/routes/schedule-proposals.ts"), /capList\(c, res\.results, 1000\)/);
  const SCREEN = read("src/pages/m/screens/planning/ProposalsScreen.tsx");
  assert.match(SCREEN, /unscheduled/);
  assert.doesNotMatch(SCREEN, /"Not set"/);
});

test("pending count at the server cap says it is incomplete (Capacity banner and More sheet)", async () => {
  const P = await import("../src/pages/m/lib/planning-proposals.ts");
  assert.deepEqual(P.pendingBanner(5), { bold: "5 schedule proposals", rest: "pending · review on desktop" });
  assert.equal(P.pendingBanner(1).bold, "1 schedule proposal");
  const capped = P.pendingBanner(1000);
  assert.equal(capped.bold, "1,000 schedule proposals loaded");
  assert.match(capped.rest, /server limit may hide more/);
  assert.doesNotMatch(capped.rest + P.pendingSub(1000), /desktop/); // desktop cannot fetch the full list either
  assert.equal(P.pendingSub(0), "No pending proposals");
  assert.equal(P.pendingSub(3), "3 pending · approve on desktop");
  assert.match(P.pendingSub(1000), /1,000 loaded, may be incomplete/);
  assert.match(read("src/pages/m/screens/planning/CapacityTab.tsx"), /pendingBanner\(pendingCount\)/);
  assert.match(read("src/pages/m/screens/planning/MoreSheet.tsx"), /pendingSub\(pendingCount\)/);
});

test("'Generated' proposal timestamp is Malaysia time", () => {
  assert.match(read("src/pages/m/lib/planning-data.ts"), /timeZone: "Asia\/Kuala_Lumpur"[^}]*hour12: false/);
  // 2026-10-01T00:32Z is 08:32 in Malaysia whatever the machine's own zone is.
  const out = new Date("2026-10-01T00:32:00Z").toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  assert.match(out, /1 Oct.*08:32/);
});
