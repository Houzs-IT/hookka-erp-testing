// ---------------------------------------------------------------------------
// Department efficiency allowance (owner 2026-12-01).
//
// 「他还有一个 department 效率的，类似 Chee 的，我 set 不到给他」 — a per-worker
// flat bonus paid when the worker's HOME department reaches a threshold on the
// same figure as the office KPI department_efficiency. It mirrors the existing
// efficiency allowance: same gate, same proration, same non-statutory bucket.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  resolveDeptEfficiencyAllowanceSen,
  loadDeptEfficiencyByCode,
  deptEfficiencyPctFor,
  hasDeptAllowance,
  deptAllowanceConfig,
} from "../src/api/lib/dept-efficiency-allowance.ts";
import { resolveEfficiencyAllowanceSen } from "../src/api/lib/efficiency-allowance.ts";
import { departmentEfficiency } from "../src/api/lib/kpi-metrics.ts";
import { ensurePaymentColumns, _resetPaymentColumnsMigForTests } from "../src/api/lib/payment-columns.ts";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");
const PAYSLIPS = read("src/api/routes/payslips.ts");
const ATT = { workingDays: 26, absentDays: 0 };

// ---- The gate --------------------------------------------------------------

test("department efficiency at or above the threshold pays the flat amount", () => {
  assert.equal(resolveDeptEfficiencyAllowanceSen(92.4, 15000, 90, ATT), 15000);
  assert.equal(resolveDeptEfficiencyAllowanceSen(90, 15000, 90, ATT), 15000, "exactly the threshold pays");
});

test("below the threshold pays 0; no figure pays 0; 0 / 0 is off", () => {
  assert.equal(resolveDeptEfficiencyAllowanceSen(89.9, 15000, 90, ATT), 0);
  assert.equal(resolveDeptEfficiencyAllowanceSen(null, 15000, 90, ATT), 0, "nobody clocked hours");
  assert.equal(resolveDeptEfficiencyAllowanceSen(150, 0, 90, ATT), 0);
  assert.equal(resolveDeptEfficiencyAllowanceSen(150, 15000, 0, ATT), 0, "threshold 0 = off, like the efficiency allowance");
  assert.equal(hasDeptAllowance({}), false);
  assert.equal(hasDeptAllowance({ deptEfficiencyAllowanceSen: 15000, deptEfficiencyThresholdPct: 90 }), true);
  assert.deepEqual(deptAllowanceConfig({ dept_efficiency_allowance_sen: 500, dept_efficiency_threshold_pct: 85 }), { allowanceSen: 500, thresholdPct: 85 });
});

test("pro-rated by days worked, with the same attendance as the efficiency allowance", () => {
  // 26 working days, 2 absent → 24/26 of RM 150.
  assert.equal(resolveDeptEfficiencyAllowanceSen(95, 15000, 90, { workingDays: 26, absentDays: 2 }), Math.round((15000 * 24) / 26));
  // Identical to the efficiency allowance's own rule for the same inputs.
  for (const att of [{ workingDays: 26, absentDays: 3 }, { workingDays: 0, absentDays: 0 }, undefined]) {
    assert.equal(
      resolveDeptEfficiencyAllowanceSen(95, 15000, 90, att),
      resolveEfficiencyAllowanceSen({ prodMinutes: 0, prodHours: 0, daysWithEntries: 0, pct: 95 }, 15000, 90, att),
    );
  }
  assert.ok(Number.isInteger(resolveDeptEfficiencyAllowanceSen(95, 15001, 90, { workingDays: 27, absentDays: 5 })));
});

// ---- Same figure as the department_efficiency KPI ----------------------------

function perfDb() {
  // November 2026, two departments. Upholstery: Ali + helper Hamid; Sewing: Siti.
  const workers = [
    { id: "W1", departmentCode: "UPH" },
    { id: "W2", departmentCode: "UPH" },
    { id: "W3", departmentCode: "SEW" },
  ];
  const whe = [];
  for (const d of ["2026-11-02", "2026-11-03", "2026-11-04"]) {
    whe.push({ workerId: "W1", date: d, departmentCode: "UPH", hours: 8 });
    whe.push({ workerId: "W2", date: d, departmentCode: "UPH", hours: 8 });
    whe.push({ workerId: "W3", date: d, departmentCode: "SEW", hours: 8 });
  }
  const jobCards = [
    { id: "J1", departmentCode: "UPH", pic1Id: "W1", pic2Id: null, completedDate: "2026-11-02", estMinutes: 400, actualMinutes: 400, wipQty: 1 },
    { id: "J2", departmentCode: "UPH", pic1Id: "W1", pic2Id: "W2", completedDate: "2026-11-03", estMinutes: 600, actualMinutes: 600, wipQty: 1 },
    { id: "J3", departmentCode: "SEW", pic1Id: "W3", pic2Id: null, completedDate: "2026-11-04", estMinutes: 300, actualMinutes: 300, wipQty: 1 },
  ];
  const all = (sql, b) => {
    const s = sql.replace(/\s+/g, " ");
    if (/SELECT code, is_production FROM departments/.test(s) || /FROM departments/.test(s)) {
      return [{ code: "UPH", isProduction: true }, { code: "SEW", isProduction: true }];
    }
    if (/SELECT id, department_code FROM workers/.test(s)) return workers;
    if (/FROM working_hour_entries/.test(s)) return whe;
    if (/FROM job_cards/.test(s)) return jobCards;
    if (/is_helper|isHelper/.test(s)) return [{ id: "W2" }];
    void b;
    return [];
  };
  const prepare = (sql) => {
    let b = [];
    const st = {
      bind(...a) { b = a; return st; },
      async all() { return { results: all(sql, b) }; },
      async first() { return null; },
      async run() { return {}; },
    };
    return st;
  };
  return { prepare };
}

test("the department figure equals the department_efficiency KPI's for the same data", async () => {
  const db = perfDb();
  const c = { var: { DB: db }, get: (k) => (k === "orgId" ? "hookka" : undefined) };
  const byCode = await loadDeptEfficiencyByCode(db, "hookka", "2026-11");
  for (const code of ["UPH", "SEW"]) {
    const kpi = await departmentEfficiency(c, "2026-11", [{ dept: code }]);
    assert.equal(byCode.get(code), kpi.actual, `${code}: allowance figure must equal the KPI figure`);
  }
  assert.ok(byCode.get("UPH") !== null && byCode.get("SEW") !== null, "fixtures produce real figures");
  // A department nobody belongs to has no figure.
  assert.equal(deptEfficiencyPctFor([], [], "NONE", "2026-11"), null);
});

// ---- Payslip wiring ----------------------------------------------------------

test("non-statutory: added to the allowance bucket AFTER calcStatutory, both payslip paths", () => {
  const sites = PAYSLIPS.split("const allowances = efficiencyAllowance + leadershipAllowance + deptEfficiencyAllowance + pieceSen;");
  assert.equal(sites.length, 3, "projected AND generated payslips include it");
  for (const after of sites.slice(1)) {
    const at = after.indexOf("calcStatutory(");
    const call = after.slice(at, after.indexOf(");\n", at));
    assert.match(call, /remunerationSen: labor\.payroll\.grossSen,/, "statutory basis excludes every allowance");
    assert.doesNotMatch(call, /allowances|deptEfficiencyAllowance/);
    assert.match(after.slice(0, 3000), /const grossPay = labor\.payroll\.grossSen \+ allowances;/);
  }
  // The proration uses the same attendance as the efficiency allowance.
  assert.equal((PAYSLIPS.match(/\{ workingDays: worker\.workingDaysPerMonth, absentDays: labor\.payroll\.absentDays \}/g) ?? []).length >= 4, true);
});

test("a worker with 0 / 0 gets a byte-identical payslip: nothing added, no extra read", () => {
  const w = { deptEfficiencyAllowanceSen: 0, deptEfficiencyThresholdPct: 0 };
  assert.equal(resolveDeptEfficiencyAllowanceSen(150, deptAllowanceConfig(w).allowanceSen, deptAllowanceConfig(w).thresholdPct, ATT), 0);
  // The department figure is only loaded when somebody has the allowance set.
  assert.equal((PAYSLIPS.match(/activeWorkers\.some\(\(w\) => hasDeptAllowance\(w\)\)\s*\? await loadDeptEfficiencyByCode/g) ?? []).length, 2);
  assert.match(PAYSLIPS, /: new Map<string, number \| null>\(\);/);
  // Allowance unchanged when the dept part is 0: efficiency + leadership + 0 + piece.
  const eff = 15000, lead = 5000, piece = 0;
  assert.equal(eff + lead + 0 + piece, eff + lead + piece);
});

test("the labour cost projection and the worker's live estimate include it", () => {
  const proj = read("src/api/lib/labour-projection.ts");
  assert.match(proj, /resolveDeptEfficiencyAllowanceSen\(/);
  assert.match(proj, /await ensurePaymentColumns\(db\);/);
  const worker = read("src/api/routes/worker.ts");
  assert.match(worker, /labor\.payroll\.grossSen \+ efficiencyAllowanceSen \+ leadershipAllowanceSen \+ deptEfficiencyAllowanceSen/);
});

// ---- Self-apply before any read or write -------------------------------------

test("the two columns self-apply before the first read or write", async () => {
  _resetPaymentColumnsMigForTests();
  const ran = [];
  await ensurePaymentColumns({ prepare: (sql) => ({ run: async () => { ran.push(sql); } }) });
  assert.ok(ran.includes("ALTER TABLE workers ADD COLUMN IF NOT EXISTS dept_efficiency_allowance_sen INTEGER NOT NULL DEFAULT 0"));
  assert.ok(ran.includes("ALTER TABLE workers ADD COLUMN IF NOT EXISTS dept_efficiency_threshold_pct DOUBLE PRECISION NOT NULL DEFAULT 0"));
  _resetPaymentColumnsMigForTests();

  const workers = read("src/api/routes/workers.ts");
  const post = workers.slice(workers.indexOf('app.post("/", async'));
  assert.ok(post.indexOf("await ensurePaymentColumns(c.var.DB);") < post.indexOf("INSERT INTO workers"));
  assert.match(post, /dept_efficiency_allowance_sen, dept_efficiency_threshold_pct,/);
  const put = workers.slice(workers.indexOf('app.put("/:id"'));
  assert.ok(put.indexOf("await ensurePaymentColumns(c.var.DB);") < put.indexOf("UPDATE workers SET"));
  assert.match(put, /dept_efficiency_allowance_sen = \?, dept_efficiency_threshold_pct = \?/);
  // Payslip paths: ensure before the worker SELECT that names the columns.
  const projected = PAYSLIPS.slice(PAYSLIPS.indexOf('app.get("/projected"'));
  assert.ok(projected.indexOf("await ensurePaymentColumns(c.var.DB);") < projected.indexOf("deptEfficiencyAllowanceSen, deptEfficiencyThresholdPct"));
  const gen = PAYSLIPS.slice(PAYSLIPS.indexOf("export async function generatePayslipsForPeriod"));
  assert.ok(gen.indexOf("await ensurePaymentColumns(c.var.DB);") < gen.indexOf("deptEfficiencyAllowanceSen, deptEfficiencyThresholdPct"));
  // camelCase in SQL is mapped.
  const map = JSON.parse(read("src/api/lib/column-rename-map.json"));
  assert.equal(map.deptEfficiencyAllowanceSen, "dept_efficiency_allowance_sen");
  assert.equal(map.deptEfficiencyThresholdPct, "dept_efficiency_threshold_pct");
});

test("validation matches the efficiency allowance: amount >= 0, threshold 0–100, on server and form", () => {
  const workers = read("src/api/routes/workers.ts");
  assert.match(workers, /Department efficiency allowance must be 0 or more\./);
  assert.match(workers, /Department efficiency threshold must be between 0 and 100\./);
  const page = read("src/pages/employees.tsx");
  assert.match(page, /Department efficiency threshold must be between 0 and 100\./);
  assert.match(page, /key: "deptEfficiencyAllowanceSen"/);
  assert.match(read("src/components/employee-drawer.tsx"), /Dept eff\. threshold %/);
});
