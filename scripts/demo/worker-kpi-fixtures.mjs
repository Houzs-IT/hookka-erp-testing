// ---------------------------------------------------------------------------
// worker-kpi-fixtures.mjs — demo API responses for the worker-KPI screenshots.
//
// Runs the REAL /api/kpi Hono routes against an in-memory demo database (made-up
// people, no production data) and writes each response to a JSON file. The
// screenshot script (worker-kpi-screens.mjs) serves these to the real page.
// Never touches a real database.
//
//   node --import tsx/esm scripts/demo/worker-kpi-fixtures.mjs <outDir>
// ---------------------------------------------------------------------------
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

const root = process.cwd();
const outDir = resolve(process.argv[2] ?? "demo-fixtures");
mkdirSync(outDir, { recursive: true });

const kpiApp = (await import(pathToFileURL(join(root, "src/api/routes/kpi.ts")).href)).default;
const { _resetKpiTablesMemoForTests } = await import(pathToFileURL(join(root, "src/api/lib/ensure-kpi-tables.ts")).href);

const PERIOD = "2026-11";
const users = [
  { id: "u-chee", email: "chee@example.com", displayName: "Chee", role: "OFFICE" },
  { id: "u-violet", email: "violet@example.com", displayName: "Violet", role: "OFFICE" },
  { id: "u-admin", email: "owner@example.com", displayName: "Owner", role: "SUPER_ADMIN" },
];
const depts = [
  { code: "FAB_CUT", name: "Fabric Cutting", isProduction: true, sequence: 1 },
  { code: "FAB_SEW", name: "Fabric Sewing", isProduction: true, sequence: 2 },
  { code: "UPHOLSTERY", name: "Upholstery", isProduction: true, sequence: 5 },
];
const names = {
  UPHOLSTERY: ["Ahmad Faiz", "Bala Kumar", "Chong Wei", "Danial Hakim", "Eko Prasetyo"],
  FAB_SEW: ["Farah Aina", "Gita Rani", "Hui Min"],
  FAB_CUT: ["Imran Shah", "Jasmin Tan"],
};
const workers = [];
let n = 1;
for (const [code, list] of Object.entries(names)) {
  for (const name of list) {
    workers.push({ id: `W${n}`, name, empNo: `E${String(n).padStart(3, "0")}`, departmentCode: code, status: "ACTIVE", joinDate: "2025-03-01", resignedAt: null });
    n++;
  }
}
const asg = [
  { userId: "u-chee", kpiKey: "customer_delivery_date", target: 0, weight: 40, isActive: true },
  { userId: "u-chee", kpiKey: "problems_caught_early", target: 100, weight: 20, isActive: true },
  // Upholstery as a department: four KPIs for everyone, now and later.
  { userId: "dept:UPHOLSTERY", kpiKey: "worker_efficiency", target: 100, weight: 40, isActive: true },
  { userId: "dept:UPHOLSTERY", kpiKey: "worker_attendance", target: 100, weight: 20, isActive: true },
  { userId: "dept:UPHOLSTERY", kpiKey: "worker_quality", target: 0, weight: 20, isActive: true },
  { userId: "dept:UPHOLSTERY", kpiKey: "worker_supervisor_rating", target: 100, weight: 20, isActive: true },
  // Overrides: Ahmad carries efficiency at a higher weight; Eko is excluded from attendance.
  { userId: "worker:W1", kpiKey: "worker_efficiency", target: 100, weight: 50, isActive: true },
  { userId: "worker:W5", kpiKey: "worker_attendance", target: 100, weight: 0, isActive: false },
  // Sewing: one worker set individually.
  { userId: "worker:W6", kpiKey: "worker_attendance", target: 100, weight: 50, isActive: true },
].map((a) => ({ scope: null, orgId: "hookka", ...a }));
const ratings = [
  { userId: "u-chee", period: PERIOD, kpiKey: "problems_caught_early", score: 72, note: "Raised the fabric shortage early" },
  { userId: "worker:W1", period: PERIOD, kpiKey: "worker_supervisor_rating", score: 85, note: "Covered the sewing line for two days" },
  { userId: "worker:W2", period: PERIOD, kpiKey: "worker_supervisor_rating", score: 66, note: "Steady month" },
];
const settings = [
  { userId: "worker:W1", payoutMode: "MONTHLY_CASH", payoutAmountSen: 30000, payoutBands: "[]" },
];

// November 2026 working days (Mon–Sat), punches for Upholstery + Sewing.
const days = [];
for (let d = 1; d <= 30; d++) {
  const iso = `2026-11-${String(d).padStart(2, "0")}`;
  if (new Date(`${iso}T00:00:00Z`).getUTCDay() !== 0) days.push(iso);
}
const attendance = [];
const whe = [];
const prodMin = new Map();
workers.forEach((w, wi) => {
  days.forEach((iso, di) => {
    if ((di + wi) % 13 === 5) return; // an absence now and then
    const late = (di + wi) % 9 === 3;
    attendance.push({ employeeId: w.id, date: iso, clockIn: late ? "08:24" : "07:56", status: late ? "LATE" : "PRESENT" });
    whe.push({ workerId: w.id, departmentCode: w.departmentCode, date: iso, hours: 9 });
  });
  const hours = whe.filter((r) => r.workerId === w.id).reduce((s, r) => s + r.hours, 0);
  prodMin.set(w.id, Math.round(hours * 60 * (0.78 + ((wi * 7) % 25) / 100)));
});
const qc = [
  { result: "FAIL", pic1Id: "W2", pic2Id: null },
  { result: "PASS", pic1Id: "W1", pic2Id: "W2" },
  { result: "PASS", pic1Id: "W1", pic2Id: null },
  { result: "FAIL", pic1Id: "W4", pic2Id: "W3" },
];

function makeDb() {
  const map = new Map(asg.map((a) => [`${a.userId}|${a.kpiKey}`, a]));
  const rate = new Map(ratings.map((r) => [`${r.userId}|${r.period}|${r.kpiKey}`, r]));
  const pay = new Map(settings.map((s) => [s.userId, s]));
  return {
    batch: async () => [],
    prepare(sql) {
      const s = sql.replace(/\s+/g, " ").trim();
      let b = [];
      const st = {
        bind(...a) { b = a; return st; },
        async run() { return {}; },
        async first() {
          if (/FROM users WHERE id = \?/.test(s)) return users.find((u) => u.id === b[0]) ?? null;
          if (/FROM workers WHERE id = \?/.test(s)) return workers.find((w) => w.id === b[0]) ?? null;
          if (/FROM kpi_user_settings WHERE userId = \?/.test(s)) return pay.get(b[0]) ?? null;
          if (/FROM kpi_manual_ratings/.test(s)) return rate.get(`${b[1]}|${b[0]}|${b[2]}`) ?? null;
          return null;
        },
        async all() {
          if (/FROM kpi_assignments WHERE userId = \? AND orgId = \?/.test(s)) return { results: [...map.values()].filter((a) => a.userId === b[0]) };
          if (/FROM kpi_assignments a JOIN users u/.test(s)) {
            return { results: [...map.values()].filter((a) => a.isActive).flatMap((a) => {
              const u = users.find((x) => x.id === a.userId);
              return u ? [{ kpiKey: a.kpiKey, scope: a.scope, userId: u.id, email: u.email, displayName: u.displayName, role: u.role }] : [];
            }) };
          }
          if (/userId LIKE 'worker:%' OR userId LIKE 'dept:%'/.test(s) && /DISTINCT/.test(s)) {
            return { results: [...new Set([...map.values()].filter((a) => a.isActive && /^(worker|dept):/.test(a.userId)).map((a) => a.userId))].map((subjectId) => ({ subjectId })) };
          }
          if (/userId LIKE 'worker:%' OR userId LIKE 'dept:%'/.test(s)) {
            return { results: [...map.values()].filter((a) => /^(worker|dept):/.test(a.userId)).map((a) => ({ kpiKey: a.kpiKey, scope: a.scope, subjectId: a.userId, isActive: a.isActive })) };
          }
          if (/FROM departments/.test(s)) return { results: depts };
          if (/FROM workers w WHERE w.status = 'ACTIVE'/.test(s)) return { results: workers };
          if (/FROM workers w WHERE w.empNo NOT LIKE 'TEST%'/.test(s)) return { results: workers };
          if (/FROM attendance_records WHERE org_id = \?/.test(s)) return { results: attendance };
          if (/FROM qc_inspections q JOIN job_cards j/.test(s)) return { results: qc };
          if (/FROM working_hour_entries/.test(s)) return { results: whe };
          if (/production_minutes/i.test(s)) return { results: [...prodMin.entries()].map(([workerId, productionMinutes]) => ({ workerId, productionMinutes })) };
          if (/FROM users WHERE role IS NOT NULL/.test(s)) return { results: users };
          return { results: [] };
        },
      };
      return st;
    },
  };
}

async function get(path) {
  _resetKpiTablesMemoForTests();
  const p = new Hono();
  const db = makeDb();
  p.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u-admin");
    c.set("orgId", "hookka");
    await next();
  });
  p.route("/api/kpi", kpiApp);
  const r = await p.request(path);
  if (r.status !== 200) throw new Error(`${path} → ${r.status} ${await r.text()}`);
  return r.json();
}

const out = {
  "kpi-library": await get(`/api/kpi/library?period=${PERIOD}`),
  "kpi-people": await get(`/api/kpi/people?period=${PERIOD}`),
  "kpi-people-workers": await get(`/api/kpi/people/workers?period=${PERIOD}`),
  "kpi-workers": await get(`/api/kpi/workers`),
  "kpi-worker-W1": await get(`/api/kpi/workers/W1?period=${PERIOD}`),
  "kpi-worker-W5": await get(`/api/kpi/workers/W5?period=${PERIOD}`),
  "kpi-user-chee": await get(`/api/kpi/users/u-chee?period=${PERIOD}`),
  users: { success: true, data: users },
  departments: { success: true, data: depts },
};
for (const [k, v] of Object.entries(out)) writeFileSync(join(outDir, `${k}.json`), JSON.stringify(v, null, 2));
console.log(`wrote ${Object.keys(out).length} fixtures to ${outDir}`);
console.log("W1 card:", out["kpi-worker-W1"].data.lines.map((l) => `${l.key}=${l.actual} (${l.source}) ${l.evidence}`).join("\n  "));
console.log("W1 score", out["kpi-worker-W1"].data.score, "earnedSen", out["kpi-worker-W1"].data.payout.earnedSen);
