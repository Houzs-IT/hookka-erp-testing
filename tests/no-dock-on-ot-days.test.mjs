// ---------------------------------------------------------------------------
// no-dock-on-ot-days.test.mjs — BUG-2026-12-25-093447.
//
// Every hour of a Sunday or a marked public holiday is paid as OT, so there is
// no standard day to fall short of. The punch-out still wrote a short-hour dock
// on such a day and took part of the OT back; and a date marked as a holiday
// after people had punched kept the docks written before.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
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
const dock = await load("src/api/lib/attendance-deduct.ts");

const SUNDAY = "2026-12-20";
const FRIDAY = "2026-12-25"; // the public holiday
const THURSDAY = "2026-12-24";

// Docks and the holiday list are kept like the real tables; `lockedMonths` have an approved payslip.
function makeDb({ docks = [], holidays = [], lockedMonths = [], logged = 5 } = {}) {
  const st = { docks: docks.map((d) => ({ ...d })), holidays: JSON.stringify(holidays), holidayReads: 0 };
  function prepare(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    let bound = [];
    const api = {
      bind(...args) {
        bound = args;
        return api;
      },
      async first() {
        if (/^SELECT id, source FROM payroll_hour_deductions WHERE workerId/.test(s)) {
          return st.docks.find((d) => d.workerId === bound[0] && d.date === bound[1]) ?? null;
        }
        if (/FROM working_hour_entries/.test(s)) return { h: logged };
        if (/FROM payslips WHERE period/.test(s)) return { c: lockedMonths.includes(bound[0]) ? 1 : 0 };
        if (/SELECT workingHoursPerDay FROM workers/.test(s)) return { workingHoursPerDay: 9 };
        if (/FROM kv_config WHERE key/.test(s) && bound[0] === "public_holidays") {
          st.holidayReads++;
          return { value: st.holidays };
        }
        return null;
      },
      async all() {
        if (/^SELECT id, date, workerId FROM payroll_hour_deductions WHERE source = \?/.test(s)) {
          const [source, ...dates] = bound;
          return { results: st.docks.filter((d) => d.source === source && dates.includes(d.date)) };
        }
        return { results: [] };
      },
      async run() {
        if (/^DELETE FROM payroll_hour_deductions WHERE id/.test(s)) st.docks = st.docks.filter((d) => d.id !== bound[0]);
        else if (/^DELETE FROM payroll_hour_deductions WHERE workerId/.test(s)) {
          st.docks = st.docks.filter((d) => !(d.workerId === bound[0] && d.date === bound[1]));
        } else if (/^INSERT INTO payroll_hour_deductions/.test(s)) {
          const [id, workerId, date, hours, note, source] = bound;
          st.docks.push({ id, workerId, date, hours, note, source });
        } else if (/^INSERT INTO kv_config/.test(s) && bound[0] === "public_holidays") st.holidays = bound[1];
        return { meta: { changes: 1 } };
      },
    };
    return api;
  }
  return { st, db: { prepare, batch: async (l) => Promise.all(l.map((x) => x.run())) } };
}

const auto = (id, workerId, date, hours = 4) => ({ id, workerId, date, hours, source: "AUTO" });
const manual = (id, workerId, date, hours = 4) => ({ id, workerId, date, hours, source: "MANUAL" });
const punch = (db, date) => dock.maybeApplyAutoPunchDock(db, { workerId: "w1", date, clockIn: "08:00", clockOut: "13:00" });

test.beforeEach(() => dock._resetDeductionSourceMigForTests());

test("the dates of this file are what they say", () => {
  assert.equal(new Date(`${SUNDAY}T00:00:00Z`).getUTCDay(), 0);
  assert.equal(new Date(`${FRIDAY}T00:00:00Z`).getUTCDay(), 5);
});

test("08:00-13:00 on an ordinary day (four hours, lunch off) is still docked five", async () => {
  const { st, db } = makeDb({ holidays: [FRIDAY] });
  const r = await punch(db, THURSDAY);
  assert.deepEqual(r, { applied: true, reason: "applied", hours: 5 });
  assert.equal(st.docks.length, 1);
});

test("the same punch on a Sunday or a public holiday is not docked", async () => {
  for (const date of [SUNDAY, FRIDAY]) {
    const { st, db } = makeDb({ holidays: [FRIDAY] });
    assert.deepEqual(await punch(db, date), { applied: false, reason: "ot-day" });
    assert.deepEqual(st.docks, []);
  }
});

test("a dock already there is taken back when the day is punched again; a hand-entered one stays", async () => {
  const a = makeDb({ holidays: [FRIDAY], docks: [auto("d1", "w1", FRIDAY)] });
  assert.equal((await punch(a.db, FRIDAY)).reason, "ot-day");
  assert.deepEqual(a.st.docks, []);
  const b = makeDb({ holidays: [FRIDAY], docks: [manual("d2", "w1", FRIDAY)] });
  assert.equal((await punch(b.db, FRIDAY)).reason, "manual-exists");
  assert.equal(b.st.docks.length, 1);
});

test("an approved month stays as it was paid", async () => {
  const { st, db } = makeDb({ holidays: [FRIDAY], docks: [auto("d1", "w1", FRIDAY)], lockedMonths: ["2026-12"] });
  assert.equal((await punch(db, FRIDAY)).reason, "period-locked");
  assert.equal(await dock.clearAutoDocksOnOtDays(db, [FRIDAY]), 0);
  assert.equal(st.docks.length, 1);
});

test("the month settle hands its holiday list over: no read per worker and day", async () => {
  const { st, db } = makeDb({ holidays: [FRIDAY] });
  for (const date of [THURSDAY, FRIDAY]) {
    await dock.maybeApplyAutoDayDock(db, { workerId: "w1", date, shortfallHours: 4, note: "n", publicHolidays: new Set([FRIDAY]) });
  }
  assert.equal(st.holidayReads, 0);
  assert.deepEqual(st.docks.map((d) => d.date), [THURSDAY]);
});

async function appFor(path, db) {
  const mod = await load(path);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "user-1");
    c.set("orgId", "org-1");
    await next();
  });
  app.route("/", mod.default);
  return app;
}
const send = (app, method, path, body) => app.request(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("marking the date after people punched out takes the automatic docks of that date back", async () => {
  const { st, db } = makeDb({ docks: [auto("d1", "w1", FRIDAY), auto("d2", "w2", FRIDAY), manual("d3", "w3", FRIDAY), auto("d4", "w1", THURSDAY)] });
  const app = await appFor("src/api/routes/kv-config.ts", db);
  const res = await send(app, "PUT", "/public_holidays", ["2026-08-31", FRIDAY]);
  assert.equal(res.status, 200);
  assert.deepEqual(st.docks.map((d) => d.id), ["d3", "d4"]);
  // Another setting leaves the docks alone.
  st.docks.push(auto("d5", "w1", FRIDAY));
  assert.equal((await send(app, "PUT", "/some-setting", { a: 1 })).status, 200);
  assert.ok(st.docks.some((d) => d.id === "d5"));
});

test("the month settle takes back what an earlier version docked on its Sundays and holidays", async () => {
  const { st, db } = makeDb({ holidays: [FRIDAY], docks: [auto("d1", "w1", SUNDAY), auto("d2", "w2", FRIDAY), auto("d3", "w1", THURSDAY), auto("d4", "w1", "2026-11-22")] });
  const app = await appFor("src/api/routes/payroll-hour-deductions.ts", db);
  const res = await send(app, "POST", "/settle-period", { period: "2026-12" });
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.equal(data.otDayCleared, 2);
  assert.equal(data.workingDays, 26); // 27 Mon-Sat days in December 2026, less the holiday
  assert.deepEqual(st.docks.map((d) => d.id), ["d3", "d4"]);
});
