// My Pay on the real route, with its stored copy: after each change in the
// office the next opening shows it, and the stored answer is the live answer.
// Real routes, real SQL, in memory. History and scans: worker-pack-office-writes
// and worker-pack-scan-routes.
import assert from "node:assert/strict";
import test from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, ARM, arms, order } from "./_work-order-db.mjs";
import { openPackDb, packApp, packVer, today } from "./_worker-pack-db.mjs";

const PEOPLE = ["w1", "w2", "w3"];
const token = (w) => ({ "x-worker-token": `t${w.slice(1)}` });
const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  const call = packApp(db);
  const pay = async (w = "w1") => {
    const r = await call("GET", "/api/worker/payslips", undefined, token(w));
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
    return r.body.data;
  };
  await fn(db, call, pay);
});
const done = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 1200)); return r.body; };
const built = (db) => all(db, "SELECT cache_key, refresh_count AS n FROM worker_payslips_snapshot").reduce((m, r) => {
  const w = r.cache_key.split(":")[0];
  return { ...m, [w]: (m[w] ?? 0) + r.n };
}, {});
/** The next opening, which must be what a live answer says. */
async function openAgain(db, pay) {
  const got = await pay();
  db.raw.exec("DELETE FROM worker_payslips_snapshot");
  assert.deepEqual(got, await pay(), "the stored answer is the live answer");
  return got.current;
}
/** The first day of the month My Pay is showing: never in the future. */
const firstDay = async (pay) => `${(await pay()).current.period}-01`;
const workedDay = (db, date, hours, w = "w1") =>
  db.raw.prepare("INSERT INTO working_hour_entries (id, worker_id, date, department_code, category, hours) VALUES (?, ?, ?, 'WEBBING', 'SOFA', ?)").run(`whe-${w}-${date}`, w, date, hours);

t("a dock, an hours edit and an approved payslip each show on the next opening, for that worker only", async (db, call, pay) => {
  const day = await firstDay(pay);
  for (const w of PEOPLE) await pay(w);
  assert.deepEqual(built(db), { w1: 1, w2: 1, w3: 1 }, "worked out once each");

  const made = done(await call("POST", "/api/working-hour-entries", { workerId: "w1", date: day, departmentCode: "WEBBING", category: "SOFA", hours: 11 }), 201);
  const long = await openAgain(db, pay);
  assert.ok(long.otMinutes > 0);
  done(await call("PUT", `/api/working-hour-entries/${made.data.id}`, { hours: 12 }));
  assert.equal((await openAgain(db, pay)).otMinutes, long.otMinutes + 60);

  done(await call("POST", "/api/payroll-hour-deductions", { workerId: "w1", date: day, hours: 2 }), 201);
  const docked = await openAgain(db, pay);
  assert.deepEqual(docked.lateDays.map((d) => d.hours), [2]);
  assert.ok(docked.shortHourDeductionSen > 0);


  for (const w of ["w2", "w3"]) await pay(w);
  assert.deepEqual([built(db).w2, built(db).w3], [1, 1], "only thrown away and worked out by openAgain");
  // Not one of w1's changes made the others' copy old: the same rows, untouched.
  done(await call("POST", "/api/payroll-hour-deductions", { workerId: "w1", date: day, hours: 1 }), 201);
  for (const w of PEOPLE) await pay(w);
  assert.deepEqual(built(db), { w1: 2, w2: 1, w3: 1 });

  const slip = db.raw.prepare("INSERT INTO payslips (id, employee_id, period, status, basic_salary_sen, gross_pay_sen, net_pay_sen, updated_at) VALUES (?, ?, ?, 'DRAFT', 205000, 205000, 205000, '2020-01-01 00:00:00')");
  for (const w of PEOPLE) slip.run(`p-${w}`, w, day.slice(0, 7));
  assert.equal((await pay()).current.payslipStatus, "DRAFT");
  done(await call("PUT", "/api/payslips", { period: day.slice(0, 7), status: "APPROVED" }));
  const approved = await openAgain(db, pay);
  assert.equal(approved.payslipStatus, "APPROVED");
});

t("a changed standard day is never paid by the old one, also while the proxy still answers with the old row", async (db, _call, pay) => {
  const day = await firstDay(pay);
  workedDay(db, day, 12);
  db.raw.exec("DELETE FROM worker_payslips_snapshot");
  // Sunday and holiday hours are OT from the first one, so the rate is what tells.
  db.readCache = new Map();
  const before = (await pay()).current;
  // No bump on purpose: the key and the figures alone must agree.
  db.raw.exec("UPDATE workers SET working_hours_per_day = 8, working_days_per_month = 22, ot_multiplier = 2 WHERE id = 'w1'");
  const inside = (await pay()).current;
  assert.notDeepEqual(inside, before);
  db.readCache = null;
  assert.deepEqual((await pay()).current, inside, "what was stored inside the minute");
  db.raw.exec("DELETE FROM worker_payslips_snapshot");
  assert.deepEqual((await pay()).current, inside, "is the live answer");
});

t("every saved worker edit moves that worker's number", async (db, call, pay) => {
  await pay();
  done(await call("PUT", "/api/workers/w1", { workingHoursPerDay: 8, efficiencyThresholdPct: 50 }));
  assert.deepEqual(PEOPLE.map((w) => packVer(db, w)), [1, 0, 0]);
  await openAgain(db, pay);
});

t("a public holiday marked later shows at once", async (db, _call, pay) => {
  const day = await firstDay(pay);
  workedDay(db, day, 3);
  const save = db.raw.prepare("INSERT INTO kv_config (key, value) VALUES ('public_holidays', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  save.run("[]");
  await pay();
  // A second day of the month as well, in case the first is a Sunday (OT anyway).
  const second = `${day.slice(0, 8)}02`;
  if (second <= today()) workedDay(db, second, 3);
  db.raw.exec("DELETE FROM worker_payslips_snapshot");
  const before = (await pay()).current;
  save.run(JSON.stringify([day, second]));
  const after = await openAgain(db, pay);
  assert.equal(after.otMinutes, second <= today() ? 360 : 180);
  assert.ok(after.otMinutes > before.otMinutes || second > today());
});

t("another setting saved in the same table leaves My Pay alone", async (db, _call, pay) => {
  await pay();
  db.raw.exec("INSERT INTO kv_config (key, value, updated_at) VALUES ('some_report_cache', '{}', '2099-01-01T00:00:00Z')");
  await pay();
  assert.equal(built(db).w1, 1);
});

t("the KPI payout is never part of the stored copy", async (db, _call, pay) => {
  const { period } = (await pay()).current;
  db.raw.exec("INSERT INTO kpi_assignments (id, user_id, kpi_key, target, weight) VALUES ('k1', 'worker:w1', 'worker_supervisor_rating', 100, 100)");
  db.raw.exec("INSERT INTO kpi_user_settings (user_id, payout_mode, payout_amount_sen) VALUES ('worker:w1', 'MONTHLY_CASH', 10000)");
  db.raw.prepare("INSERT INTO kpi_manual_ratings (id, user_id, period, kpi_key, score) VALUES ('r1', 'worker:w1', ?, 'worker_supervisor_rating', 95)").run(period);
  const top = (await pay()).current;
  assert.equal(top.kpiAllowanceSen, 10000);
  db.raw.exec("UPDATE kpi_manual_ratings SET score = 85");
  const lower = (await pay()).current;
  assert.equal(lower.kpiAllowanceSen, 8000);
  assert.equal(top.estimatedGrossSen - lower.estimatedGrossSen, 2000, "and the total goes with it");
  db.raw.exec("UPDATE kpi_user_settings SET payout_mode = 'SCORE_ONLY'");
  assert.equal((await pay()).current.kpiAllowanceSen, 0);
  assert.equal(built(db).w1, 1, "none of it made the page work the pay out again");
});

/** Runs `save` when the page has its figures and is about to store them. */
function whileStoring(db, table, save) {
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!sql.includes(`INSERT INTO ${table}`)) return st;
    db.prepare = prepare;
    return { bind: (...a) => ({ run: async () => { await save(); return st.bind(...a).run(); } }) };
  };
}

t("a pay rule saved while My Pay is being worked out is on the next opening", async (db, call, pay) => {
  const day = await firstDay(pay);
  workedDay(db, day, 12);
  db.raw.exec("DELETE FROM worker_payslips_snapshot");
  let saved = false;
  whileStoring(db, "worker_payslips_snapshot", async () => {
    done(await call("POST", "/api/pay-rules", { effectiveFrom: day, rules: { sundayOtMultiplier: 5, holidayOtMultiplier: 5, hourRateDivisorMode: "hoursOnly", otBlockMin: 30, lunchMin: 0 } }), 201);
    saved = true;
  });
  const old = (await pay()).current;
  assert.ok(saved);
  assert.notDeepEqual(await openAgain(db, pay), old);
});

t("a department's production flag saved while History is being worked out is on the next opening", async (db, call) => {
  workedDay(db, today(), 3);
  const hist = async () => done(await call("GET", `/api/worker/history?from=${today()}&to=${today()}`, undefined, token("w1"))).data.totals.prodDeptMinutes;
  whileStoring(db, "worker_history_snapshot", async () => {
    done(await call("PUT", "/api/departments/d-WEBBING", { name: "Webbing", shortName: "Webbing", sequence: 1, color: "#111111", workingHoursPerDay: 9, isProduction: false }));
  });
  assert.equal(await hist(), 180);
  assert.equal(await hist(), 0);
});

t("a corrected name shows on the History of whoever shared the card", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  const card = arms(db, po, "WEBBING").id;
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ?, pic1_id = 'w1', pic2_id = 'w2' WHERE id = ?").run(today(), card);
  const partner = async () => done(await call("GET", `/api/worker/history?from=${today()}&to=${today()}`, undefined, token("w1"))).data.completed[0].sharedWith.map((p) => p.name);
  assert.deepEqual(await partner(), ["Siti"]);
  done(await call("PUT", "/api/workers/w2", { name: "Siti B" }));
  assert.deepEqual(await partner(), ["Siti B"]);
});
