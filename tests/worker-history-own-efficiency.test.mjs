// The worker phone asks for one worker's efficiency. His line must be the line
// of the whole-factory calculation, and the whole-factory statements, which pay
// and KPIs use, must stay as they are. BUG-2026-12-25-949.
import test from "node:test";
import assert from "node:assert/strict";
import { computeMonthlyEfficiencyByWorker } from "../src/api/lib/efficiency-allowance.ts";
import { daysAgo, factory, makeDb, needsSqlite, TODAY, WORKERS } from "./_worker-phone-db.mjs";

/** The factory plus hours, extra time and a helper (w3) who scanned on some days. */
function busyMonth() {
  const rows = factory();
  rows.working_hour_entries = [];
  rows.worker_nonprod_requests = [];
  for (const w of [...WORKERS, "w4"]) {
    for (let d = 0; d < 41; d += 1) {
      rows.working_hour_entries.push({ workerId: w, date: daysAgo(d), hours: 5 + (d % 4), departmentCode: "FAB_SEW" });
      rows.working_hour_entries.push({ workerId: w, date: daysAgo(d), hours: 2, departmentCode: d % 3 ? "UPHOLSTERY" : "REPAIR" });
    }
    rows.worker_nonprod_requests.push(
      { id: `${w}-a`, worker_id: w, date: daysAgo(3), department_code: "FAB_SEW", hours: 2, status: "APPROVED", kind: "ADD_PROD" },
      { id: `${w}-b`, worker_id: w, date: daysAgo(5), department_code: "FAB_SEW", hours: 3, approved_hours: 1.5, status: "APPROVED", kind: "ADD_PROD" },
      { id: `${w}-c`, worker_id: w, date: daysAgo(4), department_code: "FAB_SEW", hours: 9, status: "PENDING", kind: "ADD_PROD" },
    );
  }
  return rows;
}

test("one worker's figure equals his line in the whole factory", needsSqlite, async () => {
  const rows = busyMonth();
  for (const [from, to] of [[TODAY, TODAY], [daysAgo(40), TODAY], [daysAgo(9), daysAgo(1)]]) {
    const all = await computeMonthlyEfficiencyByWorker(makeDb(rows).DB, from, to);
    assert.ok(all.get("w1").prodMinutes > 0 && all.get("w1").pct !== null, "the figure is a real one");
    for (const me of [...WORKERS, "w4", "nobody"]) {
      const one = await computeMonthlyEfficiencyByWorker(makeDb(rows).DB, from, to, undefined, me);
      assert.deepEqual(one.get(me), all.get(me), `${me} ${from}..${to}`);
      assert.deepEqual([...one.keys()].filter((id) => id !== me), [], "no other worker is worked out");
    }
  }
});

test("without a worker the statements carry no worker filter", async () => {
  const seen = [];
  const db = {
    prepare: (sql) => ({
      bind: (...binds) => ({
        all: async () => {
          seen.push({ sql, binds });
          return { results: /is_helper/.test(sql) ? [{ helperId: "w3" }] : [] };
        },
      }),
    }),
  };
  await computeMonthlyEfficiencyByWorker(db, "2026-12-01", "2026-12-31");
  assert.ok(seen.length >= 6);
  for (const { sql } of seen) assert.doesNotMatch(sql, /(pic1Id|pic2Id|workerId|worker_id) = \?/);
  assert.deepEqual(seen.find((s) => /contrib_min/.test(s.sql)).binds, ["2026-12-01", "2026-12-31", "2026-12-01", "2026-12-31"]);
});
