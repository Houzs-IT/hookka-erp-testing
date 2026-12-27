// The worker's own pages (Home, History, My Pay, payslip, penalties) from their stored copies: how many
// questions a page asks one after another, which copy may be shown, and the job that makes the copies before
// the shift. Real routes, real SQL; the day is set by hand, so nothing here depends on when it runs.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, ARM, arms, order } from "./_work-order-db.mjs";
import { openPackDb, packApp } from "./_worker-pack-db.mjs";
import { warmWorkerPages } from "../src/api/routes/worker.ts";

const my = (text) => Date.parse(`${text}+08:00`); // a Malaysia time
const DAY = "2027-03-10"; // a Wednesday
const HOME = `/api/worker/history?from=2027-03-01&to=${DAY}`;
const PAY = "/api/worker/payslips";
const OWN = [HOME, PAY];

const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  mock.timers.enable({ apis: ["Date"], now: my(`${DAY}T10:00:00`) });
  try {
    const db = openPackDb();
    db.raw.prepare("UPDATE worker_tokens SET issued_at = ?").run(Date.now());
    const card = arms(db, (await order(db, "a", "2027-04-01", [ARM]))[0], "WEBBING").id;
    db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ?, pic1_id = 'w1', pic2_id = 'w2' WHERE id = ?").run("2027-03-05", card);
    for (const w of ["w1", "w2", "w3"]) for (const d of ["01", "02", "03", "05"]) hours(db, w, `2027-03-${d}`, 9 + Number(w[1]));
    const call = packApp(db);
    const quick = packApp(db, { wait: false });
    const ask = async (path, w = "w1", by = call) => {
      const r = await by("GET", path, undefined, { "x-worker-token": `t${w[1]}` });
      assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
      return r.body;
    };
    for (const p of [...OWN, "/api/worker/today", "/api/worker/penalties"]) await ask(p); // what a new server looks up once
    forget(db);
    await fn(db, ask, call, (path) => ask(path, "w1", quick));
  } finally {
    mock.timers.reset();
  }
});
const TABLES = ["worker_history_snapshot", "worker_payslips_snapshot"];
const forget = (db) => TABLES.forEach((x) => db.raw.exec(`DELETE FROM ${x}`));
const hours = (db, w, date, n) =>
  db.raw.prepare("INSERT INTO working_hour_entries (id, worker_id, date, department_code, category, hours) VALUES (?, ?, ?, 'WEBBING', 'SOFA', ?)").run(`h-${w}-${date}`, w, date, n);
const times = (db) => TABLES.flatMap((x) => all(db, `SELECT cache_key, refresh_count AS n FROM ${x}`)).reduce((n, r) => n + Number(r.n), 0);
const pass = (minutes) => mock.timers.setTime(Date.now() + minutes * 60_000);
/** What a page says when nothing is stored; the copies are put away and come back. */
async function live(db, ask, path, w) {
  const kept = TABLES.map((x) => all(db, `SELECT cache_key, made_for FROM ${x}`));
  TABLES.forEach((x) => db.raw.exec(`UPDATE ${x} SET made_for = 'away', cache_key = 'away' || cache_key`));
  const { data } = await ask(path, w);
  TABLES.forEach((x, i) => {
    db.raw.exec(`DELETE FROM ${x} WHERE cache_key NOT LIKE 'away%'`);
    for (const r of kept[i]) db.raw.prepare(`UPDATE ${x} SET cache_key = ?, made_for = ? WHERE cache_key = ?`).run(r.cache_key ?? r.cacheKey, r.made_for ?? r.madeFor, `away${r.cache_key ?? r.cacheKey}`);
  });
  return data;
}
/** Runs `work` and tells how many times the database was asked and waited for before the answer. */
async function rounds(db, work) {
  let n = 0;
  const { prepare, batch } = db;
  const counted = (st) => new Proxy(st, { get: (s, k) => {
    const v = Reflect.get(s, k, s);
    if (typeof v !== "function") return v;
    if (k === "bind") return (...a) => counted(v.apply(s, a));
    if (k === "all" || k === "first" || k === "run") return (...a) => { n++; return v.apply(s, a); };
    return v.bind(s);
  } });
  const plain = new WeakMap();
  db.prepare = (sql) => { const st = prepare.call(db, sql), c = counted(st); plain.set(c, st); return c; };
  db.batch = (list) => { n++; return batch.call(db, list.map((x) => plain.get(x) ?? x)); };
  try {
    await work();
    return n;
  } finally {
    Object.assign(db, { prepare, batch });
  }
}

t("a page asks a handful of questions one after another, and two when its copy is good", async (db, ask, _call, quick) => {
  const settled = () => new Promise((r) => setTimeout(r, 300)); // the work behind a reply
  // Sign-in, then everything that says whether the copy holds; without one: the figures, the pieces and orders, the names.
  for (const [path, none] of [[HOME, 6], [PAY, 4]]) {
    const cold = await rounds(db, () => quick(path));
    assert.ok(cold <= none, `${path}: ${cold} without a copy`);
    await settled();
    assert.equal(await rounds(db, () => quick(path)), 2, `${path} from its copy`);
    pass(11);
    let old;
    // The renewal starts before the reply has left; its first questions may be counted.
    assert.ok((await rounds(db, async () => { old = await quick(path); })) <= 3, `${path} from an old copy`);
    assert.equal(old.renewing, true);
    await settled();
  }
  assert.ok((await rounds(db, () => quick("/api/worker/today"))) <= 4);
  assert.equal(await rounds(db, () => quick("/api/worker/penalties")), 2);
});

t("an old copy is shown at once and made again behind it, once for everybody who asks", async (db, ask) => {
  for (const p of OWN) await ask(p);
  assert.equal(times(db), 2);
  // A change nobody told the copies about, so an old copy can be told from a new one.
  hours(db, "w1", "2027-03-08", 4);
  pass(9);
  for (const p of OWN) assert.equal((await ask(p)).renewing, undefined, "ten minutes are fine");
  assert.equal(times(db), 2);
  pass(2);
  const [a, b] = await Promise.all([ask(HOME), ask(HOME)]);
  assert.deepEqual([a.renewing, b.renewing], [true, true]);
  assert.equal(a.data.daily.some((d) => d.date === "2027-03-08"), false, "nobody waited");
  assert.equal(times(db), 3);
  const next = await ask(HOME);
  assert.equal(next.renewing, undefined);
  assert.equal(next.data.daily.some((d) => d.date === "2027-03-08"), true);
  assert.deepEqual(next.data, await live(db, ask, HOME));
});

t("after his own punch or a change in the office an old copy is not shown", async (db, ask, call) => {
  const ok = (r) => assert.ok(r.status < 300, JSON.stringify(r.body).slice(0, 600));
  const advance = (id) => db.raw.prepare("INSERT INTO employee_advances (id, worker_id, advance_date, amount_sen, created_at, updated_at) VALUES (?, 'w1', '2027-03-02', 5000, '2020-01-01 00:00:00', '2020-01-01 00:00:00')").run(id);
  advance("a1");
  const changes = [
    () => call("PUT", "/api/employee-advances/a1", { amountSen: 7000 }),
    // One goes and another comes: as many rows as before, none of them newer.
    () => { advance("a2"); return call("DELETE", "/api/employee-advances/a1"); },
    () => call("POST", "/api/worker/clock", { action: "CLOCK_IN", lat: 3.1, lng: 101.6, photo: "data:image/jpeg;base64,QQ==" }, { "x-worker-token": "t1" }),
    () => call("PUT", "/api/working-hour-entries/h-w1-2027-03-02", { hours: 6 }),
    () => call("POST", "/api/payroll-hour-deductions", { workerId: "w1", date: "2027-03-02", hours: 1 }),
    () => call("PUT", "/api/workers/w1", { basicSalarySen: 210000, workingHoursPerDay: 8 }),
    () => call("POST", "/api/pay-rules", { effectiveFrom: "2027-03-01", rules: { sundayOtMultiplier: 2, holidayOtMultiplier: 3, hourRateDivisorMode: "hoursOnly", otBlockMin: 30, lunchMin: 0 } }),
  ];
  for (const [i, change] of changes.entries()) {
    for (const p of OWN) await ask(p);
    ok(await change());
    pass(15);
    for (const p of OWN) {
      const got = await ask(p);
      assert.equal(got.renewing, undefined, `change ${i}`);
      assert.deepEqual(got.data, await live(db, ask, p), `change ${i} ${p}`);
    }
  }
});

t("a copy is only for that worker, that day and that release", async (db, ask) => {
  const one = {}, two = {};
  for (const p of OWN) { one[p] = (await ask(p)).data; two[p] = (await ask(p, "w2")).data; }
  assert.equal(times(db), 4);
  for (const p of OWN) {
    assert.notDeepEqual(one[p], two[p]);
    assert.deepEqual((await ask(p)).data, one[p]);
    assert.deepEqual((await ask(p, "w2")).data, two[p]);
  }
  assert.equal(times(db), 4);
  // No salary, name or token in what a copy is stored under.
  for (const x of TABLES) for (const r of all(db, `SELECT cache_key, made_for FROM ${x}`)) assert.ok(!/205000|Siti|t1/.test(JSON.stringify(r)));
  // Another release may calculate differently.
  TABLES.forEach((x) => db.raw.exec(`UPDATE ${x} SET made_for = 'another'`));
  for (const p of OWN) assert.equal((await ask(p)).renewing, undefined);
  assert.equal(times(db), 6);
  // The next day, and the next month.
  for (const to of ["2027-03-11T00:05:00", "2027-04-01T00:05:00"]) {
    mock.timers.setTime(my(to));
    for (const p of OWN) assert.equal((await ask(p)).renewing, undefined, to);
    assert.equal((await ask(PAY)).data.current.period, to.slice(0, 7));
  }
});

t("a copy made before 08:00 is right after 08:00 too, when the day of the server turns", async (db, ask) => {
  const read = async () => (await ask(PAY)).data;
  mock.timers.setTime(my(`${DAY}T07:55:00`));
  const early = await read();
  assert.equal(times(db), 1);
  assert.deepEqual(early, await live(db, ask, PAY));
  mock.timers.setTime(my(`${DAY}T08:01:00`));
  const after = await read();
  assert.equal(times(db), 1, "the same copy");
  assert.deepEqual(after, await live(db, ask, PAY));
  // Two working days back from the 9th and from the 10th: one more day is charged.
  assert.equal(after.current.absentDays, early.current.absentDays + 1);
});

t("the five-minute job makes everybody's copies before the shift, and only those that are missing", async (db, ask, call) => {
  const said = [];
  const { log, warn, error } = console;
  for (const k of ["log", "warn", "error"]) console[k] = (...a) => said.push(a.map(String).join(" "));
  try {
    const time = () => true;
    mock.timers.setTime(my(`${DAY}T06:25:00`));
    assert.equal(await warmWorkerPages(db, time), null, "before 06:30");
    mock.timers.setTime(my(`${DAY}T06:30:00`));
    assert.deepEqual(await warmWorkerPages(db, () => false), { due: 9, made: 0, failed: 0 }, "no time left on this round");
    assert.deepEqual(await warmWorkerPages(db, time), { due: 9, made: 9, failed: 0 });
    assert.deepEqual(await warmWorkerPages(db, time), { due: 0, made: 0, failed: 0 });
    // The first opening of each worker is from that copy, and it is the live answer.
    for (const w of ["w1", "w2", "w3"]) for (const p of [...OWN, "/api/worker/history?from=2027-03-01&to=2027-03-31"]) {
      const got = await ask(p, w);
      assert.equal(times(db), 9, `${w} ${p}`);
      assert.deepEqual(got.data, await live(db, ask, p, w));
    }
    assert.ok((await call("PUT", "/api/working-hour-entries/h-w2-2027-03-02", { hours: 6 })).status < 300);
    pass(5);
    assert.deepEqual(await warmWorkerPages(db, time), { due: 3, made: 3, failed: 0 }, "only the worker whose hours changed");
    db.raw.exec("UPDATE workers SET status = 'RESIGNED', resigned_at = '2027-01-31' WHERE id = 'w3'");
    db.raw.exec("DELETE FROM worker_payslips_snapshot");
    assert.equal((await warmWorkerPages(db, time)).made, 2, "not for somebody who left");
    mock.timers.setTime(my(`${DAY}T09:00:00`));
    assert.equal(await warmWorkerPages(db, time), null, "after the peak");
  } finally {
    Object.assign(console, { log, warn, error });
  }
  assert.doesNotMatch(said.join("\n"), /Sen|205000|Siti|"net/);
});
