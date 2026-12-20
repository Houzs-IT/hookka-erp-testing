// ---------------------------------------------------------------------------
// attendance-edit-times.test.mjs — PUT /api/attendance/:id/times (owner
// 2026-12-20): the office corrects a day's punch times (a phone that punched
// everyone at 12:00 is put back to 08:00) and reopens a day punched out by
// mistake (clockOut: null keeps the clock-in so the worker can scan and punch
// out again). Runs the real route against a small in-memory DB stub.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type stripping */
}

function makeDb({ att, entries = [], lockedMonth = false } = {}) {
  const st = { att: att ? { ...att } : null, entries: entries.map((e) => ({ ...e })), docks: [{ workerId: "w1", date: "2026-12-20", source: "AUTO" }], log: [] };
  function prepare(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    let bound = [];
    const obj = {
      bind(...a) {
        bound = a;
        return obj;
      },
      async first() {
        if (/FROM attendance_records WHERE id = \? AND orgId = \?/i.test(s)) return st.att && st.att.id === bound[0] ? { ...st.att } : null;
        if (/FROM attendance_records WHERE employeeId = \? AND date = \? AND orgId = \?/i.test(s)) return st.att && st.att.employeeId === bound[0] && st.att.date === bound[1] ? { ...st.att } : null;
        if (/FROM workers w LEFT JOIN departments d/i.test(s)) return bound[0] === "w1" ? { id: "w1", name: "Ko Ko", departmentCode: "UPH", deptShortName: "Upholstery" } : null;
        if (/SELECT workingHoursPerDay FROM workers/i.test(s)) return { workingHoursPerDay: 9 };
        if (/FROM payslips WHERE period = \?/i.test(s)) return { c: lockedMonth ? 1 : 0 };
        return null;
      },
      async all() {
        if (/FROM working_hour_entries WHERE attendanceId = \?/i.test(s)) return { results: st.entries.map((e) => ({ ...e })) };
        return { results: [] };
      },
      async run() {
        if (/^INSERT INTO attendance_records/i.test(s)) {
          st.att = { id: bound[0], employeeId: bound[1], departmentCode: bound[3], date: bound[5], clockIn: null, clockOut: null, workingMinutes: 0, overtimeMinutes: 0 };
          st.log.push("insert");
        } else if (/^UPDATE attendance_records SET clockIn = \?, clockOut = \?, workingMinutes = \?/i.test(s)) {
          const [clockIn, clockOut, workingMinutes, overtimeMinutes] = bound;
          Object.assign(st.att, { clockIn, clockOut, workingMinutes, overtimeMinutes });
          st.log.push("update");
        } else if (/^UPDATE attendance_records SET clockOutLat = NULL, clockOutLng = NULL, clockOutPhoto = NULL/i.test(s)) {
          st.log.push("clear-out-photo");
        } else if (/^DELETE FROM working_hour_entries WHERE attendanceId = \? AND notes LIKE 'Auto from punch%'/i.test(s)) {
          st.entries = st.entries.filter((e) => !String(e.notes ?? "").startsWith("Auto from punch"));
          st.log.push("delete-auto-rows");
        } else if (/^DELETE FROM payroll_hour_deductions/i.test(s)) {
          st.docks = [];
          st.log.push("delete-dock");
        }
        return { meta: { changes: 1 } };
      },
    };
    return obj;
  }
  return { st, db: { prepare, batch: async (l) => Promise.all(l.map((x) => x.run())) } };
}

async function appFor(db, role = "SUPER_ADMIN") {
  const mod = await import("../src/api/routes/attendance.ts");
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", role);
    c.set("userId", "user-1");
    c.set("orgId", "org-1");
    await next();
  });
  parent.route("/", mod.default);
  return parent;
}
const post = (app, path, body) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const put = (app, id, body) => app.request(`/${id}/times`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const REC = { id: "att-1", employeeId: "w1", departmentCode: "UPH", date: "2026-12-20", clockIn: "12:00", clockOut: "12:01", workingMinutes: 1, overtimeMinutes: 0 };

test("clockOut null reopens the day: the clock-in stays, the clock-out and its hours go", async () => {
  const { st, db } = makeDb({ att: REC });
  const r = await put(await appFor(db), "att-1", { clockOut: null });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.data.clockIn, "12:00");
  assert.equal(j.data.clockOut, null);
  assert.equal(st.att.clockOut, null);
  assert.equal(st.att.clockIn, "12:00");
  assert.equal(st.att.workingMinutes, 0);
  assert.equal(st.att.overtimeMinutes, 0);
  assert.ok(st.log.includes("delete-dock"), "the automatic dock from the old punch-out is cleared");
  assert.ok(st.log.includes("clear-out-photo"), "the old punch-out selfie and location are cleared with it");
});

test("editing a clock-out time (not releasing) keeps the punch-out photo", async () => {
  const { st, db } = makeDb({ att: { ...REC, clockIn: "08:00", clockOut: "17:00" } });
  assert.equal((await put(await appFor(db), "att-1", { clockOut: "17:30" })).status, 200);
  assert.ok(!st.log.includes("clear-out-photo"));
});

test("a wrong clock-in is put back to 08:00 and the minutes follow (out 17:00 = 540 min)", async () => {
  const { st, db } = makeDb({ att: { ...REC, clockIn: "12:00", clockOut: "17:00" }, entries: [{ id: "e1", notes: "Auto from punch — set category" }] });
  const r = await put(await appFor(db), "att-1", { clockIn: "08:00" });
  assert.equal(r.status, 200);
  assert.equal(st.att.clockIn, "08:00");
  assert.equal(st.att.clockOut, "17:00");
  assert.equal(st.att.workingMinutes, 540);
  assert.ok(st.log.includes("delete-auto-rows"), "the 'Auto from punch' rows made from the old times are dropped, so they are written again");
});

test("working-hour rows the office keyed by hand are never touched", async () => {
  const { st, db } = makeDb({ att: { ...REC, clockIn: "12:00", clockOut: "17:00" }, entries: [{ id: "e1", notes: "Auto from punch" }, { id: "e2", notes: "PO-1234 overtime" }] });
  const r = await put(await appFor(db), "att-1", { clockIn: "08:00" });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.data.handKeyedRows, 1);
  assert.ok(!st.log.includes("delete-auto-rows"));
  assert.equal(st.entries.length, 2);
});

test("refused: out before in, a bad time, an empty body, a missing record, an approved payroll month, no permission", async () => {
  const { db } = makeDb({ att: REC });
  const app = await appFor(db);
  assert.equal((await put(app, "att-1", { clockIn: "13:00", clockOut: "12:30" })).status, 400);
  assert.equal((await put(app, "att-1", { clockIn: "25:99" })).status, 400);
  assert.equal((await put(app, "att-1", {})).status, 400);
  assert.equal((await put(app, "nope", { clockIn: "08:00" })).status, 404);
  const locked = makeDb({ att: REC, lockedMonth: true });
  assert.equal((await put(await appFor(locked.db), "att-1", { clockIn: "08:00" })).status, 409);
  const none = await appFor(db, "WORKER");
  assert.ok([401, 403].includes((await put(none, "att-1", { clockIn: "08:00" })).status));
});

test("an unchanged time changes nothing", async () => {
  const { st, db } = makeDb({ att: REC });
  const r = await put(await appFor(db), "att-1", { clockIn: "12:00" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data.changed, false);
  assert.deepEqual(st.log, []);
});

test("the Attendance tab has Edit times, Reopen day and a set-for-everyone bar", () => {
  const src = readFileSync(new URL("../src/pages/employees.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /\/api\/attendance\/\$\{r\.id\}\/times/);
  assert.match(src, /Edit times/);
  assert.match(src, /Reopen day/);
  assert.match(src, /Fix everyone shown/);
  assert.match(src, /clockOut: editOut \|\| null/);
});

test("POST /punch keys a day for a worker who never punched (08:00 to 17:00 = 540 min)", async () => {
  const { st, db } = makeDb({ att: null });
  const r = await post(await appFor(db), "/punch", { employeeId: "w1", date: "2026-12-20", clockIn: "08:00", clockOut: "17:00" });
  assert.equal(r.status, 200);
  assert.ok(st.log.includes("insert"));
  assert.equal(st.att.clockIn, "08:00");
  assert.equal(st.att.clockOut, "17:00");
  assert.equal(st.att.workingMinutes, 540);
});

test("POST /punch fills a bare record (the grid made one with no times) and refuses a day that already has a clock-in", async () => {
  const bare = makeDb({ att: { ...REC, clockIn: null, clockOut: null } });
  assert.equal((await post(await appFor(bare.db), "/punch", { employeeId: "w1", date: "2026-12-20", clockIn: "08:00" })).status, 200);
  assert.equal(bare.st.att.clockIn, "08:00");
  assert.ok(!bare.st.log.includes("insert"), "the bare record is reused, not duplicated");
  const has = makeDb({ att: REC });
  assert.equal((await post(await appFor(has.db), "/punch", { employeeId: "w1", date: "2026-12-20", clockIn: "08:00" })).status, 409);
  const none = makeDb({ att: null });
  assert.equal((await post(await appFor(none.db), "/punch", { employeeId: "ghost", date: "2026-12-20", clockIn: "08:00" })).status, 404);
  assert.equal((await post(await appFor(none.db), "/punch", { employeeId: "w1", date: "2026-12-20", clockIn: "17:00", clockOut: "08:00" })).status, 400);
});

test("the Working Hours grid: the row's own Save (and Save All) writes changed in / out times; an emptied clock-out releases the day; no extra button", () => {
  const src = readFileSync(new URL("../src/pages/employees.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /"\/api\/attendance\/punch"/);
  assert.match(src, /clockOut: row\.clockOut \|\| null/);
  assert.match(src, /Release this day for punch-out\?/);
  // saveRow: changed punch -> savePunch, before anything else
  assert.match(src, /if \(punchChanged\(row\)\) \{\n\s+await savePunch\(row\);\n\s+return;\n\s+\}/);
  // Save All: each worker-day's punch once, then reload
  assert.match(src, /savePunch\(r, \{ batch: true \}\)/);
  assert.ok(!/Save punch/.test(src.replace(/the row's Save[^\n]*/g, "")), "no separate Save punch button");
});
