// The worker phone's Team screen (GET /api/worker/team-stats and
// /department-performance) keeps its answer for a few minutes. The stored
// answer is the live answer, it is never shown to somebody who may see other
// departments, and the role is checked before it. Real routes, real SQL.
import assert from "node:assert/strict";
import test from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, ARM, arms, order } from "./_work-order-db.mjs";
import { computeDepartmentPerformance } from "../src/api/routes/department-performance.ts";
import { openPackDb, packApp, today } from "./_worker-pack-db.mjs";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const PAGES = ["team-stats", "department-performance"];
const dayBefore = (n) => new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  const call = packApp(db);
  // w1 leads the sofa side of two departments; w2 the bed side; w3 is no leader.
  leader(db, "w1", ["WEBBING", "FAB_CUT"], ["SOFA"]);
  leader(db, "w2", ["WEBBING"], ["BEDFRAME"]);
  db.raw.exec("UPDATE workers SET department_code = 'WEBBING' WHERE id = 'w3'");
  const [sofa, bed] = await order(db, "a", "2027-01-01", [ARM, BED]);
  finish(db, arms(db, sofa, "WEBBING").id, today(), "w1", "w3");
  finish(db, all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'WEBBING'", bed)[0].id, today(), "w2", null);
  finish(db, all(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'FAB_CUT'", sofa)[0].id, dayBefore(9), "w3", null);
  worked(db, "w1", today(), "WEBBING", "SOFA", 2);
  worked(db, "w2", today(), "WEBBING", "BEDFRAME", 3);
  worked(db, "w3", dayBefore(9), "FAB_CUT", "SOFA", 1);
  const get = (page, who = "w1", query = "") => call("GET", `/api/worker/${page}${query}`, undefined, { "x-worker-token": `t${who.slice(1)}` });
  await fn(db, async (...a) => { const r = await get(...a); assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800)); return r.body.data; }, get);
});
function leader(db, id, departments, categories) {
  db.raw.prepare("UPDATE workers SET position = 'Operator Leader', department_code = ?, department_codes = ?, categories = ? WHERE id = ?")
    .run(departments[0], JSON.stringify(departments), categories && JSON.stringify(categories), id);
}
const finish = (db, card, date, pic1, pic2) =>
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = ?, pic1_id = ?, pic2_id = ? WHERE id = ?").run(date, pic1, pic2, card);
let n = 0;
const worked = (db, who, date, dept, category, hours) =>
  db.raw.prepare("INSERT INTO working_hour_entries (id, worker_id, date, department_code, category, hours) VALUES (?, ?, ?, ?, ?, ?)").run(`whe-${++n}`, who, date, dept, category, hours);
const copies = (db) => all(db, "SELECT cache_key, refresh_count AS n FROM worker_team_snapshot ORDER BY cache_key");
const older = (db, minutes) => db.raw.prepare("UPDATE worker_team_snapshot SET built_at = ?").run(new Date(Date.now() - minutes * 60_000).toISOString());
const minutesOf = (page, d) => (page === "team-stats" ? d.rows.reduce((s, r) => s + r.workingMinutes, 0) : d.totals.workingMinutes);

t("the stored answer is the live answer, field for field", async (db, open) => {
  for (const page of PAGES) {
    for (const q of ["", `?from=${dayBefore(20)}&to=${dayBefore(3)}`, "?departmentCode=WEBBING", "?category=SOFA", "?departmentCode=FRAMING&category=BEDFRAME"]) {
      db.raw.exec("DELETE FROM worker_team_snapshot");
      const live = await open(page, "w1", q);
      assert.equal(copies(db).length, 1);
      assert.deepEqual(await open(page, "w1", q), live, `${page}${q}`);
      assert.equal(copies(db)[0].n, 1, "worked out once");
    }
  }
  const d = await open("department-performance");
  // Half of the 10-minute card: the other half is w3's, who has no hours that day.
  assert.deepEqual([d.totals.workingMinutes, d.totals.productionMinutes, d.daily.length], [120, 5, 1]);
  assert.deepEqual(d.daily[0].jobs[0].workers.map((w) => w.id).sort(), ["w1", "w3"]);
});

t("new work shows after five minutes; a range that is over keeps for thirty", async (db, open, get) => {
  for (const page of PAGES) {
    db.raw.exec("DELETE FROM worker_team_snapshot");
    const past = `?from=${dayBefore(20)}&to=${dayBefore(1)}`;
    const now = minutesOf(page, await open(page));
    const then = minutesOf(page, await open(page, "w1", past));
    worked(db, "w1", today(), "WEBBING", "SOFA", 1);
    worked(db, "w1", dayBefore(2), "WEBBING", "SOFA", 1);
    older(db, 4);
    assert.equal(minutesOf(page, await open(page)), now, "a few minutes old is fine");
    older(db, 6);
    // The old figures at once, with word that new ones are being made behind them.
    const old = (await get(page)).body;
    assert.deepEqual([minutesOf(page, old.data), old.renewing], [now, true]);
    const next = (await get(page)).body;
    assert.deepEqual([minutesOf(page, next.data), next.renewing], [now + 120, undefined]);
    assert.equal(minutesOf(page, await open(page, "w1", past)), then);
    older(db, 31);
    assert.equal(minutesOf(page, await open(page, "w1", past)), then);
    assert.equal(minutesOf(page, await open(page, "w1", past)), then + 60);
    // Nobody looked for more than an hour: worked out while the leader waits.
    worked(db, "w1", today(), "WEBBING", "SOFA", 1);
    older(db, 61);
    assert.equal(minutesOf(page, await open(page)), now + 180);
  }
});

t("a leader never gets another leader's departments, categories or filters", async (db, open) => {
  for (const page of PAGES) {
    const mine = await open(page, "w1");
    const theirs = await open(page, "w2");
    assert.notDeepEqual(mine, theirs);
    assert.deepEqual(await open(page, "w1"), mine);
    // The same departments in another order is another answer: rows follow them.
    leader(db, "w3", ["FAB_CUT", "WEBBING"], ["SOFA"]);
    const third = await open(page, "w3");
    if (page === "team-stats") assert.deepEqual(third.rows.map((r) => r.departmentCode), ["FAB_CUT", "WEBBING"]);
    else assert.deepEqual(third.availableDepartments, ["FAB_CUT", "WEBBING"]);
    // A department taken away is gone at once, not when the copy is old.
    leader(db, "w1", ["FAB_CUT"], ["SOFA"]);
    const less = await open(page, "w1");
    assert.ok(!JSON.stringify(less).includes("WEBBING"));
    leader(db, "w1", ["WEBBING", "FAB_CUT"], ["SOFA"]);
  }
  // A filter outside the leader's own departments is no filter, and shares that copy.
  const plain = copies(db).length;
  await open("department-performance", "w1", "?departmentCode=FRAMING");
  assert.equal(copies(db).length, plain);
  await open("department-performance", "w1", "?departmentCode=FAB_CUT");
  assert.equal(copies(db).length, plain + 1);
});

t("the role and the sign-in are checked before the stored answer", async (db, open, get) => {
  for (const page of PAGES) {
    await open(page);
    db.raw.exec("UPDATE workers SET position = 'Operator' WHERE id = 'w1'");
    const d = await open(page);
    assert.equal(d.isLeader, false);
    assert.ok(!JSON.stringify(d).includes("WEBBING"));
    db.raw.exec("UPDATE workers SET position = 'Operator Leader', status = 'RESIGNED', resigned_at = '2026-01-01' WHERE id = 'w1'");
    assert.equal((await get(page)).status, 401);
    db.raw.exec("UPDATE workers SET status = 'ACTIVE', resigned_at = NULL WHERE id = 'w1'");
    assert.equal((await get(page, "w8")).status, 401);
  }
});

t("without the table the screen still opens", async (db, open) => {
  db.raw.exec("DROP TABLE worker_team_snapshot");
  for (const page of PAGES) assert.equal(minutesOf(page, await open(page)), 120);
});

// 30 Dec 2026: the office said 105.5%, the phone 125%. The phone left out hours without a
// category (Foam Cutting, Fibre) and counted outsource work, which has no hours.
t("the phone shows the office's figures for the same departments", async (db, open) => {
  const [sofa] = await order(db, "b", "2027-01-02", [ARM]);
  finish(db, arms(db, sofa, "WEBBING").id, today(), "w8", null); // nobody clocked these hours
  worked(db, "w3", today(), "WEBBING", null, 4);
  leader(db, "w1", ["WEBBING", "FAB_CUT"], ["SOFA", "BEDFRAME"]);
  const range = `?from=${dayBefore(20)}&to=${today()}`;
  const phone = await open("department-performance", "w1", range);
  const c = { var: { DB: db }, env: {}, get: () => undefined };
  const { _snap_payload: { data: office } } = await computeDepartmentPerformance(c, dayBefore(20), today(), null, null);
  assert.deepEqual(phone.daily, office.daily);
  for (const k of ["workingMinutes", "productionMinutes", "efficiencyPct"]) assert.equal(phone.totals[k], office.totals[k], k);
  const day = phone.daily.at(-1);
  assert.equal(day.workingMinutes, 9 * 60, "hours without a category are in");
  const withHours = day.workers.filter((w) => w.workingMinutes > 0).reduce((s, w) => s + w.productionMinutes, 0);
  assert.equal(day.productionMinutes, withHours);
  assert.ok(day.workers.some((w) => w.workerId === "w8" && w.productionMinutes > 0), "outsource is listed, not counted");
  // One department: only that one, on both sides.
  const cut = await open("department-performance", "w1", `${range}&departmentCode=FAB_CUT`);
  assert.equal(cut.totals.workingMinutes, 60);
  assert.ok(cut.daily.every((d) => d.jobs.every((j) => j.departmentCode === "FAB_CUT")));
});
