// HK-0226 follow-up (YH, 24 Dec 2026): "need to exclude helpers for production &
// department efficiency. because it will affect the results of kpi. that's why
// we set helper". The KPI cards Production efficiency and Department efficiency
// leave out a helper's day when he scanned nothing that day (the owner rule of
// 2026-11-18 — a scan makes the day a worker's day). Helper hours on such a day
// and that day's output are both left out. The Overall figure on the
// Department Performance tab is NOT changed by this file.
//
// Fixture, Nov 2026, production department UPH:
//   Nov 5  W-UPH  8 h clocked, J5 earns 480 min   (worker)
//   Nov 5  W-HLP  8 h clocked, no scan            (helper day → left out)
//   Nov 6  W-HLP  4 h clocked, J6 earns 120 min   (scanned → counts)
// Overall (helpers in):  600 earned ÷ 20 h = 50.0
// Excluding helper days: 600 earned ÷ 12 h = 83.3
import { test } from "node:test";
import assert from "node:assert/strict";
import { productionEfficiency, departmentEfficiency, excludingHelpersPct } from "../src/api/lib/kpi-metrics.ts";
import { computeMonthlyEfficiencyByWorker } from "../src/api/lib/efficiency-allowance.ts";

const depts = [{ code: "UPH", isProduction: true }, { code: "PACK", isProduction: true }];
const baseHours = [
  { workerId: "W-UPH", date: "2026-11-05", departmentCode: "UPH", category: null, hours: 8 },
  { workerId: "W-HLP", date: "2026-11-05", departmentCode: "UPH", category: null, hours: 8 },
  { workerId: "W-HLP", date: "2026-11-06", departmentCode: "UPH", category: null, hours: 4 },
];
const baseCards = [
  { id: "J5", productionOrderId: "PO1", departmentCode: "UPH", pic1Id: "W-UPH", pic2Id: null, completedDate: "2026-11-05", estMinutes: 480, actualMinutes: null, wipLabel: null, wipQty: 1, status: "COMPLETED" },
  { id: "J6", productionOrderId: "PO1", departmentCode: "UPH", pic1Id: "W-HLP", pic2Id: null, completedDate: "2026-11-06", estMinutes: 120, actualMinutes: null, wipLabel: null, wipQty: 1, status: "COMPLETED" },
];
const workers = [
  { id: "W-UPH", name: "U", department_code: "UPH", departmentCode: "UPH", status: "ACTIVE", joinDate: "2024-01-01", resignedAt: null },
  { id: "W-HLP", name: "H", department_code: "UPH", departmentCode: "UPH", status: "ACTIVE", joinDate: "2024-01-01", resignedAt: null },
];

function makeDb({ hours = [], cards = [], extraTimeFails = false } = {}) {
  const whe = [...baseHours, ...hours];
  const jobCards = [...baseCards, ...cards];
  const prepare = (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    let b = [];
    const st = {
      bind(...a) { b = a; return st; },
      async first() { return null; },
      async run() { return {}; },
      async all() {
        if (extraTimeFails && /FROM worker_nonprod_requests/.test(s)) throw new Error('relation "worker_nonprod_requests" does not exist');
        if (/FROM departments/.test(s)) return { results: depts };
        if (/is_helper = TRUE/.test(s)) return { results: [{ helper_id: "W-HLP" }] };
        if (/FROM working_hour_entries/.test(s)) {
          const [from, to, ...rest] = b;
          let rows = whe.filter((r) => r.date >= from && r.date <= to);
          if (/departmentCode = \?/.test(s)) rows = rows.filter((r) => r.departmentCode === rest[0]);
          else if (/departmentCode IN/.test(s)) rows = rows.filter((r) => rest.includes(r.departmentCode));
          return { results: rows };
        }
        if (/production_minutes/.test(s)) {
          // Per-worker credit for the production query: est minutes on pic1 (no PIC2 here).
          const [from, to] = b;
          const by = new Map();
          for (const j of jobCards) {
            if (j.completedDate < from || j.completedDate > to) continue;
            by.set(j.pic1Id, (by.get(j.pic1Id) ?? 0) + j.estMinutes);
          }
          return { results: [...by].map(([workerId, productionMinutes]) => ({ workerId, productionMinutes })) };
        }
        if (/pic1Id IN/.test(s)) {
          // Scans: job cards completed by a helper in the window.
          const [from, to] = b;
          return { results: jobCards.filter((j) => j.completedDate >= from && j.completedDate <= to).map((j) => ({ pic1Id: j.pic1Id, pic2Id: j.pic2Id, completedDate: j.completedDate })) };
        }
        if (/FROM job_cards/.test(s)) {
          const [from, to, dept] = b;
          let rows = jobCards.filter((r) => r.completedDate >= from && r.completedDate <= to);
          if (/departmentCode = \?/.test(s)) rows = rows.filter((r) => r.departmentCode === dept);
          return { results: rows };
        }
        if (/FROM production_orders/.test(s)) return { results: [{ id: "PO1", itemCategory: "SOFA" }] };
        if (/FROM workers/.test(s)) return { results: workers };
        return { results: [] };
      },
    };
    return st;
  };
  return { prepare };
}
const ctx = (extra) => {
  const vars = new Map([["orgId", "hookka"]]);
  return { var: { DB: makeDb(extra), orgId: "hookka" }, get: (k) => vars.get(k), set: (k, v) => vars.set(k, v) };
};

test("excludingHelpersPct: leaves helper hours and helper output out of both sides", () => {
  // Fixture: 600 earned on 1200 worked min; 480 of the worked min are a helper's unscanned day.
  assert.equal(excludingHelpersPct(600, 1200, 0, 480), 83.3);
  assert.equal(excludingHelpersPct(480, 480, 0, 0), 100);
  // Nothing left to measure after removing helper hours → no figure, not 0 or NaN.
  assert.equal(excludingHelpersPct(0, 480, 0, 480), null);
});

test("computeMonthlyEfficiencyByWorker: a helper's countedProdHours are scan days only", async () => {
  const byWorker = await computeMonthlyEfficiencyByWorker(makeDb(), "2026-11-01", "2026-11-30");
  assert.equal(byWorker.get("W-UPH").countedProdHours, 8);
  // Nov 5 (no scan) is left out; Nov 6 (scanned) counts.
  assert.equal(byWorker.get("W-HLP").countedProdHours, 4);
  // prodHours keeps every hour: Production Hours on the screens are unchanged.
  assert.equal(byWorker.get("W-HLP").prodHours, 12);
});

test("Department efficiency leaves out the helper's unscanned day", async () => {
  const r = await departmentEfficiency(ctx(), "2026-11", [{ dept: "UPH" }]);
  assert.equal(r.actual, 83.3);
  assert.deepEqual(r.daily, [
    { date: "2026-11-05", pct: 100 },
    { date: "2026-11-06", pct: 50 },
  ]);
});

test("Production efficiency leaves out the helper's unscanned hours", async () => {
  const r = await productionEfficiency(ctx(), "2026-11");
  assert.equal(r.actual, 83.3);
});

// The rule is about the DAY, not the department: on Nov 6 the helper scanned J6
// in UPH, so the 2 h he clocked in PACK that day count against PACK as well.
const packWorker = {
  hours: [{ workerId: "W-UPH", date: "2026-11-06", departmentCode: "PACK", category: null, hours: 8 }],
  cards: [{ ...baseCards[0], id: "J7", departmentCode: "PACK", completedDate: "2026-11-06" }],
};
const helperPackHours = (date) => ({ workerId: "W-HLP", date, departmentCode: "PACK", category: null, hours: 2 });

test("Department efficiency counts a helper's hours in a department he did not scan in, on a day he scanned elsewhere", async () => {
  const extra = { ...packWorker, hours: [...packWorker.hours, helperPackHours("2026-11-06")] };
  const r = await departmentEfficiency(ctx(extra), "2026-11", [{ dept: "PACK" }]);
  assert.equal(r.actual, 80);
});

test("Department efficiency still leaves out his hours there on a day he scanned nothing anywhere", async () => {
  const extra = { ...packWorker, hours: [...packWorker.hours, helperPackHours("2026-11-05")] };
  const r = await departmentEfficiency(ctx(extra), "2026-11", [{ dept: "PACK" }]);
  assert.equal(r.actual, 100);
});

test("a card with no standard time is still a scan", async () => {
  const extra = { ...packWorker, hours: [...packWorker.hours, helperPackHours("2026-11-07")], cards: [...packWorker.cards, { ...baseCards[1], id: "J8", departmentCode: "PACK", completedDate: "2026-11-07", estMinutes: 0 }] };
  const r = await departmentEfficiency(ctx(extra), "2026-11", [{ dept: "PACK" }]);
  assert.equal(r.actual, 80);
});

test("payslip efficiency fails rather than guess when approved extra time cannot be read", async () => {
  await assert.rejects(computeMonthlyEfficiencyByWorker(makeDb({ extraTimeFails: true }), "2026-11-01", "2026-11-30"), /worker_nonprod_requests/);
});

test("the score still loads, on card scans alone, when approved extra time cannot be read", async () => {
  const extra = { ...packWorker, hours: [...packWorker.hours, helperPackHours("2026-11-06")], extraTimeFails: true };
  const r = await departmentEfficiency(ctx(extra), "2026-11", [{ dept: "PACK" }]);
  assert.equal(r.actual, 80);
});
