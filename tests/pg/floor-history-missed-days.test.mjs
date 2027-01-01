// BUG-2027-01-01-122740: the nightly floor history save goes back for the days it
// missed, through the real route on real Postgres. Invented workers and days.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { floorLiveDaysToSave } from "../../src/api/lib/floor-live-data.ts";

const SECRET = "test-secret-at-least-16";
const { db, call } = wholeApp({ CRON_SECRET: SECRET });
const save = async (body = {}) => {
  const r = await call("POST", "/api/internal/floor-live-snapshot", body, { "x-cron-secret": SECRET });
  assert.equal(r.status, 200, `${JSON.stringify(r.body)}\n${r.errors.join("\n")}`);
  return r.body;
};
const saved = () => db.raw.prepare("SELECT date, data FROM floor_live_snapshots ORDER BY date DESC").all();
const ago = (n) => new Date(Date.now() + 8 * 3600_000 - n * 86400_000).toISOString().slice(0, 10);

test("the days looked at are yesterday first, then back to 7 days ago, over a year end too", () => {
  assert.deepEqual(floorLiveDaysToSave("2027-01-03"), ["2027-01-02", "2027-01-01", "2026-12-31", "2026-12-30", "2026-12-29", "2026-12-28", "2026-12-27"]);
});

test("a missed day is saved by the next night; a saved day, a day nobody worked and today are left alone", async () => {
  db.raw.exec(`INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'FAB_SEW', 'Sewing', 'Sew', 1, 1);
    INSERT INTO workers (id, emp_no, name, department_id, department_code, department_codes, status, working_hours_per_day) VALUES ('w1', 'E-1', 'Worker 1', 'd1', 'FAB_SEW', '["FAB_SEW"]', 'ACTIVE', 9)`);
  // Nobody worked 4 days ago.
  for (const n of [0, 1, 2, 3, 5, 7, 8]) {
    db.raw.exec(`
      INSERT INTO attendance_records (id, employee_id, department_code, date, clock_in, clock_out, status, org_id) VALUES ('a${n}', 'w1', 'FAB_SEW', '${ago(n)}', '08:00', '17:00', 'PRESENT', 'hookka');
      INSERT INTO working_hour_entries (id, worker_id, date, hours, department_code, org_id) VALUES ('h${n}', 'w1', '${ago(n)}', 9, 'FAB_SEW', 'hookka')`);
  }
  assert.equal((await save({ date: ago(2) })).written, 1);
  const before = saved()[0].data;
  // A later edit does not move a saved day.
  db.raw.exec(`UPDATE attendance_records SET clock_out = '12:00' WHERE id = 'a2'`);

  const night = await save();
  assert.deepEqual({ written: night.written, existing: night.existing }, { written: 4, existing: 1 });
  assert.deepEqual(saved().map((r) => r.date), [1, 2, 3, 5, 7].map(ago));
  assert.equal(saved().find((r) => r.date === ago(2)).data, before);
  assert.equal(JSON.parse(saved().find((r) => r.date === ago(3)).data).workers.find((w) => w.id === "w1").workingMinutes, 540);

  const again = await save();
  assert.deepEqual({ written: again.written, existing: again.existing }, { written: 0, existing: 5 });
});
