// The worker's Today, History and punch, and the office punch, read attendance
// rows without the two selfies: they are up to 600 KB each and no reply shows them.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { makeDb, needsSqlite, TODAY, daysAgo, factory } from "./_worker-phone-db.mjs";
import workerApp from "../src/api/routes/worker.ts";
import attendanceApp from "../src/api/routes/attendance.ts";
import { attendanceWatch } from "../src/api/lib/entity-audit-routes.ts";

const PHOTO = "data:image/jpeg;base64," + "A".repeat(40_000);
const row = (id, date, clockOut) => ({
  id, employeeId: "w1", employeeName: "Worker 0", departmentCode: "FAB_SEW", departmentName: "Sewing",
  date, clockIn: "08:00", clockOut, status: "PRESENT", workingMinutes: 0, overtimeMinutes: 0,
  deptBreakdown: "[]", notes: "", clockInLat: 1.5, clockInLng: 2.5, clockInPhoto: PHOTO, clockOutPhoto: PHOTO,
});

function setup() {
  const base = factory();
  // One open day in the past: the clock-in's forgotten punch-out reads it too.
  const db = makeDb({ ...base, attendance_records: [row("att-today", TODAY, null), row("att-old", daysAgo(3), null)] });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("userRole", "SUPER_ADMIN");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/office", attendanceApp);
  app.route("/", workerApp);
  const call = async (path, body, token = true) => {
    const res = await app.request(path, {
      method: body ? "POST" : "GET",
      headers: { ...(token ? { "x-worker-token": "t-w1" } : {}), "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }, {});
    return { status: res.status, text: await res.text() };
  };
  const read = () => db.read("attendance_records");
  return { db, call, read };
}

const noPhotoRead = (read) => {
  assert.ok(read().length > 0, "the request read the attendance rows");
  assert.ok(!JSON.stringify(read()).includes("data:image"), "a selfie was read from the database");
};

const CALLS = [
  ["today", "/today"],
  ["history", `/history?from=${daysAgo(7)}&to=${TODAY}`],
  ["clock in", "/clock", { action: "CLOCK_IN", lat: 1.5, lng: 2.5, photo: PHOTO }],
  ["clock out", "/clock", { action: "CLOCK_OUT", lat: 1.5, lng: 2.5, photo: PHOTO }],
  ["office clock in", "/office", { action: "CLOCK_IN", employeeId: "w1", date: TODAY }],
  ["office clock out", "/office", { action: "CLOCK_OUT", employeeId: "w1", date: TODAY, time: "18:00" }],
];
for (const [name, path, body] of CALLS) {
  test(`${name}: no selfie is read or sent`, needsSqlite, async () => {
    const { call, read } = setup();
    const res = await call(path, body);
    assert.ok(res.status === 200 || res.status === 201, res.text);
    assert.ok(!res.text.includes("data:image"), "the reply carries a selfie");
    assert.ok(res.text.length < 2000 || path !== "/clock", `punch reply is ${res.text.length} bytes`);
    noPhotoRead(read);
  });
}

test("the punch reply keeps every other field of the row", needsSqlite, async () => {
  const { call } = setup();
  const data = JSON.parse((await call("/clock", { action: "CLOCK_IN", lat: 1.5, lng: 2.5, photo: PHOTO })).text).data;
  const { clockInPhoto, clockOutPhoto, ...want } = row("att-today", TODAY, null);
  for (const [k, v] of Object.entries(want)) assert.equal(data[k], v, k);
  assert.ok(clockInPhoto && clockOutPhoto && data.hasclockinphoto);
});

test("the change journal sees whether a selfie is there, not the selfie", needsSqlite, async () => {
  const { db, read } = setup();
  const tracked = await attendanceWatch(db.DB, "w1", [TODAY]).load();
  // Under the column's own name and as the journal's own mark, so an entry reads as it always did.
  assert.equal(tracked[0].fields.clockinphoto, "[photo]");
  assert.ok(!("hasclockinphoto" in tracked[0].fields));
  noPhotoRead(read);
});
