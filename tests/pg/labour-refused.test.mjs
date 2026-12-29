// BUG-2026-12-28-054844: a finished month without payslips is worked out from the hours, the
// docks and the salary history. With one of them unread it is another figure: then none.
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";

const { db, call } = await wholeApp();

test("the labour of a finished month is not a figure without its docks, its salaries or its accounts", async () => {
  // The month before last: finished whatever day this runs on.
  const now = new Date();
  const ym = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 15)).toISOString().slice(0, 7);
  db.raw.exec(`
    INSERT INTO workers (id, emp_no, name, department_id, department_code, department_codes, status, basic_salary_sen, working_days_per_month, working_hours_per_day) VALUES ('w1', 'E-1', 'Worker 1', 'd1', 'FAB_SEW', '["FAB_SEW"]', 'ACTIVE', 260000, 26, 9);
    INSERT INTO working_hour_entries (id, worker_id, date, hours, department_code) SELECT 'h' || d, 'w1', '${ym}-' || lpad(d::text, 2, '0'), 9, 'FAB_SEW' FROM generate_series(1, 28) d;
    INSERT INTO payroll_hour_deductions (id, worker_id, date, hours) VALUES ('d1', 'w1', '${ym}-03', 3);
    INSERT INTO worker_salary_history (id, worker_id, basic_salary_sen, effective_from) VALUES ('s1', 'w1', 240000, '2020-01-01')`);
  db.raw.prepare("INSERT INTO kv_config (key, value) VALUES ('opening_date', ?)").run(`${ym}-01`);
  const ask = () => call("GET", `/api/accounting/forecast/dept-actuals?from=${ym}&to=${ym}`);
  const right = await ask();
  assert.equal(right.status, 200, JSON.stringify(right.body));
  assert.match(JSON.stringify(right.body), /FAB_SEW/);

  db.raw.prepare("CREATE FUNCTION no_answer() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$").run();
  db.raw.prepare("INSERT INTO kv_config (key, value) VALUES ('labor_account_map', '{}') ON CONFLICT (key) DO NOTHING").run();
  for (const table of ["payroll_hour_deductions", "worker_salary_history", "working_hour_entries", "kv_config"]) {
    db.raw.exec(`ALTER TABLE ${table} RENAME TO kept; CREATE VIEW ${table} AS SELECT * FROM kept WHERE no_answer()`);
    const cut = await ask();
    assert.ok(cut.status >= 500, `${table}: ${JSON.stringify(cut)}`);
    db.raw.exec(`DROP VIEW ${table}; ALTER TABLE kept RENAME TO ${table}`);
  }
  assert.deepEqual((await ask()).body, right.body);
});
