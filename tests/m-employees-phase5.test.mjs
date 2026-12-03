// m-employees-phase5.test.mjs — Phase 5 Employees mobile parity (E-M2, E-M3, E-M5, E-M6, E-M7, Public Holidays, Dept Labor toggle, E-P1).
// Pure logic with worked examples; the wiring checks read the source text. Sample values only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { removeConfirm } from "../src/pages/m/screens/employees/adjustment-actions.ts";
import { advanceDrift, penaltyDrift, ADVANCE_NOTICE, PENALTY_NOTICE } from "../src/pages/m/screens/employees/payroll-drift.ts";
import { isProjectedId, payslipSource } from "../src/pages/m/screens/employees/payslip-source.ts";
import { holidaysByYear, parseHolidayDates } from "../src/pages/m/screens/employees/public-holidays-model.ts";
import { buildCards, jobCardOnlyCount } from "../src/pages/m/screens/employees/overview-model.ts";
import { buildEfficiencyRows, whyNoEfficiency } from "../src/pages/m/screens/employees/efficiency-model.ts";
import { helperScanOf } from "../src/pages/m/screens/employees/helper-scan.ts";
import { visibleRows } from "../src/pages/m/screens/employees/department-labor-model.ts";

const src = (p) => readFileSync(new URL(`../src/pages/m/screens/employees/${p}`, import.meta.url), "utf8");
const strip = (s) => s.replace(/^\s*\/\/.*$/gm, "");

// ---- E-M2 remove an approved adjustment --------------------------------------------------------------------------------------------
test("E-M2: the confirm text is desktop's, per kind", () => {
  assert.equal(removeConfirm({ kind: "ADD_PROD" }), "This un-credits the extra production time from efficiency. This cannot be undone.");
  assert.equal(removeConfirm({ kind: "NONPROD" }), "This deletes the approved non-production hours and adds the time back to that day's production hours. This cannot be undone.");
});
test("E-M2: Remove posts to /remove, only with attendance:update, through a confirm sheet; 409 refreshes and reads 'already'", () => {
  const calls = strip(src("adjustment-calls.ts"));
  assert.match(calls, /\$\{BASE\}\/\$\{encodeURIComponent\(r\.id\)\}\/remove`, "POST"/);
  assert.match(calls, /removeRequest[\s\S]*outcomeOf[\s\S]*out\.kind !== "error"\) refreshAfterDecision/);
  const ui = strip(src("AdjustmentRequests.tsx"));
  assert.match(ui, /onRemove=\{canDecide \? setRemoveFor : undefined\}/); // hidden without attendance:update
  assert.match(ui, /const canDecide = hasPermission\("attendance", "update"\)/);
  assert.match(ui, /title="Remove this approved adjustment\?"[\s\S]*tone="danger"/); // destructive: always a confirm sheet
  assert.match(ui, /if \(!removeFor \|\| busy\) return/); // a second tap while busy does nothing
});

// ---- E-M3 labor cost gate --------------------------------------------------------------------------------------------------------
test("E-M3: the payroll-basis request needs payroll:read, like desktop", () => {
  const ui = strip(src("LaborCostSection.tsx"));
  assert.match(ui, /useLabourCost\(range\.from, range\.to, st\.costDataOk && hasPermission\("payroll", "read"\)\)/);
  assert.ok(ui.indexOf('usePermissions()') < ui.indexOf("useLabourCost(range.from"), "hasPermission is declared before it is used");
});

// ---- E-M6 drift -----------------------------------------------------------------------------------------------------------------
const slips = [
  { employeeId: "a", advanceDeductionSen: 10000, penaltyDeductionSen: 0 },
  { employeeId: "b", advanceDeductionSen: 0, penaltyDeductionSen: 5000 },
];
test("E-M6: advance drift = advances for people WITH a payslip − what the payslips deducted", () => {
  assert.equal(advanceDrift(slips, [{ workerId: "a", amountSen: 10000 }]), 0);
  assert.equal(advanceDrift(slips, [{ workerId: "a", amountSen: 10000 }, { workerId: "a", amountSen: 3000 }]), 3000); // keyed after generation
  assert.equal(advanceDrift(slips, []), -10000); // removed since
  assert.equal(advanceDrift(slips, [{ workerId: "a", amountSen: 10000 }, { workerId: "zz", amountSen: 99999 }]), 0); // no payslip → no alarm
});
test("E-M6: penalty drift counts only APPROVED / POSTED lines for this period and the payees", () => {
  const P = (status, lines) => ({ status, lines });
  const ok = [P("APPROVED", [{ workerId: "b", amountSen: 5000, payrollPeriod: "2026-11" }])];
  assert.equal(penaltyDrift(slips, ok, "2026-11"), 0);
  assert.equal(penaltyDrift(slips, [...ok, P("POSTED", [{ workerId: "b", amountSen: 700, payrollPeriod: "2026-11" }])], "2026-11"), 700);
  assert.equal(penaltyDrift(slips, [P("DRAFT", [{ workerId: "b", amountSen: 5000, payrollPeriod: "2026-11" }])], "2026-11"), -5000);
  assert.equal(penaltyDrift(slips, [P("APPROVED", [{ workerId: "b", amountSen: 5000, payrollPeriod: "2026-10" }])], "2026-11"), -5000); // other period
  assert.equal(penaltyDrift(slips, null, "2026-11"), 0); // not loaded / no worker-penalties:read → no banner
});
test("E-M6: wording follows the sign; banners only on a stored month, penalties only with worker-penalties:read", () => {
  assert.match(ADVANCE_NOTICE.body(3000, "RM 30.00"), /is not yet reflected in Net Pay/);
  assert.match(ADVANCE_NOTICE.body(-3000, "RM 30.00"), /is no longer reflected in Net Pay/);
  assert.match(PENALTY_NOTICE.body(5, "RM 0.05"), /approved penalties is not yet reflected/);
  const ui = strip(src("PayrollSection.tsx"));
  assert.match(ui, /const stored = data\.view\.kind === "stored"/);
  assert.match(ui, /stored && hasPermission\("worker-penalties", "read"\)/);
  assert.match(ui, /stored && data\.allowed \? `\/api\/employee-advances/);
});

// ---- E-M7 payslip print ---------------------------------------------------------------------------------------------------------
test("E-M7: a stored payslip is re-read; an estimate row prints the row in hand (desktop's rule)", () => {
  assert.equal(isProjectedId("projected-2026-12-w1"), true);
  assert.equal(isProjectedId("ps-123"), false);
  assert.deepEqual(payslipSource("projected-2026-12-w1"), { kind: "row" });
  assert.deepEqual(payslipSource("ps-123"), { kind: "fetch", url: "/api/payslips/ps-123" });
  const p = strip(src("print-payslip.ts"));
  assert.ok(p.indexOf("window.open") < p.indexOf("await fetch"), "the window opens inside the tap, before any await");
  assert.match(p, /await import\("@\/lib\/generate-payslip-pdf"\)/); // loaded on demand
});

// ---- Public holidays ------------------------------------------------------------------------------------------------------------
test("Public Holidays: only well-formed dates, sorted, grouped by year (newest first); read-only", () => {
  assert.deepEqual(parseHolidayDates(["2026-12-25", "bad", 5, "2026-01-01", "2025-08-31"]), ["2025-08-31", "2026-01-01", "2026-12-25"]);
  assert.deepEqual(parseHolidayDates({ not: "an array" }), []);
  assert.deepEqual(holidaysByYear(["2025-08-31", "2026-01-01", "2026-12-25"]), [
    { year: "2026", dates: ["2026-01-01", "2026-12-25"] },
    { year: "2025", dates: ["2025-08-31"] },
  ]);
  const ui = strip(src("PublicHolidaysCard.tsx"));
  assert.match(ui, /\/api\/kv-config\/public_holidays/);
  assert.doesNotMatch(ui, /mutateJson|method: "PUT"/);
});

// ---- Dept Labor toggle ---------------------------------------------------------------------------------------------------------
test("Dept Labor: default hides empty departments, cost order; 'show all' keeps desktop's order and every department; totals unchanged", () => {
  const R = (deptCode, deptName, totalHours, costSen) => ({ deptCode, deptName, totalHours, costSen, isProduction: true, workerIds: [] });
  const result = { mode: "payroll", payrollMissing: false, rows: [R("A", "Alpha", 10, 100), R("B", "Beta", 0, 0), R("C", "Gamma", 5, 900)] };
  const f = { category: "", type: "all", depts: [], q: "" };
  assert.deepEqual(visibleRows(result, f).map((r) => r.deptCode), ["C", "A"]);
  assert.deepEqual(visibleRows(result, f, true).map((r) => r.deptCode), ["A", "B", "C"]);
  const sum = (rows) => rows.reduce((s, r) => s + r.costSen, 0);
  assert.equal(sum(visibleRows(result, f)), sum(visibleRows(result, f, true)));
});

// ---- E-P1 job-card-only count --------------------------------------------------------------------------------------------------
test("E-P1: the job-card-only count is worked out, never fixed", () => {
  assert.equal(jobCardOnlyCount(38, 36), 2);
  assert.equal(jobCardOnlyCount(41, 36), 5);
  assert.equal(jobCardOnlyCount(36, 36), 0);
  assert.equal(jobCardOnlyCount(30, 36), 0); // never negative
  assert.equal(jobCardOnlyCount(undefined, 36), null);
  const workers = [{ id: "a", status: "ACTIVE", empNo: "E1" }, { id: "b", status: "ACTIVE", empNo: "E2" }, { id: "c", status: "ACTIVE", empNo: "OSC-1" }];
  const hours = [{ workerId: "a", totalHours: 8 }, { workerId: "b", totalHours: 8 }];
  const card = (workerCount) => buildCards({ workers, hours, totals: { workerCount, workingMinutes: 60, efficiencyPct: 80 } })[1];
  assert.equal(card(3).value, "2/3");
  assert.equal(card(3).sub, "+1 job-card only");
  assert.equal(card(2).sub, undefined); // the two agree: nothing to explain
  assert.equal(card(3).label, "WORKERS WITH LOGGED HOURS"); // label unchanged
});

// ---- E-M5 helper efficiency ----------------------------------------------------------------------------------------------------
test("E-M5: a helper who scanned gets the scan-day efficiency, unranked; the rest of the ranking is untouched", () => {
  const depts = [{ code: "UPH", name: "Upholstery", isProduction: true, sequence: 1 }];
  const W = (id, empNo, extra = {}) => ({ id, empNo, name: id, ...extra });
  const H = (workerId, hrs) => ({ workerId, byDept: { UPH: hrs }, daysWithEntries: 4, totalHours: hrs });
  const workers = [W("a", "E1"), W("b", "E2"), W("h1", "E3", { isHelper: true }), W("h2", "E4", { isHelper: true })];
  const hours = [H("a", 10), H("b", 10), H("h1", 9), H("h2", 9)];
  const earned = [{ workerId: "a", productionMinutes: 600 }, { workerId: "b", productionMinutes: 300 }, { workerId: "h1", productionMinutes: 20 }, { workerId: "h2", productionMinutes: 0 }];
  const helperScan = helperScanOf({ data: { workers: [
    { workerId: "h1", efficiencyPct: 3.7, workerDayWorkingMinutes: 540, workerDayProductionMinutes: 20 },
    { workerId: "h2", efficiencyPct: 0, workerDayWorkingMinutes: 0, workerDayProductionMinutes: 0 }, // never scanned
  ] } });
  const rows = buildEfficiencyRows({ workers, hours, earned, depts, helperScan });
  const by = Object.fromEntries(rows.map((r) => [r.workerId, r]));
  assert.equal(by.a.rank, 1);
  assert.equal(by.b.rank, 2);
  assert.equal(by.h1.eff, 3.7);
  assert.equal(by.h1.rank, null); // listed, never ranked: 3.7% must not sit at the bottom of the board
  assert.match(whyNoEfficiency(by.h1), /20 min earned on 540 min clocked\. Not ranked/);
  assert.equal(by.h2.eff, null); // no scan day → "—"
  assert.equal(by.h2.reason, "helper");
  // Without the scan data (loading / failed) helpers read "—" exactly as before.
  const old = buildEfficiencyRows({ workers, hours, earned, depts });
  assert.equal(old.find((r) => r.workerId === "h1").eff, null);
  assert.equal(helperScanOf(null), null);
  assert.match(strip(src("use-efficiency.ts")), /department-performance\?view=summary&from=\$\{from\}&to=\$\{to\}` : null/); // gated by workers:read
});

// ---- sensitive payroll data ----------------------------------------------------------------------------------------------------
test("Payroll figures stay behind their permissions: drift / print need payslips:read, Labor Cost still needs workers + payslips + payroll", () => {
  const pay = strip(src("use-payroll.ts"));
  assert.match(pay, /hasPermission\("payslips", "read"\)/);
  assert.match(strip(src("use-labor-cost.ts")), /hasPermission\("workers", "read"\) && hasPermission\("payslips", "read"\)/);
  assert.match(strip(src("PayslipPage.tsx")), /printPayslip/);
});
