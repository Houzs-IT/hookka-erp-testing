// The clock-record push to Houzs HRMS (src/api/lib/hrms-push.ts): how Hookka's local
// "HH:MM" day rows become HRMS records, who is left out, and when nothing is sent.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildHrmsRecords,
  hrmsWindowStart,
  hrmsPushSummary,
  runHrmsAttendancePush,
  HRMS_ATTENDANCE_URL,
} from "../src/api/lib/hrms-push.ts";
import { normalizeHrmsEmployeeNo, HRMS_SELF_APPLY_STATEMENTS } from "../src/api/lib/ensure-hrms-columns.ts";

const row = (o) => ({ emp_no: "EMP-001", hrms_employee_no: "ZZHK0001", date: "2026-12-10", clock_in: "08:00", clock_out: null, ...o });

test("adds the Malaysia offset, and sends clock-in alone until there is a clock-out", () => {
  const { records } = buildHrmsRecords([row({}), row({ hrms_employee_no: "zzhk0002 ", clock_out: "17:30" })]);
  assert.deepEqual(records, [
    { employee_no: "ZZHK0001", clock_in: "2026-12-10T08:00:00+08:00" },
    { employee_no: "ZZHK0002", clock_in: "2026-12-10T08:00:00+08:00", clock_out: "2026-12-10T17:30:00+08:00" },
  ]);
});

test("a clock-out earlier than the clock-in is the next morning", () => {
  const { records } = buildHrmsRecords([row({ date: "2026-12-31", clock_in: "20:00", clock_out: "04:15" })]);
  assert.equal(records[0].clock_out, "2027-01-01T04:15:00+08:00");
});

test("a worker with no HRMS number is not sent but is listed for HR", () => {
  const { records, notLinked } = buildHrmsRecords([
    row({ emp_no: "EMP-002", hrms_employee_no: null }),
    row({ emp_no: "EMP-002", hrms_employee_no: "", date: "2026-12-11" }),
    row({}),
  ]);
  assert.equal(records.length, 1);
  assert.deepEqual(notLinked, ["EMP-002"]);
});

test("rows with no usable clock-in or date are skipped", () => {
  const { records } = buildHrmsRecords([
    row({ clock_in: null }), row({ clock_in: "" }), row({ clock_in: "25:00" }), row({ date: "10/12/2026" }),
    row({ clock_in: "8:05:00", clock_out: "8:05" }),
  ]);
  assert.deepEqual(records, [{ employee_no: "ZZHK0001", clock_in: "2026-12-10T08:05:00+08:00" }]);
});

test("the window is today and the two days before, in Malaysia time", () => {
  assert.equal(hrmsWindowStart(new Date("2026-12-10T17:00:00Z")), "2026-12-09");
  assert.equal(hrmsWindowStart(new Date("2026-12-10T15:00:00Z")), "2026-12-08");
});

function fakeDb(results) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          calls.push({ sql, args });
          return { all: async () => ({ results }), run: async () => ({}), first: async () => null };
        },
        all: async () => ({ results }),
        run: async () => ({}),
      };
    },
    batch: async () => [],
    exec: async () => ({}),
  };
}

test("sends nothing and reads nothing until the key is set", async () => {
  const db = fakeDb([row({})]);
  let sent = 0;
  const r = await runHrmsAttendancePush(db, { HRMS_ATTENDANCE_KEY: "short" }, new Date(), async () => { sent++; return new Response("{}"); });
  assert.equal(r.state, "off");
  assert.equal(sent, 0);
  assert.equal(db.calls.length, 0);
  assert.equal(hrmsPushSummary(r), "off: HRMS_ATTENDANCE_KEY is not set");
});

test("posts the records with the key and adds up HRMS's answer", async () => {
  const db = fakeDb([row({}), { empNo: "EMP-009", hrmsEmployeeNo: null, date: "2026-12-10", clockIn: "07:00", clockOut: null }]);
  const seen = [];
  const key = "k".repeat(64);
  const r = await runHrmsAttendancePush(db, { HRMS_ATTENDANCE_KEY: key }, new Date("2026-12-10T05:00:00Z"), async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ saved: 1, updated: 0, duplicates: 0, rejected: [{ reason: "no employee with this number in this company in HRMS" }] }));
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, HRMS_ATTENDANCE_URL);
  assert.equal(seen[0].init.headers.authorization, `Bearer ${key}`);
  assert.deepEqual(JSON.parse(seen[0].init.body).records, [{ employee_no: "ZZHK0001", clock_in: "2026-12-10T08:00:00+08:00" }]);
  assert.deepEqual({ saved: r.saved, rejected: r.rejected, notLinked: r.notLinked }, { saved: 1, rejected: 1, notLinked: ["EMP-009"] });
  assert.match(hrmsPushSummary(r), /1x no employee with this number in this company in HRMS/);
  assert.match(hrmsPushSummary(r), /not sent: EMP-009/);
  const read = db.calls.find((c) => /FROM attendance_records/.test(c.sql));
  assert.deepEqual(read.args, ["hookka", "2026-12-08"]);
});

test("a refused batch fails the run with a reason HR can act on", async () => {
  const db = fakeDb([row({})]);
  await assert.rejects(
    runHrmsAttendancePush(db, { HRMS_ATTENDANCE_KEY: "k".repeat(64) }, new Date(), async () => new Response("{}", { status: 401 })),
    /HTTP 401 \(the key does not match HRMS\)/,
  );
});

test("HRMS numbers are upper-cased; junk is refused; empty clears", () => {
  assert.equal(normalizeHrmsEmployeeNo(" hkfw0001 "), "HKFW0001");
  assert.equal(normalizeHrmsEmployeeNo(""), "");
  assert.equal(normalizeHrmsEmployeeNo(null), "");
  for (const bad of ["H", "HK 0001", "HK0001;", "-HK1", "X".repeat(21)]) assert.equal(normalizeHrmsEmployeeNo(bad), null);
});

test("the column and its one-worker-per-number index are self-applied", () => {
  assert.ok(HRMS_SELF_APPLY_STATEMENTS.some((s) => /ADD COLUMN IF NOT EXISTS hrms_employee_no TEXT/.test(s)));
  assert.ok(HRMS_SELF_APPLY_STATEMENTS.some((s) => /CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_hrms_employee_no/.test(s)));
});
