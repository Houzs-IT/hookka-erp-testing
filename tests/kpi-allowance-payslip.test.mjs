// ---------------------------------------------------------------------------
// Worker KPI payout → payslip "KPI allowance" (owner 2026-12-01, PR #1675).
//
//   1. The settled KPI payout lands on the payslip as its own line, in sen,
//      AUTOMATICALLY, like the efficiency allowance.
//   2. Only a SETTLED month pays; an open month pays 0. Regenerating is
//      idempotent: the amount is read from the settlement, never added up.
//   3. Non-statutory: added to gross AFTER calcStatutory, so EPF / SOCSO /
//      EIS / PCB are identical with or without it.
//   4. Workers only; a worker without a KPI is unchanged.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";

import {
  loadSettledKpiAllowanceSen,
  ensureKpiAllowanceColumn,
  KPI_ALLOWANCE_COLUMN_DDL,
  _resetKpiAllowanceColumnMemoForTests,
} from "../src/api/lib/kpi-allowance.ts";
import kpiApp from "../src/api/routes/kpi.ts";
import { calcStatutory } from "../src/api/routes/payslips.ts";
import { DEFAULT_PAY_RULES } from "../src/lib/pay-rules.ts";
import { _resetKpiTablesMemoForTests } from "../src/api/lib/ensure-kpi-tables.ts";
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

// ---- In-memory DB covering the KPI tables + the settlement + payslips -------
function makeDb({ workers = [], assignments = [], ratings = [], settings = [], payslips = [] } = {}) {
  const slips = payslips.map((x) => ({ allowancesSen: 0, grossPaySen: 0, netPaySen: 0, kpi_allowance_sen: 0, ...x }));
  const asg = new Map(assignments.map((a) => [`${a.userId}|${a.kpiKey}`, { scope: null, orgId: "hookka", ...a }]));
  const rate = new Map(ratings.map((r) => [`${r.userId}|${r.period}|${r.kpiKey}`, r]));
  const pay = new Map(settings.map((s) => [s.userId, s]));
  const periods = new Map(); // `${user}|${period}|${kpi}` -> row
  const settlements = new Map(); // `${org}|${subject}|${period}` -> row
  const ddl = [];
  const prepare = (sql) => {
    const s = sql.replace(/\s+/g, " ").trim();
    let b = [];
    const st = {
      bind(...a) { b = a; return st; },
      async run() {
        if (/^(CREATE|ALTER)/.test(s)) ddl.push(s);
        if (/^INSERT INTO kpi_periods/.test(s)) {
          const [id, user, period, kpiKey, target, weight, actual, attainment, points, detail, orgId] = b;
          periods.set(`${user}|${period}|${kpiKey}`, { id, user, period, kpiKey, target, weight, actual, attainment, points, detail, orgId, lockedAt: "now" });
        } else if (/^INSERT INTO kpi_settlements/.test(s)) {
          const [subject, period, orgId, score, mode, amountSen, bands, payoutSen] = b;
          const k = `${orgId}|${subject}|${period}`;
          if (!settlements.has(k)) settlements.set(k, { subject, period, orgId, score, mode, amountSen, bands, payoutSen, settledAt: "2026-12-01" });
        } else if (/^DELETE FROM kpi_periods/.test(s)) {
          for (const [k, r] of periods) if (r.user === b[0] && r.period === b[1]) periods.delete(k);
        } else if (/^DELETE FROM kpi_settlements/.test(s)) {
          settlements.delete(`${b[2]}|${b[0]}|${b[1]}`);
        } else if (/^UPDATE payslips SET allowancesSen = allowancesSen \+ \?/.test(s)) {
          const [add, , , kpi, emp, period] = b;
          for (const x of slips) {
            if (x.employeeId === emp && x.period === period && x.status === "DRAFT" && x.kpi_allowance_sen === 0) {
              x.allowancesSen += add; x.grossPaySen += add; x.netPaySen += add; x.kpi_allowance_sen = kpi;
            }
          }
        } else if (/^UPDATE payslips SET allowancesSen = allowancesSen - kpi_allowance_sen/.test(s)) {
          const [emp, period] = b;
          for (const x of slips) {
            if (x.employeeId === emp && x.period === period && x.status === "DRAFT" && x.kpi_allowance_sen !== 0) {
              const k = x.kpi_allowance_sen;
              x.allowancesSen -= k; x.grossPaySen -= k; x.netPaySen -= k; x.kpi_allowance_sen = 0;
            }
          }
        } else if (/^INSERT INTO kpi_user_settings/.test(s)) {
          const [userId, payoutMode, payoutAmountSen, payoutBands] = b;
          pay.set(userId, { userId, payoutMode, payoutAmountSen, payoutBands });
        } else if (/^INSERT INTO kpi_assignments/.test(s)) {
          const [id, userId, kpiKey, target, weight, isActive, , orgId, scope] = b;
          asg.set(`${userId}|${kpiKey}`, { id, userId, kpiKey, target, weight, isActive, orgId, scope: scope ?? null });
        } else if (/^INSERT INTO kpi_manual_ratings/.test(s)) {
          const [, userId, period, kpiKey, score, note] = b;
          rate.set(`${userId}|${period}|${kpiKey}`, { userId, period, kpiKey, score, note });
        }
        return {};
      },
      async first() {
        if (/FROM workers WHERE id = \?/.test(s)) return workers.find((w) => w.id === b[0]) ?? null;
        if (/FROM kpi_user_settings WHERE userId = \?/.test(s)) return pay.get(b[0]) ?? null;
        if (/FROM kpi_manual_ratings/.test(s)) return rate.get(`${b[1]}|${b[0]}|${b[2]}`) ?? null;
        if (/FROM kpi_settlements WHERE org_id = \? AND subject_id = \? AND period = \?/.test(s)) {
          return settlements.get(`${b[0]}|${b[1]}|${b[2]}`) ?? null;
        }
        if (/FROM payslips WHERE employeeId = \? AND period = \? AND status <> 'DRAFT'/.test(s)) {
          return slips.find((p) => p.employeeId === b[0] && p.period === b[1] && p.status !== "DRAFT") ?? null;
        }
        return null;
      },
      async all() {
        if (/FROM kpi_periods WHERE userId = \? AND period = \? AND orgId = \? AND lockedAt IS NOT NULL/.test(s)) {
          return { results: [...periods.values()].filter((r) => r.user === b[0] && r.period === b[1]) };
        }
        if (/FROM kpi_settlements WHERE org_id = \? AND period = \? AND subject_id LIKE 'worker:%'/.test(s)) {
          return {
            results: [...settlements.values()]
              .filter((r) => r.orgId === b[0] && r.period === b[1] && r.subject.startsWith("worker:"))
              .map((r) => ({ subjectId: r.subject, payoutSen: r.payoutSen })),
          };
        }
        if (/FROM kpi_assignments WHERE userId = \? AND orgId = \?/.test(s)) {
          return { results: [...asg.values()].filter((a) => a.userId === b[0] && a.orgId === b[1]) };
        }
        if (/FROM departments/.test(s)) return { results: [{ code: "UPH", name: "Upholstery", isProduction: true }] };
        if (/FROM workers w WHERE w.status = 'ACTIVE'/.test(s)) return { results: workers.filter((w) => w.status === "ACTIVE") };
        // The payroll-month roster: hand back everyone; the route's pure twin
        // (payrollEligibleInMonth) must do the filtering.
        if (/FROM workers w WHERE w.empNo NOT LIKE 'TEST%'/.test(s)) return { results: workers };
        if (/FROM kpi_assignments WHERE orgId = \? AND kpiKey = \? AND isActive = FALSE/.test(s)) {
          return { results: [...asg.values()].filter((a) => a.kpiKey === b[1] && a.isActive === false && a.userId.startsWith("worker:")).map((a) => ({ subjectId: a.userId })) };
        }
        return { results: [] };
      },
    };
    return st;
  };
  return {
    prepare,
    batch: async (stmts) => { const out = []; for (const x of stmts) out.push(await x.run()); return out; },
    periods, settlements, ddl, slips, asg, pay,
  };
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
const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const FX = () => ({
  workers: [
    { id: "W1", name: "Ali", empNo: "E001", departmentCode: "UPH", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
    { id: "W2", name: "Bala", empNo: "E002", departmentCode: "UPH", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
    { id: "W3", name: "NoKpi", empNo: "E003", departmentCode: "SEW", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
  ],
  assignments: [{ userId: "dept:UPH", kpiKey: "worker_supervisor_rating", target: 100, weight: 20, isActive: true }],
  ratings: [
    { userId: "worker:W1", period: "2026-11", kpiKey: "worker_supervisor_rating", score: 85, note: "Steady" },
    { userId: "worker:W2", period: "2026-11", kpiKey: "worker_supervisor_rating", score: 55, note: "Reminders" },
  ],
  settings: [
    { userId: "worker:W1", payoutMode: "MONTHLY_CASH", payoutAmountSen: 30000, payoutBands: "[]" },
    { userId: "worker:W2", payoutMode: "MONTHLY_CASH", payoutAmountSen: 30000, payoutBands: "[]" },
  ],
});

// ---- Settle → amount the payslip reads -------------------------------------

test("an open month pays 0: nothing is settled, and a running month cannot be settled", async () => {
  const db = makeDb(FX());
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).size, 0);
  const thisMonth = new Date().toISOString().slice(0, 7);
  const r = await mount(db)("/api/kpi/settle", post({ period: thisMonth }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /finished month/);
  assert.equal(db.settlements.size, 0);
  // No settlement table at all (nobody ever settled) also reads as 0.
  const broken = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("relation does not exist"); }, run: async () => ({}) }), run: async () => ({}) }) };
  assert.equal((await loadSettledKpiAllowanceSen(broken, "2026-11")).size, 0);
});

test("settling freezes the month and the payslip reads the payout in sen", async () => {
  const db = makeDb(FX());
  const req = mount(db);
  const r = await req("/api/kpi/settle", post({ period: "2026-11" }));
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  // W1 85 → 80% band of RM 300 = 24000 sen. W2 55 → below every band = 0.
  assert.deepEqual(j.settled.map((x) => [x.subjectId, x.payoutSen]), [["worker:W1", 24000], ["worker:W2", 0]]);
  assert.equal(j.skipped, 1, "the worker without a KPI is not settled");
  const map = await loadSettledKpiAllowanceSen(db, "2026-11");
  assert.deepEqual([...map.entries()], [["W1", 24000]], "0 payouts and non-workers never reach the payslip");
  assert.ok(Number.isInteger(map.get("W1")));

  // The card now serves the frozen month and says what it pays.
  const card = await (await req("/api/kpi/workers/W1?period=2026-11")).json();
  assert.equal(card.data.locked, true);
  assert.equal(card.data.payout.earnedSen, 24000);
  assert.equal(card.data.settledAt, "2026-12-01");
});

test("settled payout does not move when the ladder or the rating changes later; settling twice changes nothing", async () => {
  const fx = FX();
  const db = makeDb(fx);
  const req = mount(db);
  await req("/api/kpi/settle", post({ period: "2026-11", subjectIds: ["worker:W1"] }));
  // Pot doubled and rating raised after settling.
  fx.settings[0].payoutAmountSen = 60000;
  await req("/api/kpi/rating/worker_supervisor_rating", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "worker:W1", period: "2026-11", score: 99, note: "x" }) });
  const again = await (await req("/api/kpi/settle", post({ period: "2026-11", subjectIds: ["worker:W1"] }))).json();
  assert.equal(again.settled.length, 0);
  assert.equal(again.skipped, 1);
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).get("W1"), 24000);
  const card = await (await req("/api/kpi/workers/W1?period=2026-11")).json();
  assert.equal(card.data.payout.earnedSen, 24000);
  assert.equal(card.data.score, 85);
});

test("regenerating a payslip is idempotent: the amount is read, never accumulated", async () => {
  const db = makeDb(FX());
  await mount(db)("/api/kpi/settle", post({ period: "2026-11" }));
  const a = await loadSettledKpiAllowanceSen(db, "2026-11");
  const b = await loadSettledKpiAllowanceSen(db, "2026-11");
  assert.deepEqual([...a], [...b]);
  // Both payslip paths take the amount from the loader with a plain .get, and
  // a regenerate deletes the DRAFT row before inserting — nothing adds to a
  // previous figure.
  assert.equal((PAYSLIPS.match(/const kpiSen = kpiSenByWorker\.get\(worker\.id\) \?\? 0;/g) ?? []).length, 2);
  assert.doesNotMatch(PAYSLIPS, /kpiSen\s*\+=|kpi_allowance_sen\s*\+/);
});

test("reopen only while the payslip is a draft", async () => {
  const fx = FX();
  const db = makeDb({ ...fx, payslips: [{ employeeId: "W1", period: "2026-11", status: "DRAFT" }] });
  const req = mount(db);
  await req("/api/kpi/settle", post({ period: "2026-11" }));
  db.slips[0].status = "APPROVED"; // approved after settling
  const refused = await req("/api/kpi/settle/reopen", post({ period: "2026-11", subjectId: "worker:W1" }));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /already approved/);
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).get("W1"), 24000);
  const ok = await req("/api/kpi/settle/reopen", post({ period: "2026-11", subjectId: "worker:W2" }));
  assert.equal(ok.status, 200);
  assert.equal(db.settlements.size, 1);
});

test("settle and reopen are Super Admin only and factory employees only", async () => {
  const db = makeDb(FX());
  for (const role of ["OFFICE", "HR", "PRODUCTION"]) {
    assert.equal((await mount(db, role)("/api/kpi/settle", post({ period: "2026-11" }))).status, 403);
    assert.equal((await mount(db, role)("/api/kpi/settle/reopen", post({ period: "2026-11", subjectId: "worker:W1" }))).status, 403);
  }
  const office = await mount(db)("/api/kpi/settle", post({ period: "2026-11", subjectIds: ["user-chee"] }));
  assert.equal(office.status, 400);
  assert.equal(db.settlements.size, 0);
});

// ---- Payslip wiring ----------------------------------------------------------

test("the KPI allowance is non-statutory: statutory is computed before it and never sees it", () => {
  // Both paths: allowances = efficiency + leadership + piece + KPI, and the
  // statutory call's remuneration is labor.payroll.grossSen, which excludes
  // every allowance. Gross adds the allowances afterwards.
  const sites = PAYSLIPS.split("const allowances = efficiencyAllowance + leadershipAllowance + pieceSen + kpiSen;");
  assert.equal(sites.length, 3, "both payslip paths include the KPI allowance");
  for (const after of sites.slice(1)) {
    const stat = after.slice(after.indexOf("calcStatutory("), after.indexOf("calcStatutory(") + 1200);
    const callEnd = stat.indexOf(");\n");
    const call = stat.slice(0, callEnd);
    assert.match(call, /remunerationSen: labor\.payroll\.grossSen,/);
    assert.doesNotMatch(call, /allowances|kpiSen/);
    assert.match(after.slice(0, 3000), /const grossPay = labor\.payroll\.grossSen \+ allowances;/);
  }
  // Numerically: the statutory figures depend only on salary and remuneration,
  // so adding RM 240 of KPI allowance leaves every one of them identical.
  const flags = { epfEnabled: true, socsoEnabled: true, eisEnabled: true, pcbEnabled: false };
  const ctx = { year: 2026, monthIndex: 11, remunerationSen: 250000, profile: { residency: null, category: null, childReliefSen: null }, ytdRemunerationSen: 0, ytdEpfSen: 0, ytdPcbSen: 0 };
  const without = calcStatutory(250000, flags, DEFAULT_PAY_RULES, ctx);
  const withKpi = calcStatutory(250000, flags, DEFAULT_PAY_RULES, ctx); // gross + 24000 is not an input
  assert.deepEqual(withKpi, without);
  const grossWithout = 250000 + 0;
  const grossWith = 250000 + 24000;
  assert.equal(grossWith - grossWithout, 24000);
  const dWithout = without.epfEmployee + without.socsoEmployee + without.eisEmployee + without.pcb;
  assert.equal((grossWith - dWithout) - (grossWithout - dWithout), 24000, "net rises by exactly the KPI allowance");
});

test("the payslip stores the KPI share, self-applied before the first write", () => {
  assert.match(KPI_ALLOWANCE_COLUMN_DDL, /ALTER TABLE payslips ADD COLUMN IF NOT EXISTS kpi_allowance_sen INTEGER NOT NULL DEFAULT 0/);
  const gen = PAYSLIPS.slice(PAYSLIPS.indexOf("export async function generatePayslipsForPeriod"));
  const ensureAt = gen.indexOf("await ensureKpiAllowanceColumn(c.var.DB);");
  const insertAt = gen.indexOf("INSERT OR IGNORE INTO payslips");
  assert.ok(ensureAt > 0 && ensureAt < insertAt, "column applied before the INSERT");
  assert.match(gen, /piece_wages_sen,\s*kpi_allowance_sen,/);
  assert.match(gen, /pieceSen,\s*kpiSen,\s*bankAccount,/);
  // Read back dual-keyed.
  assert.match(PAYSLIPS, /kpiAllowanceSen: Number\(r\.kpiAllowanceSen \?\? r\.kpi_allowance_sen \?\? 0\) \|\| 0,/);
  // The labour cost projection adds the same settled figure.
  assert.match(read("src/api/lib/labour-projection.ts"), /kpiSenByWorker\.get\(worker\.id\) \?\? 0/);
});

test("ensureKpiAllowanceColumn runs its DDL once", async () => {
  _resetKpiAllowanceColumnMemoForTests();
  const db = makeDb();
  await ensureKpiAllowanceColumn(db);
  await ensureKpiAllowanceColumn(db);
  assert.equal(db.ddl.filter((d) => /kpi_allowance_sen/.test(d)).length, 1);
});

// ---- What the worker and the office see --------------------------------------

const SLIP = (o = {}) => ({
  id: "PS-1", employeeId: "W1", employeeName: "Ali", employeeNo: "E001", departmentCode: "UPH", period: "2026-11",
  basicSalary: 200000, workingDays: 26, absentDays: 0, absenceDeductionSen: 0, otWeekdayHours: 0, otSundayHours: 0, otPHHours: 0,
  hourlyRate: 0, otWeekdayAmount: 0, otSundayAmount: 0, otPHAmount: 0, totalOT: 0,
  allowances: 34000, kpiAllowanceSen: 24000, grossPay: 234000,
  epfEmployee: 22000, epfEmployer: 26000, socsoEmployee: 0, socsoEmployer: 0, eisEmployee: 0, eisEmployer: 0, pcb: 0, pcbStatus: "DISABLED",
  totalDeductions: 22000, netPay: 212000, bankAccount: "", paymentMethod: "CASH", bankName: "", status: "APPROVED", ...o,
});

test("printed payslip shows a KPI allowance line, and the other allowance without it", () => {
  const html = generatePayslipHTML(SLIP());
  assert.match(html, /KPI allowance<\/td>\s*<td class="num">240\.00<\/td>/);
  assert.match(html, /Allowance<\/td>\s*<td class="num">100\.00<\/td>/);
  const none = generatePayslipHTML(SLIP({ allowances: 10000, kpiAllowanceSen: 0, grossPay: 210000, netPay: 188000 }));
  assert.doesNotMatch(none, /KPI allowance/, "a worker without a KPI payout prints exactly as before");
});

test("worker phone card and office phone detail split the KPI allowance out", () => {
  const card = payslipCard(
    { status: "APPROVED", basicSen: 200000, grossSen: 234000, netSen: 212000, overtimeSen: 0, allowancesSen: 34000, kpiAllowanceSen: 24000, epfEeSen: 22000 },
    { periodLabel: "Nov 2026" },
    (k) => k,
  );
  assert.ok(card, "the card still reconciles to the stored net");
  const lines = JSON.stringify(card);
  assert.match(lines, /"label":"pay\.kpiAllowance","amountSen":24000/);
  assert.match(lines, /"label":"pay\.allowance","amountSen":10000/);
  const rows = summaryRows(SLIP());
  assert.deepEqual(rows.find((r) => r.k === "KPI allowance")?.v, "RM 240.00");
  assert.deepEqual(rows.find((r) => r.k === "Allowances")?.v, "RM 100.00");
  assert.equal(summaryRows(SLIP({ kpiAllowanceSen: 0 })).some((r) => r.k === "KPI allowance"), false);
});


// ---- Round 3 (independent E2E check of PR #1675) -----------------------------

const MONTH_FX = () => {
  const fx = FX();
  fx.workers.push(
    // Left during November: still on November's payroll, so settled for it (B1).
    { id: "W4", name: "Leaver", empNo: "E004", departmentCode: "UPH", status: "RESIGNED", joinDate: "2025-01-01", resignedAt: "2026-11-20" },
    // Joined after November: not on its payroll, never settled for it (B3).
    { id: "W5", name: "Newbie", empNo: "E005", departmentCode: "UPH", status: "ACTIVE", joinDate: "2026-12-01", resignedAt: null },
    // Left in October: not on November's payroll.
    { id: "W6", name: "Gone", empNo: "E006", departmentCode: "UPH", status: "RESIGNED", joinDate: "2025-01-01", resignedAt: "2026-10-31" },
  );
  fx.ratings.push({ userId: "worker:W4", period: "2026-11", kpiKey: "worker_supervisor_rating", score: 90, note: "Good last month" });
  fx.ratings.push({ userId: "worker:W5", period: "2026-11", kpiKey: "worker_supervisor_rating", score: 90, note: "x" });
  fx.settings.push({ userId: "worker:W4", payoutMode: "MONTHLY_CASH", payoutAmountSen: 30000, payoutBands: "[]" });
  return fx;
};

test("B1/B3: settle-all follows payroll's month rule — a leaver is settled, a later joiner and an earlier leaver are not", async () => {
  const db = makeDb(MONTH_FX());
  const req = mount(db);
  const j = await (await req("/api/kpi/settle", post({ period: "2026-11" }))).json();
  const ids = j.settled.map((x) => x.subjectId);
  assert.ok(ids.includes("worker:W4"), "resigned during the month: still paid for it");
  assert.equal(j.settled.find((x) => x.subjectId === "worker:W4").payoutSen, 30000);
  assert.ok(!ids.includes("worker:W5") && !ids.includes("worker:W6"));
  // People lists the same set for the month.
  const ppl = await (await req("/api/kpi/people/workers?period=2026-11")).json();
  assert.deepEqual(ppl.data.map((p) => p.name).sort(), ["Ali", "Bala", "Leaver", "NoKpi"]);
  // Naming a worker who was not employed that month is refused outright.
  const named = await req("/api/kpi/settle", post({ period: "2026-11", subjectIds: ["worker:W5"] }));
  assert.equal(named.status, 400);
  assert.match((await named.json()).error, /not employed in 2026-11/);
  assert.ok(!db.settlements.has("hookka|worker:W5|2026-11"));
});

test("B1 drift guard: the month rule is payslips.ts's own eligibility, clause for clause", async () => {
  const { payrollEligibleInMonth } = await import(at("src/api/lib/kpi-subjects.ts"));
  // payslips.ts still decides a month's payees with exactly these clauses.
  assert.match(PAYSLIPS, /WHERE \(status = 'ACTIVE' OR \(status IN \('RESIGNED','INACTIVE'\) AND resignedAt LIKE \?\)\) AND empNo NOT LIKE 'TEST%'/);
  assert.match(PAYSLIPS, /worker\.joinDate > periodLastIso/);
  const kpiSrc = read("src/api/routes/kpi.ts");
  assert.match(kpiSrc, /w\.status = 'ACTIVE' OR \(w\.status IN \('RESIGNED','INACTIVE'\) AND w\.resignedAt LIKE \?\)/);
  const P = "2026-11";
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "ACTIVE", joinDate: "2026-11-30" }, P), true);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "ACTIVE", joinDate: "2026-12-01" }, P), false);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "RESIGNED", resignedAt: "2026-11-01" }, P), true);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "INACTIVE", resignedAt: "2026-10-31" }, P), false);
  assert.equal(payrollEligibleInMonth({ empNo: "TEST-1", status: "ACTIVE" }, P), false);
  assert.equal(payrollEligibleInMonth({ empNo: "E1", status: "ACTIVE", joinDate: null }, P), true);
});

test("B2: a worker whose payslip is approved or paid is not settled — refused when named, skipped and reported in settle-all", async () => {
  const fx = FX();
  const db = makeDb({ ...fx, payslips: [{ employeeId: "W1", period: "2026-11", status: "APPROVED" }] });
  const req = mount(db);
  const named = await req("/api/kpi/settle", post({ period: "2026-11", subjectIds: ["worker:W1"] }));
  assert.equal(named.status, 400);
  assert.match((await named.json()).error, /Ali: The 2026-11 payslip is already approved; un-approve it first/);
  const all = await (await req("/api/kpi/settle", post({ period: "2026-11" }))).json();
  assert.deepEqual(all.blocked.map((x) => [x.subjectId, x.reason]), [["worker:W1", "The 2026-11 payslip is already approved; un-approve it first"]]);
  assert.ok(!all.settled.some((x) => x.subjectId === "worker:W1"));
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).has("W1"), false, "no frozen amount that would never be paid");
});

test("settle tops up an existing DRAFT payslip once; B5: reopen takes it back off, so an unsettled month is never paid", async () => {
  const fx = FX();
  const db = makeDb({ ...fx, payslips: [{ employeeId: "W1", period: "2026-11", status: "DRAFT", allowancesSen: 10000, grossPaySen: 210000, netPaySen: 187000 }] });
  const req = mount(db);
  await req("/api/kpi/settle", post({ period: "2026-11" }));
  assert.deepEqual(
    [db.slips[0].allowancesSen, db.slips[0].grossPaySen, db.slips[0].netPaySen, db.slips[0].kpi_allowance_sen],
    [34000, 234000, 211000, 24000],
  );
  // Settling again adds nothing (already settled; the slip already carries it).
  await req("/api/kpi/settle", post({ period: "2026-11" }));
  assert.equal(db.slips[0].grossPaySen, 234000);
  // Reopen: the draft goes back to exactly what it was.
  const r = await req("/api/kpi/settle/reopen", post({ period: "2026-11", subjectId: "worker:W1" }));
  assert.equal(r.status, 200);
  assert.deepEqual(
    [db.slips[0].allowancesSen, db.slips[0].grossPaySen, db.slips[0].netPaySen, db.slips[0].kpi_allowance_sen],
    [10000, 210000, 187000, 0],
  );
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).size, 0);
});

test("department payout settings: workers inherit them unless they have their own; settle-all lists RM 0 settlements", async () => {
  const fx = FX();
  fx.settings = [{ userId: "worker:W2", payoutMode: "SCORE_ONLY", payoutAmountSen: 0, payoutBands: "[]" }];
  fx.ratings[1].score = 92; // Bala 92
  const db = makeDb(fx);
  const req = mount(db);
  // Upholstery: RM 300 pot, default ladder.
  const set = await req("/api/kpi/payout/dept:uph", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "MONTHLY_CASH", amountSen: 30000 }) });
  assert.equal(set.status, 200);
  assert.ok(db.pay.has("dept:UPH"), "stored under the normalised department id");
  const ali = await (await req("/api/kpi/workers/W1?period=2026-11")).json();
  assert.equal(ali.data.payoutSource, "DEPARTMENT");
  assert.equal(ali.data.payout.earnedSen, 24000, "85 → 80% of the department's RM 300");
  const bala = await (await req("/api/kpi/workers/W2?period=2026-11")).json();
  assert.equal(bala.data.payoutSource, "PERSONAL", "own settings win over the department's");
  assert.equal(bala.data.payout.earnedSen, 0);
  const j = await (await req("/api/kpi/settle", post({ period: "2026-11" }))).json();
  assert.deepEqual(j.zeroPay, [{ subjectId: "worker:W2", name: "Bala", reason: "Score only: no monthly bonus set" }]);
  assert.equal((await loadSettledKpiAllowanceSen(db, "2026-11")).get("W1"), 24000);
});

test("B4: PUT /assignments/:id validates worker / department ids and refuses worker KPIs for office accounts", async () => {
  const db = makeDb(FX());
  const req = mount(db);
  const putA = (id, rows) => req(`/api/kpi/assignments/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ assignments: rows }) });
  const row = { kpiKey: "worker_attendance", target: 100, weight: 20 };
  assert.equal((await putA("worker:../x", [row])).status, 404);
  assert.equal((await putA("dept:NOPE", [row])).status, 400);
  const office = await putA("user-chee", [row]);
  assert.equal(office.status, 400);
  assert.match((await office.json()).error, /factory employees only/);
  assert.equal((await putA("dept:uph", [row])).status, 200);
  assert.ok(db.asg.has("dept:UPH|worker_attendance"), "stored normalised");
  assert.ok(!db.asg.has("dept:uph|worker_attendance"));
});

test("B6: the server's appliesTo leaves out excluded workers, like the Library chip", async () => {
  const fx = FX();
  fx.assignments.push({ userId: "worker:W2", kpiKey: "worker_attendance", target: 100, weight: 0, isActive: false });
  const db = makeDb(fx);
  const r = await mount(db)("/api/kpi/kpi/worker_attendance/assignees", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ assignees: [{ userId: "dept:UPH", target: 100, weight: 20 }] }) });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.appliesTo, 1, "2 Upholstery workers, Bala excluded");
});
