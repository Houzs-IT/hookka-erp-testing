// The punch writes one row and answers; hours, dock and forgotten days are worked
// out behind the reply (src/api/lib/after-punch.ts). This is pay: whatever is cut
// off or fails is still marked on the row and is done later, once.
// Real routes, real SQL; on Postgres with `npm run test:pg`.
import assert from "node:assert/strict";
import test from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { one } from "./_work-order-db.mjs";
import { openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import { Hono } from "hono";
import worker from "../src/api/routes/worker.ts";
import { finishPunch, finishPunchesLeft } from "../src/api/lib/after-punch.ts";

const AT = { lat: 1.5, lng: 103.5, photo: "data:image/jpeg;base64,QQ==" };
const T1 = { "x-worker-token": "t1" };
const daysAgo = (n) => new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/** Punches as a phone does. `fail`: statements the database refuses. `waitFrom`: from this
 *  question on there is no answer until the reply is here. */
function phone(db) {
  const st = { asked: [], later: [], waitFrom: Infinity };
  const prepare = db.prepare;
  db.prepare = (sql) => {
    st.asked.push(sql);
    if (st.fail?.test(sql)) throw new Error("the database is away");
    return st.asked.length < st.waitFrom ? prepare(sql) : slow(prepare(sql));
  };
  const slow = (stmt) => ({
    bind: (...a) => slow(stmt.bind(...a)),
    ...Object.fromEntries(["all", "first", "run"].map((how) => [how, async () => { await st.replied; return stmt[how](); }])),
  });
  const app = new Hono();
  app.onError((e, c) => c.json({ success: false, error: String(e) }, 500));
  app.use("*", async (c, next) => { c.set("DB", db); await next(); });
  app.route("/", worker);
  st.punch = async (action, more = {}) => {
    st.asked.length = 0;
    let here;
    st.replied = new Promise((ok) => { here = ok; });
    const res = await app.request("/clock", { method: "POST", headers: T1, body: JSON.stringify({ action, ...AT, ...more }) }, {}, {
      waitUntil(p) { st.later.push(p); },
      passThroughOnException() {},
    });
    const body = await res.json();
    here();
    await Promise.all(st.later.splice(0));
    return { status: res.status, body };
  };
  st.open = async (path) => (await app.request(path, { headers: T1 }, {}, { waitUntil() {}, passThroughOnException() {} })).json();
  return st;
}

const day = (db, date = today()) => one(db, "SELECT * FROM attendance_records WHERE employee_id = 'w1' AND date = ?", date);
const hoursOf = (db, date = today()) => db.raw.prepare("SELECT hours FROM working_hour_entries WHERE worker_id = 'w1' AND date = ? ORDER BY id").all(date).map((r) => Number(r.hours));
const docksOf = (db, date = today()) => db.raw.prepare("SELECT hours, source FROM payroll_hour_deductions WHERE worker_id = 'w1' AND date = ? ORDER BY id").all(date).map((r) => [Number(r.hours), r.source]);
const markIs = (db, words, minutesAgo = 5, id = null) => db.raw.prepare(`UPDATE attendance_records SET after_punch_open = ? WHERE ${id ? "id = ?" : "employee_id = 'w1' AND date = ?"}`).run(`${new Date(Date.now() - minutesAgo * 60_000).toISOString()} ${words}`, id ?? today());
/** A finished day of an ordinary weekday in an open month, punched out short. */
const WEEKDAY = [1, 2, 3].map(daysAgo).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 0);
function shortDay(db, id = "att-short", words = "HOURS DOCK", minutesAgo = 5, clockOut = "15:00") {
  db.raw.prepare("INSERT INTO attendance_records (id, employee_id, department_code, date, clock_in, clock_out, status, working_minutes) VALUES (?, 'w1', 'WEBBING', ?, '08:00', ?, 'PRESENT', 420)").run(id, WEEKDAY, clockOut);
  markIs(db, words, minutesAgo, id);
}
const yes = () => true;

const t = (name, fn, skip = !hasSqlite && "needs node:sqlite") => test(name, { skip }, async () => {
  const db = openPackDb();
  await fn(db, phone(db));
});
/** `st.fail` does not reach into a real transaction: Postgres has its own in tests/pg/punch-answers-first.test.mjs. */
const failing = (name, fn) => t(name, fn, process.env.PG_TEST_URL ? "in tests/pg" : undefined);

t("three questions before the reply, in and out", async (db, st) => {
  await st.punch("CLOCK_IN"); // the tables and columns are looked at once per server instance
  await st.punch("CLOCK_OUT");
  db.raw.exec("DELETE FROM working_hour_entries; DELETE FROM attendance_records");
  st.waitFrom = 4;
  for (const action of ["CLOCK_IN", "CLOCK_OUT"]) {
    const res = await Promise.race([st.punch(action), new Promise((_, no) => setTimeout(no, 20_000, new Error("the reply waits for a fourth question")).unref())]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(st.asked.length > 3, "the journal comes after it");
  }
});

t("an ordinary clock-in leaves nothing to do; a clock-out does it and clears the mark", async (db, st) => {
  const inn = await st.punch("CLOCK_IN");
  assert.equal(day(db).after_punch_open, null);
  assert.equal(inn.body.data.clockIn, day(db).clock_in);
  assert.ok(!("afterPunch" in inn.body.data) && !JSON.stringify(inn.body).includes("data:image"));
  assert.equal(day(db).clockinphoto, AT.photo);
  db.raw.exec("UPDATE attendance_records SET clock_in = '00:00'");
  assert.equal((await st.punch("CLOCK_OUT")).status, 200);
  assert.equal(day(db).after_punch_open, null);
  assert.equal(hoursOf(db).length, 1);
});

t("the same punch sent again: one row, the same row, the first clock-in stays", async (db, st) => {
  const first = await st.punch("CLOCK_IN");
  db.raw.exec("UPDATE attendance_records SET clock_in = '00:01'");
  const again = await st.punch("CLOCK_IN");
  assert.equal(again.body.data.id, first.body.data.id);
  assert.equal(again.body.data.clockIn, "00:01");
  const out = [await st.punch("CLOCK_OUT"), await st.punch("CLOCK_OUT")];
  assert.deepEqual(out.map((r) => r.body.data.id), [first.body.data.id, first.body.data.id]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM attendance_records").n, 1);
  assert.equal(hoursOf(db).length, 1);
});

t("a copy kept by the connection proxy decides nothing", async (db, st) => {
  if (process.env.PG_TEST_URL) return; // only the in-memory database can play the proxy
  db.readCache = new Map();
  assert.equal((await st.open("/today")).data.attendance, null);
  assert.equal((await st.punch("CLOCK_IN")).status, 200);
  assert.ok((await st.open("/today")).data.attendance.clockIn, "Home shows the punch at once");
  assert.equal((await st.punch("CLOCK_OUT")).status, 200);
  assert.ok((await st.open("/today")).data.attendance.clockOut);
});

t("a punch that cannot be written is an error, never a success", async (db, st) => {
  st.fail = /INSERT INTO attendance_records|UPDATE attendance_records/;
  const res = await st.punch("CLOCK_IN");
  assert.equal(res.status, 500);
  assert.equal(res.body.success, false);
  st.fail = null;
  assert.equal(day(db), undefined);
  assert.equal((await st.punch("CLOCK_OUT")).status, 400);
  assert.equal((await st.punch("CLOCK_IN", { lat: null })).body.code, "LOCATION_REQUIRED");
});

failing("cut off behind the reply: the mark stays, the five-minute job does it, once", async (db, st) => {
  await st.punch("CLOCK_IN");
  db.raw.exec("UPDATE attendance_records SET clock_in = '00:00'");
  st.fail = /working_hour_entries/;
  assert.equal((await st.punch("CLOCK_OUT")).status, 200, "the punch itself is not touched by it");
  st.fail = null;
  assert.match(day(db).after_punch_open, /^\S{24} HOURS DOCK$/);
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 0, failed: 0 }, "a young mark belongs to its punch");
  markIs(db, "HOURS DOCK");
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 1, failed: 0 });
  assert.equal(hoursOf(db).length, 1);
  assert.equal(day(db).after_punch_open, null);
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 0, failed: 0 });
  assert.equal(hoursOf(db).length, 1);
});

t("hours first, then the dock; asked twice it stays the same", async (db) => {
  shortDay(db);
  assert.equal(await finishPunch(db, "att-short"), true);
  const want = [[6], [[3, "AUTO"]]];
  assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], want);
  for (const words of ["HOURS DOCK", "DOCK", "HOURS"]) {
    markIs(db, words, 5, "att-short");
    assert.equal(await finishPunch(db, "att-short"), true);
    assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], want, words);
  }
});

failing("a dock that fails keeps the hours, waits at the end of the queue and holds nobody up", async (db, st) => {
  shortDay(db, "att-short", "HOURS DOCK", 50);
  db.raw.prepare("INSERT INTO attendance_records (id, employee_id, department_code, date, clock_in, clock_out, status, working_minutes) VALUES ('att-two', 'w2', 'WEBBING', ?, '08:00', '18:00', 'PRESENT', 600)").run(WEEKDAY);
  markIs(db, "HOURS", 40, "att-two");
  st.fail = /payroll_hour_deductions/;
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 1, failed: 1 });
  st.fail = null;
  assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], [[6], []]);
  assert.match(day(db, WEEKDAY).after_punch_open, /^\S{24} DOCK RETRY$/);
  assert.ok(Date.now() - Date.parse(day(db, WEEKDAY).after_punch_open.slice(0, 24)) < 60_000);
  markIs(db, "DOCK RETRY", 5, "att-short");
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 1, failed: 0 });
  assert.deepEqual(docksOf(db, WEEKDAY), [[3, "AUTO"]]);
  assert.equal(day(db, WEEKDAY).after_punch_open, null);
});

t("no time left: the job begins nothing", async (db) => {
  shortDay(db);
  assert.deepEqual(await finishPunchesLeft(db, () => false), { done: 0, failed: 0 });
  assert.match(day(db, WEEKDAY).after_punch_open, /HOURS DOCK/);
});

failing("a forgotten day is closed behind the next clock-in, also when that is cut off twice", async (db, st) => {
  shortDay(db, "att-old", "", 5, null);
  db.raw.exec("UPDATE attendance_records SET after_punch_open = NULL");
  st.fail = /SELECT id, date, clockIn FROM attendance_records/;
  assert.equal((await st.punch("CLOCK_IN")).status, 200);
  assert.match(day(db).after_punch_open, / OLDER$/);
  assert.equal(day(db, WEEKDAY).clock_out, null);
  markIs(db, "OLDER");
  st.fail = /working_hour_entries/; // closed, and then cut off before its hours
  await finishPunchesLeft(db, yes);
  assert.equal(day(db, WEEKDAY).clock_out, "18:00");
  assert.match(day(db, WEEKDAY).after_punch_open, / SHIFT$/);
  assert.equal(day(db).after_punch_open, null);
  st.fail = null;
  markIs(db, "SHIFT", 5, "att-old");
  assert.deepEqual(await finishPunchesLeft(db, yes), { done: 1, failed: 0 });
  assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], [[9], []], "a standard shift, no dock");
});

failing("a clock-out before the forgotten day is closed keeps that work", async (db, st) => {
  await st.punch("CLOCK_IN");
  markIs(db, "OLDER", 0);
  st.fail = /working_hour_entries|SELECT id, date, clockIn FROM/;
  await st.punch("CLOCK_OUT");
  assert.match(day(db).after_punch_open, / HOURS DOCK OLDER$/);
});

t("his Home, History and My Pay finish the work before they answer", async (db, st) => {
  for (const [path, seen] of [
    ["/today", (b) => b.data.deptDay.hoursSoFar],
    [`/history?from=${daysAgo(7)}&to=${today()}`, (b) => b.data.totals.totalMinutes / 60],
    ["/payslips", () => hoursOf(db)[0]],
  ]) {
    db.raw.exec("DELETE FROM working_hour_entries; DELETE FROM attendance_records");
    db.raw.prepare("INSERT INTO attendance_records (id, employee_id, department_code, date, clock_in, clock_out, status, working_minutes) VALUES ('att-now', 'w1', 'WEBBING', ?, '08:00', '12:00', 'PRESENT', 240)").run(today());
    markIs(db, "HOURS DOCK", 0);
    assert.ok(seen(await st.open(path)) > 0, path);
    assert.equal(day(db).after_punch_open, null, path);
  }
});

t("the office corrects the times first: its result stands, nothing is worked out beside it", async (db) => {
  shortDay(db);
  const call = packApp(db);
  const res = await call("PUT", "/api/attendance/att-short/times", { clockIn: "08:00", clockOut: "18:00" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(day(db, WEEKDAY).after_punch_open, null);
  assert.equal(await finishPunch(db, "att-short"), true);
  assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], [[9], []]);
});

t("a day the office opened again, or removed, before the work: nothing is written", async (db) => {
  shortDay(db);
  db.raw.exec("UPDATE attendance_records SET clock_out = NULL");
  assert.equal(await finishPunch(db, "att-short"), true);
  assert.equal(await finishPunch(db, "att-gone"), true);
  assert.deepEqual([hoursOf(db, WEEKDAY), docksOf(db, WEEKDAY)], [[], []]);
});
