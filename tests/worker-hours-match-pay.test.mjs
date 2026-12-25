// ---------------------------------------------------------------------------
// worker-hours-match-pay.test.mjs — BUG-2026-12-25-094125.
//
// The hours and the OT a worker sees on the phone are the ones payroll pays:
//   1. otHoursOfDay adds up to computeMonthlyLabor's OT for any month.
//   2. GET /api/worker/history answers full hours, the paid OT and the kind of
//      day; a holiday marked later changes the answer at once.
//   3. The screens read the full hours (and the History tab its production hours).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const engine = await load("src/lib/labor-engine.ts");
const model = await load("src/pages/worker/hours-model.ts");
const i18n = await load("src/lib/worker-i18n.ts");

const HOLIDAYS = new Set(["2026-12-25", "2026-12-13"]); // a Friday and a Sunday

test("one day: weekday above the standard, Sunday and holiday from the first hour", () => {
  const ot = (date, h, std = 9) => engine.otHoursOfDay(date, h, std, HOLIDAYS);
  assert.equal(ot("2026-12-24", 9), 0);
  assert.equal(ot("2026-12-24", 9.2), 0); // under a quarter of an hour
  assert.equal(ot("2026-12-24", 11.25), 2.25);
  assert.equal(ot("2026-12-24", 9, 7.5), 1.5);
  assert.equal(ot("2026-12-20", 4), 4);
  assert.equal(ot("2026-12-25", 9), 9);
  assert.equal(ot("2026-12-25", 0), 0);
  assert.deepEqual(["2026-12-24", "2026-12-20", "2026-12-25", "2026-12-13"].map((d) => engine.payDayType(d, HOLIDAYS)), ["WEEKDAY", "SUNDAY", "HOLIDAY", "SUNDAY"]);
});

test("the days add up to the OT payroll pays", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (const std of [9, 7.5]) {
    const days = [];
    for (let d = 1; d <= 31; d++) {
      const date = `2026-12-${String(d).padStart(2, "0")}`;
      const rows = Math.floor(rnd() * 4); // 0-3 department rows
      for (let i = 0; i < rows; i++) days.push({ date, hours: Math.round(rnd() * 24) / 4 });
    }
    const paid = engine.computeMonthlyLabor({
      worker: { basicSalarySen: 260000, workingHoursPerDay: std, workingDaysPerMonth: 26, otMultiplier: 1.5 },
      year: 2026,
      month: 12,
      days,
      publicHolidays: HOLIDAYS,
      absenceThroughDay: 31,
    });
    const perDay = new Map();
    for (const r of days) perDay.set(r.date, (perDay.get(r.date) ?? 0) + r.hours);
    const shown = [...perDay].reduce((s, [date, h]) => s + engine.otHoursOfDay(date, h, std, HOLIDAYS), 0);
    assert.ok(shown > 0);
    assert.ok(Math.abs(shown - paid.otHours) < 0.01, `${shown} shown, ${paid.otHours} paid`);
  }
});

// ---- the route, against a small fake database ------------------------------
function makeDb({ holidays = [], hours = [], punches = [] } = {}) {
  const st = { holidays: JSON.stringify(holidays), snapshots: new Map(), builds: 0 };
  const worker = { id: "w1", empNo: "E001", name: "Worker One", departmentCode: "UPH", status: "ACTIVE", resignedAt: null, workingHoursPerDay: 9 };
  function prepare(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    let bound = [];
    const rows = () => {
      if (/FROM attendance_records WHERE employeeId = \?/.test(s)) {
        st.builds++;
        return punches.filter((p) => p.date >= bound[1] && p.date <= bound[2]).sort((a, b) => b.date.localeCompare(a.date));
      }
      if (/SELECT date, hours, departmentCode, category FROM working_hour_entries/.test(s)) {
        return hours.filter((h) => h.date >= bound[1] && h.date <= bound[2]).map((h) => ({ category: null, ...h }));
      }
      if (/SELECT code, isProduction FROM departments/.test(s)) return [{ code: "UPH", isProduction: 1 }, { code: "WHS", isProduction: 0 }];
      return [];
    };
    const api = {
      bind(...args) {
        bound = args;
        return api;
      },
      async first() {
        if (/FROM worker_tokens t JOIN workers w/.test(s)) return bound[0] === "tok" ? { workerId: "w1", status: "ACTIVE", resignedAt: null } : null;
        if (/FROM workers WHERE id = \?/.test(s)) return { ...worker };
        if (/FROM kv_config WHERE key = \?/.test(s) && bound[0] === "public_holidays") return { value: st.holidays };
        if (/FROM worker_history_snapshot WHERE org_id = \? AND cache_key = \?/.test(s)) return st.snapshots.get(bound[1]) ?? null;
        return null;
      },
      all: async () => ({ results: rows() }),
      run: async () => ({ meta: { changes: 1 } }),
    };
    return api;
  }
  return { st, db: { prepare } };
}

async function history(db, from, to) {
  const mod = await load("src/api/routes/worker.ts");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/", mod.default);
  const res = await app.request(`/history?from=${from}&to=${to}`, { headers: { "x-worker-token": "tok" } });
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

const punch = (date, clockIn, clockOut, workingMinutes = 0) => ({ id: `a-${date}`, employeeId: "w1", date, clockIn, clockOut, status: "PRESENT", workingMinutes, overtimeMinutes: 60 });

test("the history answers the full hours, the paid OT and why a whole day is OT", async () => {
  const { db } = makeDb({
    holidays: ["2026-12-25"],
    punches: [punch("2026-12-20", "08:00", "18:00", 600), punch("2026-12-24", "07:55", "20:00", 725), punch("2026-12-25", "08:00", "13:00", 300)],
    hours: [
      { date: "2026-12-20", hours: 9, departmentCode: "UPH" },
      { date: "2026-12-24", hours: 8, departmentCode: "UPH" },
      { date: "2026-12-24", hours: 3, departmentCode: "WHS" },
      { date: "2026-12-25", hours: 4, departmentCode: "UPH" },
    ],
  });
  const body = await history(db, "2026-12-20", "2026-12-25");
  const pick = (d) => [d.date, d.dayType, d.totalMinutes, d.overtimeMinutes, d.prodDeptMinutes];
  assert.deepEqual(body.data.daily.map(pick), [
    ["2026-12-20", "SUNDAY", 540, 540, 540],
    ["2026-12-24", "WEEKDAY", 660, 120, 480],
    ["2026-12-25", "HOLIDAY", 240, 240, 240],
  ]);
  const { totalMinutes, overtimeMinutes, workedMinutes, days } = body.data.totals;
  assert.deepEqual({ totalMinutes, overtimeMinutes, workedMinutes, days }, { totalMinutes: 1440, overtimeMinutes: 900, workedMinutes: 1320, days: 3 });
  // What the History tab makes of it: production hours included.
  const shown = model.asMonthHistory(body);
  assert.deepEqual(shown.daily.map((d) => [d.totalMinutes, d.overtimeMinutes, d.prodDeptMinutes, d.dayType]), [
    [540, 540, 540, "SUNDAY"],
    [660, 120, 480, "WEEKDAY"],
    [240, 240, 240, "HOLIDAY"],
  ]);
});

test("a date marked as a holiday later is OT on the next look", async () => {
  const { st, db } = makeDb({ punches: [punch("2026-12-25", "08:00", "18:00", 600)], hours: [{ date: "2026-12-25", hours: 9, departmentCode: "UPH" }] });
  const before = await history(db, "2026-12-25", "2026-12-25");
  assert.equal(before.data.totals.overtimeMinutes, 0);
  st.holidays = JSON.stringify(["2026-12-25"]);
  const after = await history(db, "2026-12-25", "2026-12-25");
  assert.equal(after.data.totals.overtimeMinutes, 540);
  assert.equal(after.data.daily[0].dayType, "HOLIDAY");
});

test("a punch without logged hours counts what the punch-out would write: lunch off", async () => {
  const { db } = makeDb({ punches: [punch("2026-12-23", "07:53", "18:01", 608), punch("2026-12-24", "08:00", null)] });
  const body = await history(db, "2026-12-23", "2026-12-24");
  assert.deepEqual(body.data.daily.map((d) => [d.totalMinutes, d.overtimeMinutes]), [
    [540, 0],
    [0, 0],
  ]);
});

test("the key of the stored copy carries the holidays of the range", () => {
  const route = readFileSync("src/api/routes/worker.ts", "utf8");
  assert.match(route, /cacheKey: `v5:\$\{workerId\}:\$\{fromStr\}:\$\{toStr\}:\$\{holidaysInRange\.join\(","\)\}`/);
});

test("hours are written exactly, and an older answer without the new fields still shows", () => {
  assert.deepEqual([540, 645, 135, 0, 547].map(model.fmtHours), ["9", "10.75", "2.25", "0", "9.12"]);
  const old = model.asMonthHistory({ data: { daily: [{ date: "2026-12-01", workingMinutes: 480, productionMinutes: 300 }], attendance: [], totals: {} } });
  assert.deepEqual(old.daily[0], { date: "2026-12-01", totalMinutes: 480, overtimeMinutes: 0, dayType: "WEEKDAY", productionMinutes: 300, prodDeptMinutes: 0, deptHours: [] });
  assert.equal(model.asMonthHistory({ data: null }), null);
});

test("Home, History and Scan print the full hours with the OT in them, in four languages", () => {
  const home = readFileSync("src/pages/worker/index.tsx", "utf8");
  const scan = readFileSync("src/pages/worker/scan.tsx", "utf8");
  const tab = readFileSync("src/pages/worker/history.tsx", "utf8");
  assert.match(home, /value=\{fmtHours\(hist\.totals\.totalMinutes \?\? hist\.totals\.workedMinutes\)\}\s+sub=\{hist\.totals\.overtimeMinutes > 0 \? t\("home\.inclOt"\)/);
  assert.match(scan, /value=\{fmtHours\(today\.totals\.totalMinutes \?\? today\.totals\.workedMinutes\)\}/);
  assert.match(tab, /fmtHours\(r\.totalMinutes\)/);
  for (const key of ["home.inclOt", "history.sunday", "history.publicHoliday"]) {
    const texts = ["en", "ms", "zh", "my"].map((l) => i18n.translateFor(l, key));
    assert.equal(new Set(texts).size, 4, `${key} is missing in a language`);
    if (key === "home.inclOt") for (const x of texts) assert.match(x, /\{h\}/);
  }
});
