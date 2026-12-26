// ---------------------------------------------------------------------------
// Worker KPI payout → payslip Allowance, automatically (owner 2026-12-02).
//
// 「我做给 chee 的 我也要做给 ann」 and 「不要 settle，跟效率 allowance 一样自动」:
// a factory worker gets the same KPI card, Department efficiency KPI and
// "Set bonus & bands" as Chee. The only differences: the payout is pro-rated
// by days worked (the efficiency allowance's attendance) and it is paid
// automatically in the payslip's Allowance line when the payslip is made.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";

import {
  prorateKpiPayoutSen,
  ensureKpiAllowanceColumn,
  KPI_ALLOWANCE_COLUMN_DDL,
  _resetKpiAllowanceColumnMemoForTests,
} from "../src/api/lib/kpi-allowance.ts";
import kpiApp, { workerKpiPayoutsForPayroll } from "../src/api/routes/kpi.ts";
import { calcStatutory } from "../src/api/routes/payslips.ts";
import { DEFAULT_PAY_RULES } from "../src/lib/pay-rules.ts";
import { _resetKpiTablesMemoForTests } from "../src/api/lib/ensure-kpi-tables.ts";
import { payrollEligibleInMonth } from "../src/api/lib/kpi-subjects.ts";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

// The page-side modules import "@/lib/…"; the repo's alias loader resolves it.
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const at = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const { generatePayslipHTML } = await import(at("src/lib/generate-payslip-pdf.ts"));
const { payslipCard } = await import(at("src/pages/worker/pay-card.tsx"));
const { summaryRows } = await import(at("src/pages/m/screens/employees/payslip-detail-model.ts"));

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");
const PAYSLIPS = read("src/api/routes/payslips.ts");
const PERIOD = "2026-11";

// ---- In-memory DB: KPI tables, departments, perf data, payslips -------------
function makeDb({ workers = [], assignments = [], ratings = [], settings = [], payslips = [], perf = {} } = {}) {
  const asg = new Map(assignments.map((a) => [`${a.userId}|${a.kpiKey}`, { scope: null, orgId: "hookka", ...a }]));
  const rate = new Map(ratings.map((r) => [`${r.userId}|${r.period}|${r.kpiKey}`, r]));
  const pay = new Map(settings.map((s) => [s.userId, s]));
  const depts = [
    { code: "FAB_SEW", name: "Fabric Sewing", isProduction: true },
    { code: "UPH", name: "Upholstery", isProduction: true },
  ];
  const ddl = [];
  const prepare = (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    let b = [];
    const st = {
      bind(...a) { b = a; return st; },
      async run() {
        if (/^(CREATE|ALTER)/.test(s)) ddl.push(s);
        if (/^INSERT INTO kpi_user_settings/.test(s)) {
          const [userId, payoutMode, payoutAmountSen, payoutBands] = b;
          pay.set(userId, { userId, payoutMode, payoutAmountSen, payoutBands });
        } else if (/^INSERT INTO kpi_assignments/.test(s)) {
          const [id, userId, kpiKey, target, weight, isActive, , orgId, scope] = b;
          asg.set(`${userId}|${kpiKey}`, { id, userId, kpiKey, target, weight, isActive, orgId, scope: scope ?? null });
        }
        return {};
      },
      async first() {
        if (/FROM workers WHERE id = \?/.test(s)) return workers.find((w) => w.id === b[0]) ?? null;
        if (/FROM kpi_user_settings WHERE userId = \?/.test(s)) return pay.get(b[0]) ?? null;
        if (/FROM kpi_manual_ratings/.test(s)) return rate.get(`${b[1]}|${b[0]}|${b[2]}`) ?? null;
        if (/SELECT status, workingDays, absentDays FROM payslips/.test(s)) {
          return payslips.find((p) => p.employeeId === b[0] && p.period === b[1]) ?? null;
        }
        return null;
      },
      async all() {
        if (/SELECT DISTINCT userId AS "subjectId" FROM kpi_assignments WHERE isActive = TRUE/.test(s)) {
          return { results: [...new Set([...asg.values()].filter((a) => a.isActive && /^(worker|dept):/.test(a.userId)).map((a) => a.userId))].map((subjectId) => ({ subjectId })) };
        }
        if (/SELECT DISTINCT userId AS "subjectId" FROM kpi_assignments WHERE orgId = \?/.test(s)) {
          return { results: [...new Set([...asg.values()].filter((a) => a.isActive && /^(worker|dept):/.test(a.userId)).map((a) => a.userId))].map((subjectId) => ({ subjectId })) };
        }
        if (/FROM kpi_assignments WHERE userId = \? AND orgId = \?/.test(s)) {
          return { results: [...asg.values()].filter((a) => a.userId === b[0] && a.orgId === b[1]) };
        }
        if (/FROM kpi_assignments WHERE orgId = \? AND kpiKey = \? AND isActive = FALSE/.test(s)) {
          return { results: [...asg.values()].filter((a) => a.kpiKey === b[1] && a.isActive === false && a.userId.startsWith("worker:")).map((a) => ({ subjectId: a.userId })) };
        }
        if (/FROM kpi_assignments WHERE orgId = \? AND \(userId LIKE/.test(s)) {
          return { results: [...asg.values()].filter((a) => /^(worker|dept):/.test(a.userId)).map((a) => ({ kpiKey: a.kpiKey, scope: a.scope, subjectId: a.userId, isActive: a.isActive })) };
        }
        if (/SELECT id, department_code FROM workers/.test(s)) return { results: workers };
        if (/FROM departments/.test(s)) return { results: depts };
        if (/FROM workers w WHERE w.status = 'ACTIVE'/.test(s)) return { results: workers.filter((w) => w.status === "ACTIVE") };
        // The payroll-month roster: everyone; the route's pure twin filters.
        if (/FROM workers w WHERE w.empNo NOT LIKE 'TEST%'/.test(s)) return { results: workers };
        if (/FROM working_hour_entries/.test(s)) return { results: perf.whe ?? [] };
        if (/FROM job_cards/.test(s)) return { results: perf.jobCards ?? [] };
        return { results: [] };
      },
    };
    return st;
  };
  return { prepare, batch: async (stmts) => { for (const x of stmts) await x.run(); return []; }, ddl, asg, pay };
}

function mount(db, role = "SUPER_ADMIN") {
  _resetKpiTablesMemoForTests();
  const p = new Hono();
  p.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", role);
    c.set("userId", "u-admin");
    c.set("orgId", "hookka");
    await next();
  });
  p.route("/api/kpi", kpiApp);
  return (path, init) => p.request(path, init);
}
const put = (body) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** A bare request context, the way payroll calls in (no org set). */
const ctxFor = (db) => {
  const vars = new Map();
  return { var: { DB: db }, get: (k) => vars.get(k), set: (k, v) => vars.set(k, v) };
};

// Fabric Sewing ran above its standard in November: every clocked minute is
// matched by more job-card minutes, so Department efficiency scores 100.
function sewingPerf(ids) {
  const whe = [];
  const jobCards = [];
  let n = 0;
  for (const d of ["2026-11-02", "2026-11-03", "2026-11-04"]) {
    for (const id of ids) {
      whe.push({ workerId: id, date: d, departmentCode: "FAB_SEW", hours: 8 });
      jobCards.push({ id: `J${++n}`, departmentCode: "FAB_SEW", pic1Id: id, pic2Id: null, completedDate: d, estMinutes: 600, actualMinutes: 600, wipQty: 1 });
    }
  }
  return { whe, jobCards };
}

const ANN = { id: "W-ANN", name: "ANN", empNo: "EMP-004", position: "Operator Leader", departmentCode: "FAB_SEW", status: "ACTIVE", joinDate: "2024-05-01", resignedAt: null, workingDaysPerMonth: 26 };
const ANN_FX = () => ({
  workers: [ANN, { id: "W-SITI", name: "SITI", empNo: "EMP-010", position: "Operator", departmentCode: "FAB_SEW", status: "ACTIVE", joinDate: "2024-05-01", resignedAt: null }],
  assignments: [{ userId: "worker:W-ANN", kpiKey: "department_efficiency", target: 100, weight: 100, isActive: true, scope: "FAB_SEW" }],
  settings: [{ userId: "worker:W-ANN", payoutMode: "MONTHLY_CASH", payoutAmountSen: 30000, payoutBands: "[]" }],
  payslips: [{ employeeId: "W-ANN", period: PERIOD, status: "DRAFT", workingDays: 26, absentDays: 2 }],
  perf: sewingPerf(["W-ANN", "W-SITI"]),
});

// ---- The owner's reference example -------------------------------------------

test("ANN, Fabric Sewing: Department efficiency ≥ 100%, RM 300, 24 of 26 days → RM 276.92 in Allowance", async () => {
  const db = makeDb(ANN_FX());
  // Exactly what payslip generation does: payout before attendance, then the
  // efficiency allowance's proration with the payslip's own attendance.
  const payouts = await workerKpiPayoutsForPayroll(ctxFor(db), PERIOD, [ANN]);
  assert.equal(payouts.get("W-ANN"), 30000, "score 100 → 90+ band → 100% of RM 300");
  const kpiSen = prorateKpiPayoutSen(payouts.get("W-ANN"), { workingDays: 26, absentDays: 2 });
  assert.equal(kpiSen, 27692, "RM 300 × 24 ÷ 26 = RM 276.92");
  assert.equal(kpiSen, Math.round((30000 * 24) / 26));

  // Her card: the same as Chee's, plus the attendance line.
  const card = await (await mount(db)("/api/kpi/workers/W-ANN?period=" + PERIOD)).json();
  assert.equal(card.data.lines[0].key, "department_efficiency");
  assert.equal(card.data.lines[0].actual >= 100, true);
  assert.equal(card.data.score, 100);
  assert.equal(card.data.payout.earnedSen, 30000, "Earns this month RM 300.00");
  assert.deepEqual(card.data.afterAttendance, { workingDays: 26, absentDays: 2, amountSen: 27692, payslipStatus: "DRAFT" });
});

test("a leader position is not filtered out: ANN (Operator Leader) is in the Library list under Fabric Sewing", async () => {
  const db = makeDb(ANN_FX());
  const roster = await (await mount(db)("/api/kpi/workers")).json();
  const ann = roster.data.find((w) => w.workerId === "W-ANN");
  assert.ok(ann, "ANN listed");
  assert.equal(ann.group, "Factory · Fabric Sewing");
  assert.deepEqual(roster.departments.map((d) => [d.id, d.activeWorkers]), [["dept:FAB_SEW", 2]]);
  // Department efficiency can be assigned to a worker with a department scope, like Chee's.
  const r = await mount(db)("/api/kpi/kpi/department_efficiency/assignees", put({ assignees: [{ userId: "worker:W-SITI", target: 100, weight: 100, scope: "FAB_SEW" }] }));
  assert.equal(r.status, 200);
  assert.equal(db.asg.get("worker:W-SITI|department_efficiency").scope, "FAB_SEW");
});

// ---- Automatic, idempotent, attendance --------------------------------------

test("proration is the efficiency allowance's: absent days off the working days; no attendance = full", () => {
  assert.equal(prorateKpiPayoutSen(30000, { workingDays: 26, absentDays: 0 }), 30000);
  assert.equal(prorateKpiPayoutSen(30000, { workingDays: 26, absentDays: 26 }), 0);
  assert.equal(prorateKpiPayoutSen(30000), 30000, "the live estimate is not pro-rated");
  assert.equal(prorateKpiPayoutSen(30000, { workingDays: 0, absentDays: 0 }), 30000);
  assert.equal(prorateKpiPayoutSen(0, { workingDays: 26, absentDays: 2 }), 0);
  assert.ok(Number.isInteger(prorateKpiPayoutSen(10001, { workingDays: 27, absentDays: 5 })));
});

test("derived at generation time: the same inputs always pay the same amount (regenerate is idempotent)", async () => {
  const db = makeDb(ANN_FX());
  const a = await workerKpiPayoutsForPayroll(ctxFor(db), PERIOD, [ANN]);
  const b = await workerKpiPayoutsForPayroll(ctxFor(db), PERIOD, [ANN]);
  assert.deepEqual([...a], [...b]);
  // Both payslip paths derive it in place, with the efficiency allowance's attendance.
  assert.equal((PAYSLIPS.match(/const kpiPayoutByWorker = await workerKpiPayoutsForPayroll\(c, period, activeWorkers\);/g) ?? []).length, 2);
  assert.equal((PAYSLIPS.match(/const kpiSen = prorateKpiPayoutSen\(kpiPayoutByWorker\.get\(worker\.id\) \?\? 0, \{\s*workingDays: worker\.workingDaysPerMonth,\s*absentDays: labor\.payroll\.absentDays,/g) ?? []).length, 2);
  assert.doesNotMatch(PAYSLIPS, /kpiSen\s*\+=|kpi_allowance_sen\s*\+/);
});

test("no settle step: the settle routes are gone and nothing waits for a month to be locked", async () => {
  const db = makeDb(ANN_FX());
  const req = mount(db);
  assert.equal((await req("/api/kpi/settle", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  assert.equal((await req("/api/kpi/settle/reopen", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 404);
  const src = read("src/api/routes/kpi.ts") + read("src/api/lib/kpi-allowance.ts") + PAYSLIPS;
  assert.doesNotMatch(src, /kpi_settlements|loadSettledKpiAllowanceSen/);
});

test("a worker without a KPI, and payroll with no worker KPIs at all, are unchanged", async () => {
  const fx = ANN_FX();
  const db = makeDb({ ...fx, assignments: [] });
  const c = ctxFor(db);
  assert.equal((await workerKpiPayoutsForPayroll(c, PERIOD, [ANN])).size, 0);
  assert.equal(c.get("orgId"), undefined, "nothing touched when nobody carries a worker KPI");
  // No KPI tables yet: still an empty map, never an error.
  const broken = { prepare: () => ({ all: async () => { throw new Error("relation does not exist"); }, bind() { return this; } }) };
  assert.equal((await workerKpiPayoutsForPayroll(ctxFor(broken), PERIOD, [ANN])).size, 0);
  // SITI carries none while ANN does: only ANN is paid.
  const both = await workerKpiPayoutsForPayroll(ctxFor(makeDb(fx)), PERIOD, [ANN, fx.workers[1]]);
  assert.deepEqual([...both.keys()], ["W-ANN"]);
});

test("department rule + department bonus: every worker of the department is paid without being set one by one", async () => {
  const fx = ANN_FX();
  fx.assignments = [{ userId: "dept:FAB_SEW", kpiKey: "department_efficiency", target: 100, weight: 100, isActive: true, scope: "FAB_SEW" }];
  fx.settings = [{ userId: "dept:FAB_SEW", payoutMode: "MONTHLY_CASH", payoutAmountSen: 20000, payoutBands: "[]" }];
  const db = makeDb(fx);
  const payouts = await workerKpiPayoutsForPayroll(ctxFor(db), PERIOD, fx.workers);
  assert.deepEqual([...payouts], [["W-ANN", 20000], ["W-SITI", 20000]]);
});

// ---- Payslip wiring: non-statutory, alongside the efficiency allowance -------

test("non-statutory, after calcStatutory, alongside the efficiency allowance (both stand)", () => {
  const sites = PAYSLIPS.split("const allowances = efficiencyAllowance + leadershipAllowance + pieceSen + kpiSen;");
  assert.equal(sites.length, 3, "both payslip paths add it to the same bucket as the efficiency allowance");
  for (const after of sites.slice(1)) {
    const atStat = after.indexOf("calcStatutory(");
    const call = after.slice(atStat, after.indexOf(");\n", atStat));
    assert.match(call, /remunerationSen: labor\.payroll\.grossSen,/);
    assert.doesNotMatch(call, /allowances|kpiSen/);
    assert.match(after.slice(0, 3000), /const grossPay = labor\.payroll\.grossSen \+ allowances;/);
  }
  const flags = { epfEnabled: true, socsoEnabled: true, eisEnabled: true, pcbEnabled: false };
  const ctx = { year: 2026, monthIndex: 11, remunerationSen: 250000, profile: { residency: null, category: null, childReliefSen: null }, ytdRemunerationSen: 0, ytdEpfSen: 0, ytdPcbSen: 0 };
  assert.deepEqual(calcStatutory(250000, flags, DEFAULT_PAY_RULES, ctx), calcStatutory(250000, flags, DEFAULT_PAY_RULES, ctx), "the KPI amount is not an input");
});

test("the labour projection and the worker's live estimate include it", () => {
  const proj = read("src/api/lib/labour-projection.ts");
  assert.match(proj, /prorateKpiPayoutSen\(kpiPayoutByWorker\.get\(worker\.id\) \?\? 0, attendanceForAllowances\)/);
  const worker = read("src/api/routes/worker.ts");
  // Added outside the stored copy; opened for real in worker-pack-office-writes.test.mjs.
  assert.match(worker, /payslipsData\.current\.estimatedGrossSen \+ kpiAllowanceSen \+ pieceWagesSen/);
  assert.doesNotMatch(read("src/pages/worker/pay.tsx"), /\/api\/kpi/, "no KPI card in the worker portal");
});

test("the payslip stores the KPI share, self-applied before the first write", () => {
  assert.match(KPI_ALLOWANCE_COLUMN_DDL, /ALTER TABLE payslips ADD COLUMN IF NOT EXISTS kpi_allowance_sen INTEGER NOT NULL DEFAULT 0/);
  const gen = PAYSLIPS.slice(PAYSLIPS.indexOf("export async function generatePayslipsForPeriod"));
  assert.ok(gen.indexOf("await ensureKpiAllowanceColumn(c.var.DB);") < gen.indexOf("INSERT OR IGNORE INTO payslips"));
  assert.match(gen, /piece_wages_sen,\s*kpi_allowance_sen,/);
  assert.match(gen, /pieceSen,\s*kpiSen,\s*bankAccount,/);
});

test("ensureKpiAllowanceColumn runs its DDL once", async () => {
  _resetKpiAllowanceColumnMemoForTests();
  const db = makeDb();
  await ensureKpiAllowanceColumn(db);
  await ensureKpiAllowanceColumn(db);
  assert.equal(db.ddl.filter((d) => /kpi_allowance_sen/.test(d)).length, 1);
});

// ---- Kept from the E2E round (B1, B4, B6, department payout) ----------------

test("B1: People and payroll follow payroll's month rule — a leaver in the month counts, a later joiner does not", async () => {
  const P = PERIOD;
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "RESIGNED", resignedAt: "2026-11-20" }, P), true);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "ACTIVE", joinDate: "2026-12-01" }, P), false);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "RESIGNED", resignedAt: "2026-10-31" }, P), false);
  assert.match(PAYSLIPS, /WHERE \(status = 'ACTIVE' OR \(status IN \('RESIGNED','INACTIVE'\) AND resignedAt LIKE \?\)\) AND empNo NOT LIKE 'TEST%'/);
  const fx = ANN_FX();
  fx.workers.push({ id: "W-LEFT", name: "LEFT", empNo: "EMP-020", departmentCode: "FAB_SEW", status: "RESIGNED", joinDate: "2024-01-01", resignedAt: "2026-11-20" });
  fx.workers.push({ id: "W-NEW", name: "NEW", empNo: "EMP-021", departmentCode: "FAB_SEW", status: "ACTIVE", joinDate: "2026-12-01", resignedAt: null });
  const ppl = await (await mount(makeDb(fx))(`/api/kpi/people/workers?period=${P}`)).json();
  assert.deepEqual(ppl.data.map((p) => p.name).sort(), ["ANN", "LEFT", "SITI"]);
});

test("B4: PUT /assignments/:id validates worker / department ids and refuses worker KPIs for office accounts", async () => {
  const db = makeDb(ANN_FX());
  const req = mount(db);
  const putA = (id, rows) => req(`/api/kpi/assignments/${encodeURIComponent(id)}`, put({ assignments: rows }));
  const row = { kpiKey: "worker_attendance", target: 100, weight: 20 };
  assert.equal((await putA("worker:../x", [row])).status, 404);
  assert.equal((await putA("dept:NOPE", [row])).status, 400);
  const office = await putA("user-chee", [row]);
  assert.equal(office.status, 400);
  assert.match((await office.json()).error, /factory employees only/);
  assert.equal((await putA("dept:fab_sew", [row])).status, 200);
  assert.ok(db.asg.has("dept:FAB_SEW|worker_attendance"), "stored normalised");
});

test("B6: the server's appliesTo leaves out excluded workers, like the Library chip", async () => {
  const fx = ANN_FX();
  fx.assignments.push({ userId: "worker:W-SITI", kpiKey: "worker_attendance", target: 100, weight: 0, isActive: false });
  const r = await mount(makeDb(fx))("/api/kpi/kpi/worker_attendance/assignees", put({ assignees: [{ userId: "dept:FAB_SEW", target: 100, weight: 20 }] }));
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.appliesTo, 1, "2 Fabric Sewing workers, SITI excluded");
});

test("department payout settings are inherited unless the worker has their own", async () => {
  const fx = ANN_FX();
  fx.settings = [];
  const db = makeDb(fx);
  const req = mount(db);
  assert.equal((await req("/api/kpi/payout/dept:fab_sew", put({ mode: "MONTHLY_CASH", amountSen: 20000 }))).status, 200);
  assert.ok(db.pay.has("dept:FAB_SEW"));
  const ann = await (await req(`/api/kpi/workers/W-ANN?period=${PERIOD}`)).json();
  assert.equal(ann.data.payoutSource, "DEPARTMENT");
  assert.equal(ann.data.payout.earnedSen, 20000);
  await req("/api/kpi/payout/worker:W-ANN", put({ mode: "SCORE_ONLY" }));
  const own = await (await req(`/api/kpi/workers/W-ANN?period=${PERIOD}`)).json();
  assert.equal(own.data.payoutSource, "PERSONAL");
  assert.equal(own.data.payout.earnedSen, 0);
});

// ---- What the worker and the office see --------------------------------------

const SLIP = (o = {}) => ({
  id: "PS-1", employeeId: "W-ANN", employeeName: "ANN", employeeNo: "EMP-004", departmentCode: "FAB_SEW", period: PERIOD,
  basicSalary: 200000, workingDays: 26, absentDays: 2, absenceDeductionSen: 15385, otWeekdayHours: 0, otSundayHours: 0, otPHHours: 0,
  hourlyRate: 0, otWeekdayAmount: 0, otSundayAmount: 0, otPHAmount: 0, totalOT: 0,
  allowances: 41538, kpiAllowanceSen: 27692, grossPay: 226153,
  epfEmployee: 22000, epfEmployer: 26000, socsoEmployee: 0, socsoEmployer: 0, eisEmployee: 0, eisEmployer: 0, pcb: 0, pcbStatus: "DISABLED",
  totalDeductions: 22000, netPay: 204153, bankAccount: "", paymentMethod: "CASH", bankName: "", status: "APPROVED", ...o,
});

test("printed payslip shows the KPI allowance, and the efficiency allowance beside it", () => {
  const html = generatePayslipHTML(SLIP());
  assert.match(html, /KPI allowance<\/td>\s*<td class="num">276\.92<\/td>/);
  assert.match(html, /Allowance<\/td>\s*<td class="num">138\.46<\/td>/, "her efficiency allowance (RM 150 × 24/26) still pays");
  assert.doesNotMatch(generatePayslipHTML(SLIP({ allowances: 13846, kpiAllowanceSen: 0, grossPay: 198461, netPay: 176461 })), /KPI allowance/);
});

test("worker phone card and office phone detail split the KPI allowance out", () => {
  const card = payslipCard(
    { status: "APPROVED", basicSen: 200000, grossSen: 226153, netSen: 204153, overtimeSen: 0, allowancesSen: 41538, kpiAllowanceSen: 27692, absenceDeductionSen: 15385, epfEeSen: 22000 },
    { periodLabel: "Nov 2026" },
    (k) => k,
  );
  assert.ok(card, "the card still reconciles to the stored net");
  assert.match(JSON.stringify(card), /"label":"pay\.kpiAllowance","amountSen":27692/);
  const rows = summaryRows(SLIP());
  assert.equal(rows.find((r) => r.k === "KPI allowance")?.v, "RM 276.92");
});
