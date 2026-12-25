// Who the clock in / clock out push goes to (src/api/lib/clock-reminder.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

const { clockReminderTargets } = await import("../src/api/lib/clock-reminder.ts");

// 2026-12-23 is a Wednesday, 2026-12-27 a Sunday, 2026-12-25 a public holiday.
const WORKDAY = "2026-12-23";
const IDS = ["not-in", "in", "out", "leave", "gone"];

function fakeDb({ fail = [] } = {}) {
  const tables = {
    kv_config: [{ value: JSON.stringify(["2026-12-25"]) }],
    workers: ["not-in", "in", "out", "leave"].map((id) => ({ id })),
    attendance_records: [
      { employeeId: "in", clockIn: "08:00", clockOut: null },
      { employeeId: "out", clockIn: "08:00", clockOut: "18:00" },
    ],
    leaves: [{ workerId: "leave" }],
  };
  return {
    prepare(sql) {
      const table = /FROM (\w+)/.exec(sql)[1];
      const read = () => {
        if (fail.includes(table)) throw new Error("unreadable");
        return tables[table];
      };
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: read() }),
        first: async () => read()[0],
      };
      return stmt;
    },
  };
}

const targets = (kind, day, opts) => clockReminderTargets(fakeDb(opts), kind, day, IDS);

test("clock in: only employed people with no clock-in who are not on leave", async () => {
  assert.deepEqual(await targets("IN", WORKDAY), ["not-in"]);
});

test("clock in: nobody on a Sunday or a public holiday", async () => {
  assert.deepEqual(await targets("IN", "2026-12-27"), []);
  assert.deepEqual(await targets("IN", "2026-12-25"), []);
});

test("clock out: only people clocked in and not yet clocked out, any day", async () => {
  assert.deepEqual(await targets("OUT", WORKDAY), ["in"]);
  assert.deepEqual(await targets("OUT", "2026-12-27"), ["in"]);
});

test("a leave, attendance, holiday or worker list that cannot be read sends rather than stays silent", async () => {
  assert.deepEqual(await targets("IN", WORKDAY, { fail: ["leaves"] }), ["not-in", "leave"]);
  assert.deepEqual(await targets("IN", WORKDAY, { fail: ["attendance_records"] }), ["not-in", "in", "out"]);
  assert.deepEqual(await targets("OUT", WORKDAY, { fail: ["attendance_records"] }), ["not-in", "in", "out", "leave"]);
  assert.deepEqual(await targets("IN", "2026-12-25", { fail: ["kv_config"] }), ["not-in"]);
  assert.deepEqual(await targets("IN", WORKDAY, { fail: ["workers"] }), ["not-in", "gone"]);
});
