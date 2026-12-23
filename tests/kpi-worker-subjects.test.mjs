// ---------------------------------------------------------------------------
// KPIs for factory employees, by department (owner 2026-12-01).
//
// 「类似 chee 的 KPI 我要 set 给员工也是啊 根据部门」 — Super Admin assigns KPIs to
// workers (the `workers` table) individually or to a whole department, and
// views their cards on the KPI page. The worker portal gets nothing.
//
// Covers: subject resolution, department assignment (reach + per-worker
// overrides), the Super-Admin gates, the office card unchanged, each worker
// metric against fixtures, and payout in sen. Route cases run the real Hono
// app against a small in-memory DB stub (pattern-matched SQL, not an engine).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";

import {
  parseSubjectId,
  workerSubjectId,
  deptSubjectId,
  workerSubjectsAllowed,
  mergeWorkerAssignments,
  deptReach,
  factoryGroupLabel,
} from "../src/api/lib/kpi-subjects.ts";
import {
  attendanceResult,
  qualityResult,
  tallyQcByWorker,
  workerEfficiencyResult,
  isWorkerOnlyKpi,
} from "../src/api/lib/kpi-worker-metrics.ts";
import {
  KPI_CATALOG,
  kpiByKey,
  attainment,
  payoutSen,
  DEFAULT_PAYOUT_BANDS,
} from "../src/api/lib/kpi-catalog.ts";
import kpiApp from "../src/api/routes/kpi.ts";
import { _resetKpiTablesMemoForTests } from "../src/api/lib/ensure-kpi-tables.ts";

// ---- Subject resolution ----------------------------------------------------

test("subject ids: office ids pass through, worker and department ids are prefixed", () => {
  assert.deepEqual(parseSubjectId("user-chee"), { type: "user", id: "user-chee" });
  assert.deepEqual(parseSubjectId("worker:W042"), { type: "worker", id: "worker:W042", workerId: "W042" });
  assert.deepEqual(parseSubjectId("dept:upholstery"), { type: "dept", id: "dept:UPHOLSTERY", deptCode: "UPHOLSTERY" });
  assert.equal(workerSubjectId("W042"), "worker:W042");
  assert.equal(deptSubjectId(" fab_cut "), "dept:FAB_CUT");
  // Malformed worker / department ids are refused, never stored.
  assert.equal(parseSubjectId("worker:"), null);
  assert.equal(parseSubjectId("dept:"), null);
  assert.equal(parseSubjectId("dept:A B"), null);
  assert.equal(parseSubjectId(""), null);
  // Workers have no org_id: only the org they belong to gets them.
  assert.equal(workerSubjectsAllowed("hookka"), true);
  assert.equal(workerSubjectsAllowed("other-co"), false);
  assert.equal(factoryGroupLabel("Upholstery"), "Factory · Upholstery");
  assert.equal(factoryGroupLabel(""), "Factory · No department");
});

test("department assignment: the worker's own row overrides, an inactive own row excludes", () => {
  const dept = [
    { kpiKey: "worker_efficiency", target: 100, weight: 40, isActive: true, scope: null },
    { kpiKey: "worker_attendance", target: 100, weight: 20, isActive: true, scope: null },
    { kpiKey: "worker_quality", target: 0, weight: 20, isActive: false, scope: null }, // dept taken off it
  ];
  const own = [
    { kpiKey: "worker_efficiency", target: 90, weight: 50, isActive: true, scope: null }, // override
    { kpiKey: "worker_attendance", target: 100, weight: 0, isActive: false, scope: null }, // excluded
    { kpiKey: "worker_supervisor_rating", target: 100, weight: 30, isActive: true, scope: null }, // personal
  ];
  const m = mergeWorkerAssignments(dept, own);
  assert.equal(m.get("worker_efficiency").target, 90);
  assert.equal(m.get("worker_efficiency").weight, 50);
  assert.equal(m.get("worker_efficiency").source, "PERSONAL");
  assert.equal(m.get("worker_attendance").isActive, false, "excluded for this one worker");
  assert.equal(m.has("worker_quality"), false, "an inactive department row reaches nobody");
  assert.equal(m.get("worker_supervisor_rating").source, "PERSONAL");

  const noOwn = mergeWorkerAssignments(dept, []);
  assert.equal(noOwn.get("worker_attendance").source, "DEPARTMENT");
  assert.equal(noOwn.size, 2);
});

test("department reach counts current workers minus the excluded", () => {
  const ws = [
    { id: "a", departmentCode: "UPH" },
    { id: "b", departmentCode: "UPH" },
    { id: "c", departmentCode: "UPH" },
    { id: "d", departmentCode: "SEW" },
  ];
  assert.deepEqual(deptReach(ws, "UPH"), { total: 3, excluded: 0, applies: 3 });
  assert.deepEqual(deptReach(ws, "UPH", new Set(["b", "d"])), { total: 3, excluded: 1, applies: 2 });
  assert.deepEqual(deptReach(ws, "NONE"), { total: 0, excluded: 0, applies: 0 });
});

// ---- Catalogue -------------------------------------------------------------

test("the four worker KPIs exist, are worker-only, and the catalogue stays mostly measured", () => {
  for (const key of ["worker_efficiency", "worker_attendance", "worker_quality", "worker_supervisor_rating"]) {
    const d = kpiByKey(key);
    assert.ok(d, `${key} missing`);
    assert.equal(d.workerOnly, true);
    assert.equal(isWorkerOnlyKpi(key), true);
    assert.ok(d.purpose && d.definition && d.measurement.length, `${key} explains itself`);
  }
  // The office KPIs are not worker-only.
  for (const d of KPI_CATALOG.filter((k) => !k.key.startsWith("worker_"))) {
    assert.ok(!d.workerOnly, `${d.key} must stay assignable to office accounts`);
  }
  assert.equal(kpiByKey("worker_supervisor_rating").scoring, "MANUAL");
  assert.ok(kpiByKey("worker_supervisor_rating").ratingGuide.length >= 4, "a rated KPI publishes its bands");
});

// ---- Worker metrics, against fixtures --------------------------------------

test("efficiency: the worker's own allowance figure, helpers get none", () => {
  const r = workerEfficiencyResult({ prodMinutes: 9000, prodHours: 180, daysWithEntries: 22, pct: 83.33 });
  assert.equal(r.actual, 83.3);
  assert.match(r.detail, /9,000 standard minutes earned on 180 production hours over 22 days/);
  // worker_efficiency keeps its own floor (80% → 60, 2 pts per 1%), not the straight line production efficiency now uses.
  assert.equal(attainment(kpiByKey("worker_efficiency"), 100, r.actual), 66.6);
  assert.equal(workerEfficiencyResult(undefined).actual, null);
  assert.equal(workerEfficiencyResult({ prodMinutes: 0, prodHours: 0, daysWithEntries: 0, pct: null }).actual, null);
  const helper = workerEfficiencyResult({ prodMinutes: 100, prodHours: 50, daysWithEntries: 5, pct: null, isHelper: true });
  assert.equal(helper.actual, null);
  assert.match(helper.detail, /Helper/);
});

test("attendance: Sundays, holidays and leave are not counted; late after 08:15; absent = no punch", () => {
  // November 2026: 1st is a Sunday. Judged as a closed month.
  const r = attendanceResult({
    period: "2026-11",
    today: "2026-12-01",
    holidays: new Set(["2026-11-09"]), // a Monday holiday
    records: [
      { date: "2026-11-02", clockIn: "07:55", status: "PRESENT" },
      { date: "2026-11-03", clockIn: "08:15", status: "PRESENT" }, // inside grace
      { date: "2026-11-04", clockIn: "08:16", status: "LATE" }, // late
      { date: "2026-11-05", clockIn: "08:00", status: "PRESENT" },
      { date: "2026-11-08", clockIn: "08:00", status: "PRESENT" }, // a Sunday worked: not counted
      { date: "2026-11-10", clockIn: null, status: "MEDICAL_LEAVE" }, // leave by status
    ],
    leaves: [{ startDate: "2026-11-11", endDate: "2026-11-12" }], // approved leave
  });
  // Mon–Sat in Nov 2026 = 25 days; minus 1 holiday = 24; minus 3 leave = 21 expected.
  assert.equal(r.sampleSize, 21);
  // On time: 2nd, 3rd, 5th = 3. Late: 4th = 1. Absent: the other 17.
  assert.equal(r.actual, Math.round((3 / 21) * 1000) / 10);
  assert.match(r.detail, /^3 of 21 working days on time · 1 late · 17 absent · 3 on leave \(not counted\)$/);
  assert.equal(attainment(kpiByKey("worker_attendance"), 100, 95), 95);
});

test("attendance: a running month stops at yesterday, and a later join date shortens it", () => {
  const r = attendanceResult({
    period: "2026-12",
    today: "2026-12-04", // Friday: judged Tue 1 – Thu 3
    holidays: new Set(),
    records: [
      { date: "2026-12-01", clockIn: "08:00", status: "PRESENT" },
      { date: "2026-12-02", clockIn: "08:05", status: "PRESENT" },
      { date: "2026-12-03", clockIn: "08:10", status: "PRESENT" },
    ],
    leaves: [],
  });
  assert.equal(r.actual, 100);
  assert.equal(r.sampleSize, 3);
  const joined = attendanceResult({
    period: "2026-11", today: "2026-12-01", holidays: new Set(),
    joinDate: "2026-11-30", records: [{ date: "2026-11-30", clockIn: "08:30", status: "LATE" }], leaves: [],
  });
  assert.equal(joined.sampleSize, 1);
  assert.equal(joined.actual, 0);
  const notYet = attendanceResult({ period: "2026-12", today: "2026-12-01", holidays: new Set(), records: [], leaves: [] });
  assert.equal(notYet.actual, null, "the 1st of a running month has nothing to judge");
});

test("quality: QC fails on own job cards plus approved penalties, 20 points each", () => {
  const tally = tallyQcByWorker([
    { result: "FAIL", pic1Id: "W1", pic2Id: "W2" },
    { result: "PASS", pic1Id: "W1", pic2Id: null },
    { result: "FAIL", pic1Id: "W1", pic2Id: "W1" }, // same PIC twice counts once
  ]);
  assert.deepEqual(tally.get("W1"), { fails: 2, inspected: 3 });
  assert.deepEqual(tally.get("W2"), { fails: 1, inspected: 1 });

  const r = qualityResult({ qcFails: 2, qcInspected: 3, penalties: 1, hadOutput: true });
  assert.equal(r.actual, 3);
  assert.equal(r.detail, "2 QC fails on own job cards (3 inspected) · 1 approved penalty");
  const def = kpiByKey("worker_quality");
  assert.equal(attainment(def, def.defaultTarget, 0), 100);
  assert.equal(attainment(def, def.defaultTarget, 1), 80);
  assert.equal(attainment(def, def.defaultTarget, 3), 40);
  assert.equal(attainment(def, def.defaultTarget, 7), 0);
  // Nothing done and nothing wrong is no figure, not a free 100.
  assert.equal(qualityResult({ qcFails: 0, qcInspected: 0, penalties: 0, hadOutput: false }).actual, null);
  assert.equal(qualityResult({ qcFails: 0, qcInspected: 0, penalties: 0, hadOutput: true }).actual, 0);
});

test("payout for a worker is the same banded ladder, in integer sen", () => {
  const pot = { mode: "MONTHLY_CASH", amountSen: 30000, bands: DEFAULT_PAYOUT_BANDS }; // RM 300
  assert.equal(payoutSen(85, pot), 24000); // 80% band
  assert.equal(payoutSen(59.9, pot), 0);
  const flat = { mode: "MONTHLY_CASH", amountSen: 0, bands: [{ minScore: 80, payPct: 0, payAmountSen: 15050 }] };
  assert.equal(payoutSen(80, flat), 15050);
  assert.ok(Number.isInteger(payoutSen(91.3, { ...pot, amountSen: 33333 })));
});

// ---- Route harness ---------------------------------------------------------

function makeDb({ users = [], workers = [], depts = [], assignments = [], ratings = [], attendance = [], settings = [] } = {}) {
  const log = [];
  const asg = new Map(assignments.map((a) => [`${a.userId}|${a.kpiKey}`, { scope: null, orgId: "hookka", ...a }]));
  const pay = new Map(settings.map((s) => [s.userId, s]));
  const rate = new Map(ratings.map((r) => [`${r.userId}|${r.period}|${r.kpiKey}`, r]));
  function prepare(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    log.push(s);
    let b = [];
    const st = {
      bind(...args) { b = args; return st; },
      async run() {
        if (/^INSERT INTO kpi_assignments/.test(s)) {
          const [id, userId, kpiKey, target, weight, isActive, assignedBy, orgId, scope] = b;
          asg.set(`${userId}|${kpiKey}`, { id, userId, kpiKey, target, weight, isActive, assignedBy, orgId, scope: scope ?? null });
        } else if (/^INSERT INTO kpi_user_settings/.test(s)) {
          const [userId, payoutMode, payoutAmountSen, payoutBands] = b;
          pay.set(userId, { userId, payoutMode, payoutAmountSen, payoutBands });
        } else if (/^INSERT INTO kpi_manual_ratings/.test(s)) {
          const [, userId, period, kpiKey, score, note] = b;
          rate.set(`${userId}|${period}|${kpiKey}`, { userId, period, kpiKey, score, note });
        }
        return {};
      },
      async first() {
        if (/FROM users WHERE id = \?/.test(s)) return users.find((u) => u.id === b[0]) ?? null;
        if (/FROM workers WHERE id = \?/.test(s)) return workers.find((w) => w.id === b[0]) ?? null;
        if (/FROM kpi_user_settings WHERE userId = \?/.test(s)) return pay.get(b[0]) ?? null;
        if (/FROM kpi_manual_ratings/.test(s)) {
          const [period, userId, kpiKey] = b;
          return rate.get(`${userId}|${period}|${kpiKey}`) ?? null;
        }
        return null;
      },
      async all() {
        if (/FROM kpi_assignments WHERE userId = \? AND orgId = \?/.test(s)) {
          return { results: [...asg.values()].filter((a) => a.userId === b[0] && a.orgId === b[1]) };
        }
        if (/FROM kpi_assignments a JOIN users u/.test(s)) {
          return {
            results: [...asg.values()]
              .filter((a) => a.orgId === b[0] && a.isActive)
              .map((a) => ({ ...a, user: users.find((u) => u.id === a.userId) }))
              .filter((a) => a.user)
              .map((a) => ({ kpiKey: a.kpiKey, scope: a.scope, userId: a.user.id, email: a.user.email, displayName: a.user.displayName, role: a.user.role })),
          };
        }
        if (/FROM kpi_assignments WHERE orgId = \? AND \(userId LIKE 'worker:%' OR userId LIKE 'dept:%'\)/.test(s)) {
          return {
            results: [...asg.values()]
              .filter((a) => a.orgId === b[0] && /^(worker|dept):/.test(a.userId))
              .map((a) => ({ kpiKey: a.kpiKey, scope: a.scope, subjectId: a.userId, isActive: a.isActive })),
          };
        }
        if (/SELECT DISTINCT userId AS "subjectId" FROM kpi_assignments/.test(s)) {
          return { results: [...new Set([...asg.values()].filter((a) => a.isActive && /^(worker|dept):/.test(a.userId)).map((a) => a.userId))].map((subjectId) => ({ subjectId })) };
        }
        if (/^SELECT code, name FROM departments/.test(s)) return { results: depts };
        if (/^SELECT code, isProduction FROM departments/.test(s)) return { results: depts };
        if (/FROM workers w WHERE w.empNo NOT LIKE 'TEST%'/.test(s)) return { results: workers };
        if (/FROM workers w WHERE w.status = 'ACTIVE'/.test(s)) {
          return { results: workers.filter((w) => w.status === "ACTIVE" && !/^TEST/.test(w.empNo ?? "")) };
        }
        if (/FROM attendance_records WHERE org_id = \?/.test(s)) return { results: attendance };
        if (/FROM users WHERE role IS NOT NULL/.test(s)) return { results: users };
        return { results: [] };
      },
    };
    return st;
  }
  return { prepare, batch: async () => [], log, asg, pay, rate };
}

function mount(db, { role = "SUPER_ADMIN", userId = "user-admin", orgId = "hookka" } = {}) {
  _resetKpiTablesMemoForTests();
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db);
    if (role) c.set("userRole", role);
    if (userId) c.set("userId", userId);
    c.set("orgId", orgId);
    await next();
  });
  parent.route("/api/kpi", kpiApp);
  return (path, init) => parent.request(path, init);
}
const put = (body) => ({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const FIXTURE = () => ({
  users: [
    { id: "user-chee", email: "chee@hookka.com", displayName: "Chee", role: "OFFICE" },
    { id: "user-admin", email: "boss@hookka.com", displayName: "Boss", role: "SUPER_ADMIN" },
  ],
  depts: [
    { code: "UPH", name: "Upholstery", isProduction: true },
    { code: "SEW", name: "Sewing", isProduction: true },
  ],
  workers: [
    { id: "W1", name: "Ali", empNo: "E001", departmentCode: "UPH", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
    { id: "W2", name: "Bala", empNo: "E002", departmentCode: "UPH", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
    { id: "W3", name: "Chong", empNo: "E003", departmentCode: "SEW", status: "ACTIVE", joinDate: "2025-01-01", resignedAt: null },
    { id: "W9", name: "Gone", empNo: "E009", departmentCode: "UPH", status: "RESIGNED", joinDate: "2025-01-01", resignedAt: "2026-01-31" },
  ],
  assignments: [
    { userId: "user-chee", kpiKey: "problems_caught_early", target: 100, weight: 20, isActive: true },
  ],
  ratings: [
    { userId: "user-chee", period: "2026-11", kpiKey: "problems_caught_early", score: 72, note: "Raised the fabric gap" },
  ],
  settings: [
    { userId: "user-chee", payoutMode: "MONTHLY_CASH", payoutAmountSen: 50000, payoutBands: "[]" },
  ],
});

// ---- Gates -----------------------------------------------------------------

test("every worker route is Super Admin only", async () => {
  const db = makeDb(FIXTURE());
  for (const role of ["OFFICE", "PRODUCTION", "HR"]) {
    const req = mount(db, { role });
    for (const [path, init] of [
      ["/api/kpi/workers", undefined],
      ["/api/kpi/workers/W1?period=2026-11", undefined],
      ["/api/kpi/people/workers?period=2026-11", undefined],
      ["/api/kpi/kpi/worker_attendance/assignees", put({ assignees: [{ userId: "dept:UPH", target: 100 }] })],
      ["/api/kpi/payout/worker:W1", put({ mode: "SCORE_ONLY" })],
      ["/api/kpi/rating/worker_supervisor_rating", put({ userId: "worker:W1", score: 70, note: "ok" })],
    ]) {
      const r = await req(path, init);
      assert.equal(r.status, 403, `${role} ${path}`);
    }
  }
  const anon = mount(db, { role: null, userId: null });
  assert.equal((await anon("/api/kpi/workers")).status, 401);
  assert.equal(db.asg.size, 1, "nothing was written by a refused call");
});

test("the KPI module never gives the worker portal a view", () => {
  // Owner: 「worker portal 不需要多 KPI」. No worker-portal route reads KPI data.
  const portal = readFileSync(resolve(process.cwd(), "src/api/routes/worker-auth.ts"), "utf8");
  assert.doesNotMatch(portal, /kpi_/i);
  const route = readFileSync(resolve(process.cwd(), "src/api/routes/kpi.ts"), "utf8");
  // Every worker route opens with the Super Admin gate.
  for (const path of ['"/workers"', '"/workers/:id"', '"/people/workers"']) {
    const at = route.indexOf(`app.get(${path}`);
    assert.ok(at > 0, `${path} exists`);
    assert.match(route.slice(at, at + 200), /requireSuperAdmin\(c\)/, `${path} is gated`);
  }
});

// ---- Office card unchanged ---------------------------------------------------

test("office card: /me and /users/:id return exactly the old shape and never touch workers", async () => {
  const db = makeDb(FIXTURE());
  const asChee = mount(db, { role: "OFFICE", userId: "user-chee" });
  const me = await (await asChee("/api/kpi/me?period=2026-11")).json();
  assert.equal(me.success, true);
  assert.deepEqual(Object.keys(me.data), [
    "period", "userId", "role", "locked", "payout", "lines", "rawScore", "score",
    "gateFailed", "gateCap", "weightMeasured", "weightUnbuilt",
  ]);
  assert.equal(me.data.userId, "user-chee");
  assert.equal(me.data.lines.length, 1);
  const l = me.data.lines[0];
  assert.equal(l.key, "problems_caught_early");
  assert.equal(l.actual, 72);
  assert.equal(l.points, 14.4);
  assert.equal("source" in l, false, "office lines carry no new key");
  assert.equal(me.data.score, 72);
  assert.equal(me.data.payout.earnedSen, 30000, "70 band = 60% of RM 500, in sen");
  assert.ok(!db.log.some((q) => /FROM workers|dept:|worker:/.test(q)), "the office path never reads workers");

  const admin = mount(db);
  const viaAdmin = await (await admin("/api/kpi/users/user-chee?period=2026-11")).json();
  assert.deepEqual(viaAdmin.data, me.data, "Super Admin sees the same office card");
  // A worker id on the users route is just an unknown user.
  assert.equal((await admin("/api/kpi/users/worker:W1?period=2026-11")).status, 404);
});

test("/me is users-only: a worker-only KPI on an office account scores nothing and cannot be assigned", async () => {
  const fx = FIXTURE();
  fx.assignments.push({ userId: "user-chee", kpiKey: "worker_attendance", target: 100, weight: 20, isActive: true });
  const db = makeDb(fx);
  const me = await (await mount(db, { role: "OFFICE", userId: "user-chee" })("/api/kpi/me?period=2026-11")).json();
  const line = me.data.lines.find((x) => x.key === "worker_attendance");
  assert.equal(line.actual, null);
  assert.equal(line.evidence, "Measured for factory employees only");
  assert.equal(me.data.score, 72, "unscored lines do not drag the score");

  const r = await mount(db)("/api/kpi/kpi/worker_quality/assignees", put({ assignees: [{ userId: "user-chee", target: 0 }] }));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /factory employees only/);
});

// ---- Department assignment ---------------------------------------------------

test("assign by department: one row reaches every active worker; overrides and exclusions per worker", async () => {
  const db = makeDb(FIXTURE());
  const req = mount(db);

  // The roster: active workers only, grouped by department, with head counts.
  const roster = await (await req("/api/kpi/workers")).json();
  assert.deepEqual(roster.data.map((w) => w.id), ["worker:W1", "worker:W2", "worker:W3"]);
  assert.equal(roster.data[0].group, "Factory · Upholstery");
  assert.deepEqual(roster.departments.map((d) => [d.id, d.activeWorkers]), [["dept:SEW", 1], ["dept:UPH", 2]]);

  // Assign the rating KPI to the whole of Upholstery.
  const r = await req("/api/kpi/kpi/worker_supervisor_rating/assignees", put({
    assignees: [{ userId: "dept:uph", target: 100, weight: 30 }],
  }));
  const j = await r.json();
  assert.equal(r.status, 200);
  assert.equal(j.appliesTo, 2, "both active Upholstery workers; the resigned one is not counted");
  assert.ok(db.asg.has("dept:UPH|worker_supervisor_rating"), "stored once, as the department");

  // Ali and Bala both carry it, from the department.
  await req("/api/kpi/rating/worker_supervisor_rating", put({ userId: "worker:W1", period: "2026-11", score: 85, note: "Covered the sewing line" }));
  const ali = await (await req("/api/kpi/workers/W1?period=2026-11")).json();
  assert.equal(ali.data.subjectType, "WORKER");
  assert.equal(ali.data.worker.departmentName, "Upholstery");
  assert.equal(ali.data.lines.length, 1);
  assert.equal(ali.data.lines[0].source, "DEPARTMENT");
  assert.equal(ali.data.lines[0].actual, 85);
  assert.equal(ali.data.score, 85);
  const bala = await (await req("/api/kpi/workers/worker:W2?period=2026-11")).json();
  assert.equal(bala.data.lines[0].actual, null, "not rated yet — never a zero");
  // Chong (Sewing) is untouched.
  const chong = await (await req("/api/kpi/workers/W3?period=2026-11")).json();
  assert.equal(chong.data.lines.length, 0);

  // Exclude Bala only; override Ali's weight.
  await req("/api/kpi/kpi/worker_supervisor_rating/assignees", put({
    assignees: [
      { userId: "worker:W2", target: 100, weight: 0, isActive: false },
      { userId: "worker:W1", target: 100, weight: 50 },
    ],
  }));
  const bala2 = await (await req("/api/kpi/workers/W2?period=2026-11")).json();
  assert.equal(bala2.data.lines.length, 0, "excluded from the department KPI");
  const ali2 = await (await req("/api/kpi/workers/W1?period=2026-11")).json();
  assert.equal(ali2.data.lines[0].source, "PERSONAL");
  assert.equal(ali2.data.lines[0].weight, 50);

  // A worker joining Upholstery later is covered with no new assignment.
  db.asg.delete("worker:W1|worker_supervisor_rating");
  const fx = FIXTURE();
  const later = makeDb({ ...fx, workers: [...fx.workers, { id: "W4", name: "Devi", empNo: "E004", departmentCode: "UPH", status: "ACTIVE", joinDate: "2026-11-15", resignedAt: null }], assignments: [...db.asg.values()] });
  const devi = await (await mount(later)("/api/kpi/workers/W4?period=2026-11")).json();
  assert.equal(devi.data.lines[0].key, "worker_supervisor_rating");
  assert.equal(devi.data.lines[0].source, "DEPARTMENT");

  // The Library shows the department chip with its reach and the exclusion.
  const lib = await (await mount(later)("/api/kpi/library?period=2026-11")).json();
  const rated = lib.data.find((k) => k.key === "worker_supervisor_rating");
  const chip = rated.assignedTo.find((a) => a.userId === "dept:UPH");
  assert.equal(chip.name, "All of Upholstery");
  assert.deepEqual(chip.reach, { total: 3, excluded: 1, applies: 2 });
  assert.deepEqual(chip.excluded.map((e) => e.name), ["Bala"]);
  // Office holders on other KPIs are listed exactly as before.
  const pce = lib.data.find((k) => k.key === "problems_caught_early");
  assert.deepEqual(pce.assignedTo, [{ userId: "user-chee", name: "Chee", role: "OFFICE", scope: "" }]);
  assert.equal(rated.current, null);
});

test("bad worker / department ids and other orgs are refused", async () => {
  const db = makeDb(FIXTURE());
  const req = mount(db);
  const bad = async (body) => (await req("/api/kpi/kpi/worker_attendance/assignees", put({ assignees: [body] }))).status;
  assert.equal(await bad({ userId: "worker:NOPE", target: 100 }), 404);
  assert.equal(await bad({ userId: "dept:NOPE", target: 100 }), 400);
  assert.equal(await bad({ userId: "dept:", target: 100 }), 400);
  // A department has payout settings its workers inherit (2026-12-01), but no
  // rating of its own; an unknown department is refused for both.
  assert.equal((await req("/api/kpi/payout/dept:NOPE", put({ mode: "SCORE_ONLY" }))).status, 400);
  assert.equal((await req("/api/kpi/rating/worker_supervisor_rating", put({ userId: "dept:UPH", score: 50, note: "x" }))).status, 400);
  assert.equal((await req("/api/kpi/workers/NOPE")).status, 404);
  // Workers belong to the default org only.
  const other = mount(db, { orgId: "other-co" });
  assert.equal((await other("/api/kpi/workers")).status, 200);
  assert.deepEqual((await (await other("/api/kpi/workers")).json()).data, []);
  assert.equal((await other("/api/kpi/workers/W1")).status, 404);
  assert.equal((await other("/api/kpi/kpi/worker_attendance/assignees", put({ assignees: [{ userId: "worker:W1", target: 100 }] }))).status, 400);
  assert.equal(db.asg.size, 1, "nothing stored by any refused call");
});

test("worker payout and People list: bands in sen, grouped by department", async () => {
  const fx = FIXTURE();
  fx.assignments.push({ userId: "dept:UPH", kpiKey: "worker_supervisor_rating", target: 100, weight: 20, isActive: true });
  fx.ratings.push({ userId: "worker:W1", period: "2026-11", kpiKey: "worker_supervisor_rating", score: 91, note: "Trained two new hires" });
  const db = makeDb(fx);
  const req = mount(db);
  const saved = await req("/api/kpi/payout/worker:W1", put({ mode: "MONTHLY_CASH", amountSen: 20000 }));
  assert.equal(saved.status, 200);
  assert.equal(db.pay.get("worker:W1").payoutAmountSen, 20000);

  const ppl = await (await req("/api/kpi/people/workers?period=2026-11")).json();
  assert.deepEqual(ppl.data.map((p) => [p.group, p.name, p.kpiCount]), [
    ["Factory · Sewing", "Chong", 0],
    ["Factory · Upholstery", "Ali", 1],
    ["Factory · Upholstery", "Bala", 1],
  ]);
  const ali = ppl.data.find((p) => p.name === "Ali");
  assert.equal(ali.score, 91);
  assert.equal(ali.earnedSen, 20000, "90+ band pays 100% of RM 200");
  // The office People list is unchanged: users only.
  const office = await (await req("/api/kpi/people?period=2026-11")).json();
  assert.ok(office.data.every((p) => !String(p.userId).startsWith("worker:")));
  assert.equal(office.data.find((p) => p.userId === "user-chee").score, 72);
});

test("attendance through the route reads the worker's own punches", async () => {
  const fx = FIXTURE();
  fx.assignments.push({ userId: "worker:W3", kpiKey: "worker_attendance", target: 100, weight: 20, isActive: true });
  fx.attendance = [
    { employeeId: "W3", date: "2026-11-02", clockIn: "08:00", status: "PRESENT" },
    { employeeId: "W3", date: "2026-11-03", clockIn: "09:00", status: "LATE" },
    { employeeId: "W1", date: "2026-11-02", clockIn: "08:00", status: "PRESENT" },
  ];
  const db = makeDb(fx);
  const card = await (await mount(db)("/api/kpi/workers/W3?period=2026-11")).json();
  const line = card.data.lines[0];
  assert.equal(line.key, "worker_attendance");
  assert.equal(line.source, "PERSONAL");
  assert.match(line.evidence, /^1 of 25 working days on time · 1 late · 23 absent$/);
  assert.equal(line.actual, 4);
});
