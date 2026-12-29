// The phone punch on real Postgres, through the whole app: what every punch leaves
// behind is what the code before 2026-12-27 left (punch-days.json, made with it),
// and nothing doubles or gets lost when two do the same thing at the same moment or
// a step fails in the middle of its transaction.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { app } from "./_app.mjs";
import { playDays } from "./_punch-days.mjs";
import { pgTestUrl } from "./_url.mjs";
import { finishPunch, finishPunchesLeft } from "../../src/api/lib/after-punch.ts";

const WANT = JSON.parse(readFileSync(new URL("./punch-days.json", import.meta.url), "utf8"));
const { days, db } = await playDays();

for (const [name, want] of Object.entries(WANT)) {
  test(`same replies, attendance, hours and dock as before: ${name}`, () => assert.deepEqual(days[name], want));
}

const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
const TUE = "2027-03-02";
const person = (id) => db.raw.exec(`
  INSERT INTO workers (id, emp_no, name, department_id, department_code, department_codes, status, working_hours_per_day) VALUES ('${id}', 'E-${id}', 'Worker ${id}', 'd1', 'FAB_SEW', '["FAB_SEW"]', 'ACTIVE', 9);
  INSERT INTO worker_tokens (token, worker_id, issued_at) VALUES ('t-${id}', '${id}', ${Date.now()});`);
/** Punched out short, nothing worked out yet. */
const shortDay = (id, words = "HOURS DOCK", date = TUE) => {
  person(id);
  db.raw.prepare("INSERT INTO attendance_records (id, employee_id, employee_name, department_code, department_name, date, clock_in, clock_out, status, working_minutes, overtime_minutes, dept_breakdown, notes, after_punch_open) VALUES (?, ?, 'x', 'FAB_SEW', 'Sew', ?, '08:00', '15:00', 'PRESENT', 420, 0, '[]', '', ?)")
    .run(`a-${id}`, id, date, `${new Date(Date.now() - 10 * 60_000).toISOString()} ${words}`);
};
const left = (id) => [
  all("SELECT hours FROM working_hour_entries WHERE worker_id = ?", id).map((r) => Number(r.hours)),
  all("SELECT hours, source FROM payroll_hour_deductions WHERE worker_id = ?", id).map((r) => [Number(r.hours), r.source]),
  all("SELECT after_punch_open AS m FROM attendance_records WHERE employee_id = ?", id)[0].m,
];
const DONE = [[6], [[3, "AUTO"]], null];
const env = { HYPERDRIVE: { connectionString: pgTestUrl(db.database) }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "" };
const punch = async (id, action, later = []) => {
  const res = await app.request("http://localhost/api/worker/clock", { method: "POST", headers: { "Content-Type": "application/json", "x-worker-token": `t-${id}` }, body: JSON.stringify({ action, lat: 1.5, lng: 103.5, photo: "data:image/jpeg;base64,QQ==" }) },
    env, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
  return { status: res.status, body: await res.json() };
};

test("five taps at the same moment: one row, the same row five times", async () => {
  person("taps");
  for (const action of ["CLOCK_IN", "CLOCK_OUT"]) {
    const later = [];
    const res = await Promise.all(Array.from({ length: 5 }, () => punch("taps", action, later)));
    assert.deepEqual(res.map((r) => r.status), Array(5).fill(200), JSON.stringify(res[0].body));
    assert.equal(new Set(res.map((r) => r.body.data.id)).size, 1);
    await Promise.all(later);
    // The first out can come within the minute of the in; a whole day is wanted here.
    db.raw.exec("UPDATE attendance_records SET clock_in = '00:00' WHERE employee_id = 'taps'");
  }
  const rows = all("SELECT after_punch_open AS m, clock_out FROM attendance_records WHERE employee_id = 'taps'");
  assert.equal(rows.length, 1);
  assert.ok(rows[0].clock_out);
  assert.equal(rows[0].m, null);
  assert.equal(left("taps")[0].length, 1);
});

test("a row for the day appears while the punch is being written: that row takes the punch, no error", async () => {
  person("race");
  db.raw.exec("BEGIN");
  db.raw.exec(`INSERT INTO attendance_records (id, employee_id, employee_name, department_code, department_name, date, status, working_minutes, overtime_minutes, dept_breakdown, notes)
    VALUES ('a-office', 'race', 'x', 'FAB_SEW', 'Sew', '${new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)}', 'PRESENT', 0, 0, '[]', '')`);
  const later = [];
  const reply = punch("race", "CLOCK_IN", later);
  await new Promise((ok) => setTimeout(ok, 3000)); // by now the punch waits for that row
  db.raw.exec("COMMIT");
  const res = await reply;
  await Promise.all(later);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.id, "a-office");
  assert.ok(res.body.data.clockIn);
  assert.equal(all("SELECT id FROM attendance_records WHERE employee_id = 'race'").length, 1);
});

test("the punch, a page and the five-minute job finish one day together: once", async () => {
  shortDay("together");
  const hands = [db, db.another(), db.another()];
  assert.deepEqual(await Promise.all(hands.map((h) => finishPunch(h, "a-together"))), [true, true, true]);
  assert.deepEqual(left("together"), DONE);
});

test("cut off in the middle of a step: nothing half done, the job does the rest", async () => {
  shortDay("cut");
  // Refused after the old dock is taken away and before the new one is there.
  db.raw.exec("INSERT INTO payroll_hour_deductions (id, worker_id, date, hours, note, source) VALUES ('d-cut', 'cut', '2027-03-02', 1, 'older', 'AUTO')");
  db.raw.exec("ALTER TABLE payroll_hour_deductions ADD CONSTRAINT not_now CHECK (worker_id <> 'cut' OR note = 'older') NOT VALID");
  assert.equal(await finishPunch(db, "a-cut"), false);
  assert.deepEqual(left("cut").slice(0, 2), [[6], [[1, "AUTO"]]]);
  assert.match(left("cut")[2], / DOCK$/);
  assert.deepEqual(await finishPunchesLeft(db, () => true), { done: 0, failed: 1 });
  assert.match(left("cut")[2], / DOCK RETRY$/);
  db.raw.exec("ALTER TABLE payroll_hour_deductions DROP CONSTRAINT not_now");
  assert.deepEqual(await finishPunchesLeft(db, () => true), { done: 0, failed: 0 }, "two minutes are left to others");
  db.raw.exec("UPDATE attendance_records SET after_punch_open = '2026-01-01T00:00:00.000Z DOCK RETRY' WHERE id = 'a-cut'");
  assert.deepEqual(await finishPunchesLeft(db, () => true), { done: 1, failed: 0 });
  assert.deepEqual(left("cut"), DONE);
});

test("payslip approved, a dock by hand or hours typed before the work is done: they win", async () => {
  shortDay("paid", "HOURS DOCK", "2027-02-09"); // February is approved
  shortDay("byHand");
  db.raw.exec("INSERT INTO payroll_hour_deductions (id, worker_id, date, hours, note, source) VALUES ('d-hand', 'byHand', '2027-03-02', 2, 'by hand', 'MANUAL')");
  shortDay("typed");
  db.raw.exec("INSERT INTO working_hour_entries (id, attendance_id, worker_id, date, department_code, category, hours, notes) VALUES ('h-typed', 'a-typed', 'typed', '2027-03-02', 'FAB_SEW', '', 8, 'typed by the office')");
  assert.deepEqual(await finishPunchesLeft(db, () => true), { done: 3, failed: 0 });
  assert.deepEqual(left("paid"), [[6], [], null]);
  assert.deepEqual(left("byHand"), [[6], [[2, "MANUAL"]], null]);
  assert.deepEqual(left("typed"), [[8], [[3, "AUTO"]], null]);
});

test("the office corrects the times while the database gives up half way: all of it or nothing", async () => {
  shortDay("desk");
  db.raw.prepare("INSERT INTO dept_scan_events (id, workerid, date, departmentcode, atmin, createdat) VALUES ('scan-desk', 'desk', ?, 'FAB_SEW', 480, '2027-03-02T00:00:00.000Z')").run(TUE);
  assert.equal(await finishPunch(db, "a-desk"), true);
  const put = async (clockOut) => {
    const later = [];
    const res = await app.request("http://localhost/api/attendance/a-desk/times", { method: "PUT", headers: { "Content-Type": "application/json", authorization: "Bearer office-test-session" }, body: JSON.stringify({ clockOut }) },
      env, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
    const body = await res.json();
    await Promise.allSettled(later);
    return { status: res.status, body };
  };
  const out = () => all("SELECT clock_out AS o FROM attendance_records WHERE id = 'a-desk'")[0].o;
  // The old hours are deleted by then; this read is caught by its loader ("no scans").
  db.raw.exec("ALTER TABLE dept_scan_events RENAME TO scans_kept");
  db.raw.prepare("CREATE FUNCTION no_answer() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$").run();
  db.raw.exec("CREATE VIEW dept_scan_events AS SELECT * FROM scans_kept WHERE no_answer()");
  const cut = await put("16:00");
  assert.ok(cut.status >= 500, JSON.stringify(cut)); // a question cut off for its length is a 500, a busy database a 503
  assert.deepEqual([left("desk"), out()], [DONE, "15:00"]);
  db.raw.exec("DROP VIEW dept_scan_events; ALTER TABLE scans_kept RENAME TO dept_scan_events");
  // The same while the new hours are being written: a refused write is not on the adapter's list of refused reads.
  db.raw.prepare("CREATE FUNCTION no_answer_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$").run();
  db.raw.exec("CREATE TRIGGER no_hours BEFORE INSERT ON working_hour_entries FOR EACH ROW EXECUTE FUNCTION no_answer_row()");
  const cutWriting = await put("16:00");
  assert.ok(cutWriting.status >= 500, JSON.stringify(cutWriting));
  assert.deepEqual([left("desk"), out()], [DONE, "15:00"]);
  db.raw.exec("DROP TRIGGER no_hours ON working_hour_entries");
  const done = await put("16:00");
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([left("desk"), out()], [[[7], [[2, "AUTO"]], null], "16:00"]);
});
