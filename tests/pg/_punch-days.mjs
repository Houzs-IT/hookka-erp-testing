// Invented days of invented workers, punched on the phone through the real app on
// real Postgres. `playDays` answers everything the punches left behind; what the
// app answered BEFORE the punch was split from its follow-up work (2026-12-27) is
// kept in punch-days.json, made by running this same file on that code.
import { mock } from "node:test";
import { wholeApp } from "./_app.mjs";

const AT = { lat: 1.5, lng: 103.5 };
const PHOTO = "data:image/jpeg;base64,QUFB";
const SECRET = "test-cron-secret-0001";
/** Malaysia wall clock. */
export const at = (day, time) => Date.parse(`${day}T${time}:00+08:00`);

// Tue 2 Mar 2027 is an ordinary day, Wed 3 Mar a public holiday, Sun 7 Mar a Sunday,
// February is a month with an approved payslip.
const TUE = "2027-03-02";
export const PLAN = {
  normal: [["IN", TUE, "08:00"], ["OUT", TUE, "18:00"]],
  late: [["IN", TUE, "08:24"], ["OUT", TUE, "18:00"]],
  leftEarly: [["IN", TUE, "08:00"], ["OUT", TUE, "15:30"]],
  overtime: [["IN", TUE, "07:55"], ["OUT", TUE, "20:10"]],
  forgotOut: [["IN", "2027-03-01", "08:05"], ["IN", TUE, "08:00"], ["OUT", TUE, "18:00"]],
  forgotTwoDays: [["IN", "2027-02-26", "08:05"], ["REOPEN", "2027-02-26"], ["IN", "2027-03-01", "18:03"], ["REOPEN", "2027-02-26"], ["IN", TUE, "08:00"]],
  forgotAndStayedAway: [["IN", "2027-03-01", "08:05"]],
  brokenPunch: [["IN", TUE, "18:01"], ["OUT", TUE, "18:02"]],
  twoDepartments: [["IN", TUE, "08:00"], ["SCAN", TUE, "10:00", "FAB_CUT", "SOFA"], ["SCAN", TUE, "14:30", "PACKING"], ["OUT", TUE, "18:00"]],
  holiday: [["IN", "2027-03-03", "08:00"], ["OUT", "2027-03-03", "13:00"]],
  sunday: [["IN", "2027-03-07", "08:00"], ["OUT", "2027-03-07", "13:00"]],
  approvedMonth: [["IN", "2027-02-10", "08:00"], ["OUT", "2027-02-10", "15:00"]],
  manualDock: [["IN", TUE, "08:00"], ["DOCK", TUE], ["OUT", TUE, "15:00"]],
  officeHours: [["IN", TUE, "08:00"], ["HOURS", TUE, 6, "typed by the office"], ["OUT", TUE, "18:00"]],
  otherWorkApproved: [["IN", TUE, "08:00"], ["HOURS", TUE, 1.5, "Non-production (approved): cleaning"], ["OUT", TUE, "18:00"]],
  shortShift: [["IN", TUE, "08:00"], ["OUT", TUE, "16:30"]],
  outTwice: [["IN", TUE, "08:00"], ["OUT", TUE, "15:00"], ["OUT", TUE, "18:00"]],
  inTwice: [["IN", TUE, "08:00"], ["IN", TUE, "09:00"], ["OUT", TUE, "18:00"]],
  noDepartment: [["IN", TUE, "08:00"], ["OUT", TUE, "17:00"]],
  neverIn: [["OUT", TUE, "18:00"]],
  officeRow: [["ROW", TUE], ["OUT", TUE, "18:00"]],
  officeRowThenIn: [["ROW", TUE], ["IN", TUE, "08:10"], ["OUT", TUE, "17:30"]],
};

// Columns added after punch-days.json was made (why a punch has no location): these days all carry one.
const NEWER = ["clockInNoLocation", "clockOutNoLocation", "clock_in_no_location", "clock_out_no_location"];
const no = (row, ...keys) => Object.fromEntries(Object.entries(row).filter(([k]) => !keys.includes(k)));

export async function playDays() {
  mock.timers.enable({ apis: ["Date"], now: at("2027-02-01", "08:00") });
  try {
    const { db, call } = wholeApp({ CRON_SECRET: SECRET });
    db.raw.exec(`
      INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'FAB_SEW', 'Sewing', 'Sew', 1, 1), ('d2', 'FAB_CUT', 'Cutting', 'Cut', 2, 1), ('d3', 'PACKING', 'Packing', 'Pack', 3, 1);
      INSERT INTO kv_config (key, value) VALUES ('public_holidays', '["2027-03-03"]');`);
    const names = Object.keys(PLAN);
    for (const n of names) {
      const home = n === "noDepartment" ? ["NULL", "NULL"] : ["'d1'", "'FAB_SEW'"];
      db.raw.exec(`INSERT INTO workers (id, emp_no, name, department_id, department_code, department_codes, status, working_hours_per_day) VALUES ('${n}', 'E-${n}', 'Worker ${n}', ${home[0]}, ${home[1]}, '["FAB_SEW","FAB_CUT","PACKING"]', 'ACTIVE', ${n === "shortShift" ? 7.5 : 9});
        INSERT INTO worker_tokens (token, worker_id, issued_at) VALUES ('t-${n}', '${n}', ${Date.now()});`);
    }
    db.raw.exec(`INSERT INTO payslips (id, employee_id, employee_name, employee_no, period, status) VALUES ('ps1', 'approvedMonth', 'x', 'x', '2027-02', 'APPROVED')`);
    const out = {};
    for (const n of names) {
      const replies = [];
      for (const [what, day, a, b, cat] of PLAN[n]) {
        const row = () => db.raw.prepare("SELECT id FROM attendance_records WHERE employee_id = ? AND date = ?").get(n, day).id;
        if (what === "HOURS") db.raw.prepare("INSERT INTO working_hour_entries (id, attendance_id, worker_id, date, department_code, category, hours, notes) VALUES (?, ?, ?, ?, 'FAB_SEW', '', ?, ?)").run(`h-${n}`, row(), n, day, a, b);
        else if (what === "DOCK") db.raw.prepare("INSERT INTO payroll_hour_deductions (id, worker_id, date, hours, note, source) VALUES (?, ?, ?, 2, 'by hand', 'MANUAL')").run(`m-${n}`, n, day);
        else if (what === "ROW") db.raw.prepare("INSERT INTO attendance_records (id, employee_id, employee_name, department_code, department_name, date, status, working_minutes, overtime_minutes, dept_breakdown, notes) VALUES (?, ?, ?, 'FAB_SEW', 'Sew', ?, 'PRESENT', 0, 0, '[]', '')").run(`o-${n}`, n, `Worker ${n}`, day);
        else if (what === "REOPEN") db.raw.prepare("UPDATE attendance_records SET clock_out = NULL WHERE employee_id = ? AND date = ?").run(n, day);
        else {
          mock.timers.setTime(at(day, a));
          db.raw.prepare("UPDATE worker_tokens SET issued_at = ? WHERE worker_id = ?").run(Date.now(), n);
          const res = what === "SCAN"
            ? await call("POST", "/api/worker/dept-scan", { departmentCode: b, category: cat }, { "x-worker-token": `t-${n}` })
            : await call("POST", "/api/worker/clock", { action: `CLOCK_${what}`, ...AT, photo: PHOTO }, { "x-worker-token": `t-${n}` });
          if (what !== "SCAN") replies.push([res.status, res.body.data ? no(res.body.data, "id", ...NEWER) : res.body]);
        }
      }
      out[n] = { replies };
    }
    mock.timers.setTime(at("2027-03-08", "00:30"));
    await call("POST", "/api/internal/auto-clockout", {}, { "x-cron-secret": SECRET });
    const rows = (sql, n) => db.raw.prepare(sql).all(n);
    for (const n of names) {
      out[n].attendance = rows("SELECT * FROM attendance_records WHERE employee_id = ? ORDER BY date", n).map((r) => no(r, "id", "created_at", "updated_at", "after_punch_open", ...NEWER));
      out[n].hours = rows("SELECT date, department_code, category, hours, notes FROM working_hour_entries WHERE worker_id = ? ORDER BY date, department_code, category", n);
      out[n].docks = rows("SELECT date, hours, note, source FROM payroll_hour_deductions WHERE worker_id = ? ORDER BY date", n);
    }
    // What the change log (Attendance, History) says about it.
    for (const n of names) {
      out[n].journal = rows("SELECT action, source, actor_user_id, actor_user_name, actor_role, before_json, after_json FROM audit_events WHERE resource = 'attendance' AND resource_id = ? ORDER BY ctid", n)
        .map((r) => ({ ...r, before_json: JSON.parse(r.before_json), after_json: JSON.parse(r.after_json) }));
    }
    return { days: JSON.parse(JSON.stringify(out)), db, call };
  } finally {
    mock.timers.reset();
  }
}
