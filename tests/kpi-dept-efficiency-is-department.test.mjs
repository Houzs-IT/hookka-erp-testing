// Owner 2026-12-04: "KPI 也要根据department perfomance啊 不是看人的 是看部门".
// The KPI "Department efficiency" scores the DEPARTMENT — hours clocked IN it
// and job cards completed IN it, whoever did them — and must equal the
// /employees > Department Performance figure for that department and month.
// Before: it pooled the workers whose HOME department was assigned, across
// every department they clocked in (Upholstery Nov 2026: KPI 97.1% vs tab 87.3%).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { departmentEfficiency } from "../src/api/lib/kpi-metrics.ts";
import { computeDepartmentPerformance } from "../src/api/routes/department-performance.ts";

const depts = [
  { code: "UPH", isProduction: true },
  { code: "FAB_SEW", isProduction: true },
];

// A worker whose home is FAB_SEW spends Nov 3 in UPH; a UPH worker spends Nov 4 in FAB_SEW.
const whe = [
  { workerId: "W-UPH", date: "2026-11-03", departmentCode: "UPH", category: null, hours: 8 },
  { workerId: "W-SEW", date: "2026-11-03", departmentCode: "UPH", category: null, hours: 8 },
  { workerId: "W-UPH", date: "2026-11-04", departmentCode: "FAB_SEW", category: null, hours: 8 },
  { workerId: "W-SEW", date: "2026-11-04", departmentCode: "FAB_SEW", category: null, hours: 8 },
];
const card = (id, dept, pic, date, est) => ({
  id, productionOrderId: "PO1", departmentCode: dept, pic1Id: pic, pic2Id: null,
  completedDate: date, estMinutes: est, actualMinutes: null, wipLabel: null, wipQty: 1,
});
const jobCards = [
  card("J1", "UPH", "W-UPH", "2026-11-03", 480), // 8 h earned
  card("J2", "UPH", "W-SEW", "2026-11-03", 240), // 4 h earned by the visitor — counts for UPH
  card("J3", "FAB_SEW", "W-UPH", "2026-11-04", 480), // UPH worker's work in Sewing — not UPH's
  card("J4", "FAB_SEW", "W-SEW", "2026-11-04", 480),
];
const workers = [
  { id: "W-UPH", name: "U", department_code: "UPH", departmentCode: "UPH", status: "ACTIVE", joinDate: "2024-01-01", resignedAt: null },
  { id: "W-SEW", name: "S", department_code: "FAB_SEW", departmentCode: "FAB_SEW", status: "ACTIVE", joinDate: "2024-01-01", resignedAt: null },
];

let helperIds = [];
function makeDb() {
  const prepare = (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    let b = [];
    const st = {
      bind(...a) { b = a; return st; },
      async first() { return null; },
      async run() { return {}; },
      async all() {
        if (/FROM departments/.test(s)) return { results: depts };
        if (/FROM working_hour_entries/.test(s)) {
          const [from, to, ...rest] = b;
          let rows = whe.filter((r) => r.date >= from && r.date <= to);
          if (/departmentCode = \?/.test(s)) rows = rows.filter((r) => r.departmentCode === rest[0]);
          else if (/departmentCode IN/.test(s)) rows = rows.filter((r) => rest.includes(r.departmentCode));
          return { results: rows };
        }
        if (/FROM job_cards/.test(s)) {
          const [from, to, dept] = b;
          let rows = jobCards.filter((r) => r.completedDate >= from && r.completedDate <= to);
          if (/departmentCode = \?/.test(s)) rows = rows.filter((r) => r.departmentCode === dept);
          return { results: rows };
        }
        if (/FROM production_orders/.test(s)) return { results: [{ id: "PO1", itemCategory: "SOFA" }] };
        if (/is_helper = TRUE/.test(s)) return { results: helperIds.map((id) => ({ helper_id: id })) };
        if (/FROM workers/.test(s)) return { results: workers };
        return { results: [] };
      },
    };
    return st;
  };
  return { prepare };
}
const ctx = () => {
  const vars = new Map([["orgId", "hookka"]]);
  return { var: { DB: makeDb(), orgId: "hookka" }, get: (k) => vars.get(k), set: (k, v) => vars.set(k, v) };
};

test("Upholstery is scored on hours and cards IN Upholstery, whoever did them", async () => {
  const r = await departmentEfficiency(ctx(), "2026-11", [{ dept: "UPH" }]);
  // UPH: 16 h clocked (both workers on Nov 3), 12 h earned (J1 + J2) → 75%.
  assert.equal(r.actual, 75);
  assert.equal(r.sampleSize, 1);
  assert.deepEqual(r.daily, [{ date: "2026-11-03", pct: 75 }]);
});

test("the KPI equals the Department Performance tab's figure for the same department and month", async () => {
  for (const dept of ["UPH", "FAB_SEW"]) {
    const kpi = await departmentEfficiency(ctx(), "2026-11", [{ dept }]);
    const tab = await computeDepartmentPerformance(ctx(), "2026-11-01", "2026-11-30", dept, null);
    const t = tab._snap_payload.data.totals;
    assert.equal(kpi.actual, t.overallPct ?? t.efficiencyPct, dept);
  }
});

test("several departments: earned and clocked are summed, not averaged", async () => {
  const r = await departmentEfficiency(ctx(), "2026-11", [{ dept: "UPH" }, { dept: "FAB_SEW" }]);
  // (12 h + 16 h) earned ÷ (16 h + 16 h) clocked = 87.5%.
  assert.equal(r.actual, 87.5);
});

test("catalog text says department, not home-department workers", () => {
  const src = readFileSync(new URL("../src/api/lib/kpi-catalog.ts", import.meta.url), "utf8");
  const i = src.indexOf('key: "department_efficiency"');
  const entry = src.slice(i, src.indexOf("roles:", i));
  assert.doesNotMatch(entry, /home department/);
  assert.match(entry, /Employees > Department Performance/);
});

test("the KPI card's link opens Department Performance on the card's month", async () => {
  const { readDeptPerfDeepLink } = await import("../src/lib/employees-deep-link.ts");
  assert.deepEqual(readDeptPerfDeepLink("?tab=department-performance&month=2026-11"), {
    tab: "department-performance", from: "2026-11-01", to: "2026-11-30",
  });
  assert.deepEqual(readDeptPerfDeepLink("?tab=department-performance&month=2028-02&dept=UPHOLSTERY"), {
    tab: "department-performance", from: "2028-02-01", to: "2028-02-29", dept: "UPHOLSTERY",
  });
  assert.equal(readDeptPerfDeepLink("?tab=payroll"), null);
  assert.deepEqual(readDeptPerfDeepLink("?tab=department-performance&month=junk&dept=<x>"), { tab: "department-performance" });
  const page = readFileSync(new URL("../src/pages/employees.tsx", import.meta.url), "utf8");
  assert.match(page, /deepLink\?\.from \?\? readPersistedDateRangeThisMonth\("employees:dept-perf:dateRange"\)\.from/);
  assert.match(page, /readDeptPerfDeepLink\(window\.location\.search\)\s*\?\s*"department-performance"/);
});

test("the KPI's one-line subtitle names Department Performance too", () => {
  const src = readFileSync(new URL("../src/api/lib/kpi-catalog.ts", import.meta.url), "utf8");
  const i = src.indexOf('key: "department_efficiency"');
  const entry = src.slice(i, src.indexOf("purpose:", i));
  assert.doesNotMatch(entry, /Dashboard Experimental/);
});

test("HK-0226 follow-up (24 Dec 2026): a helper who scanned keeps his day in the KPI", async () => {
  helperIds = ["W-SEW"];
  try {
    const r = await departmentEfficiency(ctx(), "2026-11", [{ dept: "UPH" }]);
    // W-SEW is a helper but scanned J2 that day, so the day still counts for him;
    // 12 h earned ÷ 16 h clocked = 75. (A helper's unscanned day is left out:
    // see kpi-helpers-out-of-efficiency.test.mjs.)
    assert.equal(r.actual, 75);
    const tab = await computeDepartmentPerformance(ctx(), "2026-11-01", "2026-11-30", "UPH", null);
    const t = tab._snap_payload.data.totals;
    assert.equal(r.actual, t.overallPct ?? t.efficiencyPct);
  } finally {
    helperIds = [];
  }
});

test("source: department + production efficiency KPIs no longer drop helpers", () => {
  const src = readFileSync(new URL("../src/api/lib/kpi-metrics.ts", import.meta.url), "utf8");
  assert.match(src, /actual,\n\s+sampleSize: daily\.length,/);
  assert.match(src, /const actual = excludingHelpersPct\(tot\.prod, tot\.work, tot\.hp, tot\.hw\);/);
  const pe = src.slice(src.indexOf("export async function productionEfficiency"), src.indexOf("export async function loadMonthPerfDays"));
  assert.doesNotMatch(pe, /if \(w\.isHelper\) continue;/);
});
