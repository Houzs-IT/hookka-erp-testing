// Owner 2026-12-27 (replaces 2026-11-23, "location required"): a phone that gives no location still clocks in and
// out with the selfie. The punch is saved without coordinates, with the reason when the phone told it, and the
// office sees "No location". The position is asked for first, never an old one, never a made-up one.
import { missingLangs } from "./worker-words.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { one } from "./_work-order-db.mjs";
import { openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import worker from "../src/api/routes/worker.ts";
import { noLocationDetail, noLocationPunches } from "../src/lib/punch-location.ts";
import { getPunchLocation } from "../src/pages/worker/punch-place.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const PHOTO = "data:image/jpeg;base64,QQ==";
const AT = { lat: 1.5, lng: 103.5 };

function phone(db) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); await next(); });
  app.route("/", worker);
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const call = async (path, body) => {
    const res = await app.request(path, { headers: { "x-worker-token": "t1" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) }, {}, ctx);
    return { status: res.status, body: await res.json() };
  };
  return { punch: (action, more = {}) => call("/clock", { action, photo: PHOTO, ...more }), home: async () => (await call("/today")).body.data.attendance };
}
const day = (db) => one(db, "SELECT * FROM attendance_records WHERE employee_id = 'w1' AND date = ?", today());
const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  await fn(db, phone(db));
});

t("no location: clock in and out are saved, with the reason, and Home says so", async (db, st) => {
  assert.equal((await st.punch("CLOCK_IN", { noLocation: "denied" })).status, 200);
  assert.equal((await st.home()).noLocation, true);
  assert.equal((await st.punch("CLOCK_OUT", { noLocation: "timeout" })).status, 200);
  const row = day(db);
  assert.deepEqual([row.clockinlat, row.clockinlng, row.clockoutlat, row.clockoutlng], [null, null, null, null]);
  assert.deepEqual([row.clock_in_no_location, row.clock_out_no_location], ["denied", "timeout"]);
  assert.ok(row.clock_in && row.clock_out);
  assert.equal((await st.home()).noLocation, true);
});

t("half a position is none; an unknown reason is not stored; a position carries no reason", async (db, st) => {
  await st.punch("CLOCK_IN", { lat: 1.5, noLocation: "elsewhere" });
  assert.deepEqual([day(db).clockinlat, day(db).clock_in_no_location], [null, null]);
  await st.punch("CLOCK_OUT", { ...AT, noLocation: "denied" });
  assert.deepEqual([day(db).clockoutlat, day(db).clock_out_no_location], [AT.lat, null]);
  assert.equal((await st.home()).noLocation, false, "Home speaks of the latest punch");
});

t("a clock-in sent again keeps the place of the first: not lost, not given later", async (db, st) => {
  await st.punch("CLOCK_IN", AT);
  await st.punch("CLOCK_IN", { noLocation: "unavailable" });
  assert.deepEqual([day(db).clockinlat, day(db).clock_in_no_location], [AT.lat, null]);
  db.raw.exec("DELETE FROM attendance_records");
  await st.punch("CLOCK_IN", { noLocation: "timeout" });
  await st.punch("CLOCK_IN", AT);
  assert.deepEqual([day(db).clockinlat, day(db).clock_in_no_location], [null, "timeout"]);
});

t("a clock-out never takes over the clock-in's position, and the hours do not change with it", async (db, st) => {
  await st.punch("CLOCK_IN", AT);
  db.raw.exec("UPDATE attendance_records SET clock_in = '00:00'");
  const res = await st.punch("CLOCK_OUT", { noLocation: "denied" });
  assert.equal(res.status, 200);
  assert.equal(day(db).clockoutlat, null);
  const [h, m] = day(db).clock_out.split(":").map(Number);
  assert.equal(day(db).working_minutes, h * 60 + m);
});

t("a clock-in on a day the office made without one records the phone's lack of location", async (db, st) => {
  const office = packApp(db);
  await office("POST", "/api/attendance", { employeeId: "w1", date: today(), action: "CLOCK_IN", time: "08:00" });
  await st.punch("CLOCK_IN", { noLocation: "unavailable" });
  assert.deepEqual([day(db).clock_in, day(db).clock_in_no_location], ["08:00", "unavailable"]);
});

test("the office mark: phone punches only, in plain words", () => {
  const phoneIn = { clockIn: "08:00", hasClockInPhoto: true, clockInLat: null, clockInLng: null };
  assert.deepEqual(noLocationPunches({ ...phoneIn, clockInNoLocation: "denied" }), [{ which: "in", reason: "denied" }]);
  assert.equal(noLocationDetail({ ...phoneIn, clockInNoLocation: "denied" }), "Clock in: not allowed on the phone");
  assert.equal(noLocationDetail({ ...phoneIn, clockOut: "18:00", hasClockOutPhoto: true }), "Clock in: reason not given. Clock out: reason not given");
  assert.deepEqual(noLocationPunches({ clockIn: "08:00", hasClockInPhoto: false }), [], "a time the office keyed");
  assert.deepEqual(noLocationPunches({ ...phoneIn, clockInLat: 1.5, clockInLng: 103.5 }), []);
  assert.deepEqual(noLocationPunches({ ...phoneIn, clockOut: null, hasClockOutPhoto: true, clockInLat: 1, clockInLng: 1 }), [], "a reopened day");
});

/** A phone as the page sees it. `answer`: a position, an error code, or nothing at all. */
async function asPhone({ permission = "prompt", answer }, fn) {
  const was = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const asked = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      permissions: { query: async () => ({ state: permission }) },
      geolocation: {
        getCurrentPosition(ok, fail, options) {
          asked.push(options);
          if (answer?.coords) ok(answer);
          else if (answer) fail(answer);
        },
      },
    },
  });
  try {
    return await fn(asked);
  } finally {
    Object.defineProperty(globalThis, "navigator", was);
  }
}

test("the phone is asked with a short wait and never for an old position", async () => {
  await asPhone({ answer: { coords: { latitude: 1.5, longitude: 103.5 } } }, async (asked) => {
    assert.deepEqual(await getPunchLocation(), AT);
    assert.deepEqual(asked, [{ enableHighAccuracy: false, timeout: 8000, maximumAge: 0 }]);
  });
});

test("refused, no position and no answer each come back as their reason", async () => {
  for (const [code, reason] of [[1, "denied"], [2, "unavailable"], [3, "timeout"]]) {
    await asPhone({ answer: { code } }, async () => assert.deepEqual(await getPunchLocation(), { noLocation: reason }));
  }
  await asPhone({ permission: "denied" }, async (asked) => {
    assert.deepEqual(await getPunchLocation(), { noLocation: "denied" });
    assert.equal(asked.length, 0, "a phone that says denied is not asked again");
  });
});

test("a phone that never answers does not hold the punch", async (tm) => {
  tm.mock.timers.enable({ apis: ["setTimeout"] });
  await asPhone({}, async () => {
    const place = getPunchLocation();
    await new Promise((r) => setImmediate(r));
    tm.mock.timers.tick(20_000);
    assert.deepEqual(await place, { noLocation: "timeout" });
  });
});

test("the worker's words exist in all four languages", () => {
  for (const key of ["home.savedNoLocation", "home.locationNeededBody", "home.locationHowTo", "home.locationNeededTitle", "home.locationRetry"]) {
    assert.deepEqual(missingLangs(key), [], key);
  }
  const page = read("src/pages/worker/index.tsx");
  assert.match(page, /\{t\("home\.savedNoLocation"\)\}/);
  assert.doesNotMatch(page, /LOCATION_REQUIRED|locPopup/);
});

test("the factory fence is 150 m everywhere it is drawn", async () => {
  const { DEFAULT_FACTORY_GEOFENCE } = await import("../src/api/lib/geofence.ts");
  assert.equal(DEFAULT_FACTORY_GEOFENCE.radiusM, 150);
  assert.match(read("src/pages/employees.tsx"), /radiusM: 150 \}/);
  assert.match(read("src/pages/m/screens/employees/attendance-location.ts"), /radiusM: 150 \}/);
  assert.match(read("src/pages/employees.tsx"), /vs the \{ATT_FENCE\.radiusM\}&nbsp;m factory fence/);
});
