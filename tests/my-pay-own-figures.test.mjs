// My Pay on a worker's phone works out one worker's KPI and efficiency from his own rows. The figures must be the ones
// the whole-factory reads give him (payroll and the People tab use those), and nobody else's rows may be read for it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { computeWorkerMetric, onlyWorker, WORKER_AUTO_KPIS } from "../src/api/lib/kpi-worker-metrics.ts";

let DatabaseSync = null;
try { ({ DatabaseSync } = await import("node:sqlite")); } catch { /* Node 20: the tests skip */ }
const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const PERIOD = "2026-06";
const day = (n) => `${PERIOD}-${String(n).padStart(2, "0")}`;
const WORKERS = ["w1", "w2", "w3"];
const TABLES = {
  departments: ["code", "isProduction"],
  workers: ["id", "is_helper"],
  kv_config: ["key", "value"],
  // the efficiency statements write pic1Id, the QC one pic1_id: on Postgres both are the same column
  job_cards: ["id", "status", "pic1Id", "pic2Id", "pic1_id", "pic2_id", "completedDate", "productionTimeMinutes", "estMinutes", "actualMinutes", "wipQty", "departmentCode", "productionOrderId"],
  working_hour_entries: ["workerId", "date", "hours", "departmentCode"],
  worker_nonprod_requests: ["worker_id", "date", "hours", "approved_hours", "status", "kind"],
  attendance_records: ["org_id", "employee_id", "date", "clock_in", "status"],
  leaves: ["org_id", "worker_id", "start_date", "end_date", "status"],
  qc_inspections: ["org_id", "stage", "subject_type", "subject_id", "status", "result", "completed_at", "inspection_date", "created_at"],
  worker_penalties: ["id", "org_id", "penalty_date", "status"],
  worker_penalty_lines: ["penalty_id", "worker_id"],
};

/** Every worker has output, hours, late and missed days, leave, QC results and a penalty, each a different amount. */
function month() {
  const rows = Object.fromEntries(Object.keys(TABLES).map((t) => [t, []]));
  rows.departments.push({ code: "FAB_SEW", isProduction: 1 });
  rows.workers.push(...WORKERS.map((id) => ({ id, is_helper: 0 })));
  rows.kv_config.push({ key: "public_holidays", value: JSON.stringify([day(1)]) });
  WORKERS.forEach((w, i) => {
    for (let n = 1; n <= 28; n++) {
      rows.working_hour_entries.push({ workerId: w, date: day(n), hours: 6 + i, departmentCode: "FAB_SEW" });
      if (n % (5 + i)) rows.attendance_records.push({ org_id: "hookka", employee_id: w, date: day(n), clock_in: n % (4 + i) ? "07:55" : "08:40", status: "PRESENT" });
      const pic2 = n % 3 ? null : WORKERS[(i + 1) % 3];
      const id = `jc-${w}-${n}`;
      rows.job_cards.push({ id, status: "COMPLETED", pic1Id: w, pic2Id: pic2, pic1_id: w, pic2_id: pic2, completedDate: day(n), productionTimeMinutes: 90 + 30 * i, estMinutes: 90, wipQty: 1, departmentCode: "FAB_SEW" });
      if (n <= 10 + i) rows.qc_inspections.push({ org_id: "hookka", stage: "WIP", subject_type: "JOB_CARD", subject_id: id, status: "COMPLETED", result: n <= 2 + i ? "FAIL" : "PASS", completed_at: `${day(n)}T03:00:00Z` });
    }
    rows.leaves.push({ org_id: "hookka", worker_id: w, start_date: day(10 + i), end_date: day(11 + 2 * i), status: "APPROVED" });
    for (let n = 0; n <= i; n++) {
      rows.worker_penalties.push({ id: `p-${w}-${n}`, org_id: "hookka", penalty_date: day(12), status: "APPROVED" });
      rows.worker_penalty_lines.push({ penalty_id: `p-${w}-${n}`, worker_id: w });
    }
  });
  return rows;
}

const toCamel = (s) => s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
/** A request on that month, with every row its statements returned. */
function request(rows) {
  const db = new DatabaseSync(":memory:");
  for (const [t, cols] of Object.entries(TABLES)) {
    db.exec(`CREATE TABLE ${t} (${cols.join(", ")})`);
    const ins = db.prepare(`INSERT INTO ${t} VALUES (${cols.map(() => "?").join(",")})`);
    for (const r of rows[t]) ins.run(...cols.map((c) => r[c] ?? null));
  }
  const log = [];
  const prepare = (sql) => {
    let args = [];
    const all = async () => {
      const results = db.prepare(sql.replaceAll("::text", "").replaceAll("GREATEST(", "MAX(")).all(...args)
        .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [toCamel(k), v])));
      log.push({ sql, results });
      return { results };
    };
    const api = { bind: (...a) => ((args = a), api), all, first: async () => (await all()).results[0] ?? null, run: async () => ({}) };
    return api;
  };
  return { c: { get: (k) => (k === "orgId" ? "hookka" : undefined), set: () => {}, var: { DB: { prepare } } }, log };
}

test("his own KPI figures are the ones the whole factory's reads give him", needsSqlite, async () => {
  const rows = month();
  const everybody = request(rows);
  for (const key of WORKER_AUTO_KPIS) {
    const seen = new Set();
    for (const id of WORKERS) {
      const mine = request(rows);
      onlyWorker(mine.c, id);
      const all = await computeWorkerMetric(everybody.c, key, PERIOD, { id });
      assert.notEqual(all.actual, null, `${key} ${id}: a real figure`);
      assert.deepEqual(await computeWorkerMetric(mine.c, key, PERIOD, { id }), all, `${key} ${id}`);
      seen.add(all.detail);
      for (const { sql, results } of mine.log) {
        for (const r of results) {
          const whose = [r.workerId, r.employeeId, r.pic1Id, r.pic2Id].filter(Boolean);
          assert.ok(whose.length === 0 || whose.includes(id), `read somebody else's row: ${sql.trim().slice(0, 80)}`);
        }
      }
    }
    assert.equal(seen.size, WORKERS.length, `${key}: the three workers differ, so a mix-up would show`);
  }
});

test("another worker asked for in the same request still gets his full figure", needsSqlite, async () => {
  const rows = month();
  const r = request(rows);
  onlyWorker(r.c, "w1");
  const w2 = await computeWorkerMetric(r.c, "worker_quality", PERIOD, { id: "w2" });
  assert.deepEqual(w2, await computeWorkerMetric(request(rows).c, "worker_quality", PERIOD, { id: "w2" }));
  assert.ok(w2.actual > 0);
});

test("My Pay asks for one worker, in the allowance and in the KPI payout", () => {
  assert.match(readFileSync("src/api/routes/worker.ts", "utf8"), /computeMonthlyEfficiencyByWorker\(db, effStart, effEnd, undefined, workerId\)/);
  assert.match(readFileSync("src/api/routes/kpi.ts", "utf8"), /if \(workers\.length === 1\) onlyWorker\(c, workers\[0\]\.id\);/);
});
