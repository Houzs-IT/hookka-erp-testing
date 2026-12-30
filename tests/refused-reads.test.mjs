// BUG-2026-12-28-054844: a load test (28 Dec 2026) showed My Pay with other absent days and other
// pay than a moment before. The database had refused one read; the loader took that for
// "no pay rules set", used the built-in ones, and the page was stored for ten minutes.
// Payroll reads its docks, advances, penalties and KPI pay the same way.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Hono } from "hono";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all } from "./_work-order-db.mjs";
import { openPackDb } from "./_worker-pack-db.mjs";
import { freshReads, joinedReads, memoReads } from "../src/api/lib/db-reads.ts";
import { loadPayRuleVersions } from "../src/api/lib/pay-rules-store.ts";
import { refusedReads, stopIfRefused } from "../src/api/lib/refused-reads.ts";
import { withSnapshot } from "../src/api/lib/snapshot.ts";
import { loadLabourToDate } from "../src/api/lib/labour-to-date.ts";
import { isNoAnswer, SupabaseAdapter } from "../src/api/lib/supabase-compat.ts";
import attendance from "../src/api/routes/attendance.ts";
import payslips, { refreshDraftPayslips } from "../src/api/routes/payslips.ts";
import worker from "../src/api/routes/worker.ts";

const busy = () => Object.assign(new Error("max clients reached in session mode"), { code: "EMAXCONNSESSION" });
const noTable = () => Object.assign(new Error('relation "t" does not exist'), { code: "42P01" });

/** The real adapter on a connection that answers `rows`, or throws what `fault(sql)` gives. */
function adapter(fault, rows = [{ n: 1 }]) {
  const unsafe = async (sql) => {
    const e = fault(sql);
    if (e) throw e;
    return Object.assign([...rows], { count: rows.length });
  };
  return new SupabaseAdapter({ unsafe, begin: (work) => work({ unsafe }) });
}

test("the adapter notes a read the database gave no answer to, however it was asked", async () => {
  const db = adapter((sql) => (/busy/.test(sql) ? busy() : /cut/.test(sql) ? Object.assign(new Error("cut off"), { code: "57014" }) : /none/.test(sql) ? noTable() : null));
  for (const how of ["all", "first", "raw"]) await assert.rejects(db.prepare("SELECT 1 FROM busy")[how]());
  await assert.rejects(db.batch([db.prepare("SELECT 1 FROM t"), db.prepare("SELECT 1 FROM busy")]));
  await assert.rejects(db.prepare("SELECT 1 FROM cut WHERE a = ?").bind(1).all());
  assert.equal(refusedReads(db).length, 5);
  await assert.rejects(db.prepare("SELECT 1 FROM none").all());
  await db.prepare("SELECT 1 FROM t").all();
  assert.equal(refusedReads(db).length, 5, "a missing table is an answer");
  assert.throws(() => stopIfRefused(db), /max clients/);
  stopIfRefused(db, 5);
  stopIfRefused({}); // a test stub notes nothing
});

test("a question asked again and answered is not a refused one", async () => {
  for (const [name, wrap] of [["freshReads", freshReads], ["joinedReads", joinedReads]]) {
    let faults = 0;
    // Two tries of what they travel in, then each alone.
    const raw = adapter(() => (faults++ < 2 ? busy() : null), [{ a0: null, a1: null }]);
    const db = wrap(raw);
    await Promise.all([db.prepare("SELECT 1 FROM a").all(), db.prepare("SELECT 1 FROM b").all()]);
    assert.ok(faults > 2, name);
    assert.equal(refusedReads(db).length, 0, name);

    const gone = wrap(adapter((sql) => (/FROM b/.test(sql) ? busy() : null), [{ a0: null }]));
    const [, b] = await Promise.allSettled([gone.prepare("SELECT 1 FROM a").all(), gone.prepare("SELECT 1 FROM b").all()]);
    assert.equal(b.status, "rejected", name);
    assert.equal(refusedReads(gone).length, 1, `${name}: only the one without an answer`);
  }
});

test("Hyperdrive's own failures are no answer either; a wrong statement is one", () => {
  const e = (code, message) => Object.assign(new Error(message), { code });
  assert.ok(isNoAnswer(e("58000", "Internal error.")));
  assert.ok(isNoAnswer(e("XX000", "Failed to acquire a connection from the pool.")));
  assert.ok(isNoAnswer(new Error("Timed out while waiting for an open slot in the pool")));
  assert.ok(isNoAnswer(new Error("unable to check out connection from the pool due to timeout")));
  assert.ok(!isNoAnswer(e("42703", 'column "pool" does not exist')));
});

test("a shared read that was refused is asked again by the next page", async () => {
  let no = true;
  const db = memoReads(adapter(() => (no ? busy() : null)));
  const ask = () => db.prepare("SELECT 1 FROM t").all();
  await assert.rejects(ask());
  no = false;
  assert.equal((await ask()).results.length, 1);
});

test("no pay rules table means the built-in rules; no answer does not", async () => {
  const rules = (e) => loadPayRuleVersions(adapter((sql) => (/SELECT \* FROM pay_rule_versions/i.test(sql) ? e() : null), []));
  assert.deepEqual(await rules(noTable), []);
  await assert.rejects(rules(busy), /max clients/);
});

test("a stored copy is not made from an answer with a hole in it", async () => {
  const stored = [];
  const db = adapter((sql) => {
    if (/INSERT INTO "?x_snapshot/i.test(sql)) stored.push(sql);
    return /holes/.test(sql) ? busy() : null;
  }, []);
  const make = (table) => withSnapshot(db, { tableName: "x_snapshot", sourceTables: ["t"] }, "hookka", async () => {
    const rows = await db.prepare(`SELECT 1 FROM ${table}`).all().then((r) => r.results, () => []);
    return { rows };
  });
  assert.deepEqual(await make("holes"), { rows: [] }, "the reader still gets the page");
  assert.equal(stored.length, 0);
  await make("t");
  assert.equal(stored.length, 1, "the next whole one is stored, though this request was refused before");
});

/** The test database, refusing what matches `state.no` the way the adapter does. */
function refusing(db) {
  const state = { no: null, inside: false };
  const refused = [];
  const lost = async () => {
    const e = busy();
    refused.push(e);
    throw e;
  };
  const LOST = { all: lost, first: lost };
  LOST.bind = () => LOST;
  LOST.run = async () => { throw busy(); }; // a write is not a read: the caller hears of it anyway
  const handle = new Proxy(db, { get: (o, k) => {
    if (k === "refused") return refused;
    if (k === "transaction") return async (work) => {
      o.raw.exec("BEGIN");
      state.inside = true;
      try {
        const out = await work(handle);
        o.raw.exec("COMMIT");
        return out;
      } catch (e) {
        o.raw.exec("ROLLBACK");
        throw e;
      } finally {
        state.inside = false;
      }
    };
    if (k === "prepare") return (sql) => (state.no?.test(sql) ? LOST : o.prepare(sql));
    if (k === "batch") return async (list) => {
      if (list.includes(LOST)) return lost();
      if (!state.inside) return o.batch(list);
      const out = []; // SQLite knows no transaction in a transaction
      for (const one of list) out.push(await one.all());
      return out;
    };
    return typeof o[k] === "function" ? o[k].bind(o) : o[k];
  } });
  return { state, handle, forget: () => refused.splice(0) };
}

function site(db) {
  const on = refusing(db);
  const app = new Hono();
  app.use("*", async (c, next) => {
    on.forget(); // one adapter for each request
    c.set("DB", on.handle);
    c.set("orgId", "hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    await next();
  });
  app.route("/api/worker", worker);
  app.route("/api/payslips", payslips);
  app.route("/api/attendance", attendance);
  app.post("/refresh", async (c) => c.json(await refreshDraftPayslips(c)));
  app.onError((e, c) => c.json({ error: e.message }, e.code === "EMAXCONNSESSION" ? 503 : 500));
  return {
    on: on.state,
    async ask(method, path, body, ctx) {
      const r = await app.request(path, { method, headers: { "x-worker-token": "t1", "content-type": "application/json" }, body: body && JSON.stringify(body) }, {}, ctx);
      return { status: r.status, body: await r.json() };
    },
  };
}

const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-03-10T10:00:00+08:00") });
  try {
    const db = openPackDb();
    db.raw.prepare("UPDATE worker_tokens SET issued_at = ?").run(Date.now());
    for (const d of ["01", "02", "03", "05"]) {
      db.raw.prepare("INSERT INTO working_hour_entries (id, worker_id, date, department_code, category, hours) VALUES (?, 'w1', ?, 'WEBBING', 'SOFA', 10)").run(`h-${d}`, `2027-03-${d}`);
    }
    await fn(db, site(db));
  } finally {
    mock.timers.reset();
  }
});

t("My Pay says \"try again\", and stores nothing, when a part of the pay was refused", async (db, { on, ask }) => {
  const PAY = "/api/worker/payslips";
  const right = await ask("GET", PAY);
  assert.equal(right.status, 200, JSON.stringify(right.body));
  const copies = () => all(db, "SELECT cache_key FROM worker_payslips_snapshot").length;
  assert.equal(copies(), 1);
  for (const no of [/pay_rule_versions/i, /payroll_hour_deductions/i, /worker_salary_history/i, /kpi_assignments/i, /worker_nonprod_requests/i]) {
    db.raw.exec("DELETE FROM worker_payslips_snapshot");
    on.no = no;
    const got = await ask("GET", PAY);
    assert.equal(got.status, 503, `${no}: ${JSON.stringify(got.body).slice(0, 300)}`);
    if (!/kpi/.test(String(no))) assert.equal(copies(), 0, String(no));
    on.no = null;
    assert.deepEqual((await ask("GET", PAY)).body, right.body, `${no}: right again at once`);
  }
});

t("payroll is not saved without the parts the database refused, and the drafts stay", async (db, { on, ask }) => {
  const make = () => ask("POST", "/api/payslips", { period: "2027-02", regenerate: true });
  const slips = () => all(db, "SELECT * FROM payslips ORDER BY id");
  const first = await make();
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const before = slips();
  assert.ok(before.length > 0);
  for (const no of [/pay_rule_versions/i, /payroll_hour_deductions/i, /worker_salary_history/i, /employee_advances/i, /worker_penalt/i, /kpi_assignments/i, /worker_nonprod_requests/i]) {
    on.no = no;
    const got = await make();
    on.no = null;
    assert.equal(got.status, 503, `${no}: ${JSON.stringify(got.body).slice(0, 300)}`);
    assert.deepEqual(slips(), before, `${no}: nothing deleted, nothing changed`);
  }
  assert.equal((await make()).status, 201);
});

t("a refusal in one month does not stop the next one", async (db, { on, ask }) => {
  const outcomes = async () => (await ask("POST", "/refresh")).body.map((m) => m.outcome);
  assert.deepEqual(await outcomes(), ["refreshed", "refreshed"]);
  let asked = 0;
  on.no = { test: (sql) => /SELECT[\s\S]*employee_advances/i.test(sql) && asked++ === 0 };
  assert.deepEqual(await outcomes(), ["failed", "refreshed"]);
});

t("a payslip does not leave out its late days", async (db, { on, ask }) => {
  await ask("POST", "/api/payslips", { period: "2027-02" });
  const [{ id }] = all(db, "SELECT id FROM payslips WHERE employee_id = 'w1'");
  assert.equal((await ask("GET", `/api/payslips/${id}`)).status, 200);
  on.no = /payroll_hour_deductions/i;
  assert.equal((await ask("GET", `/api/payslips/${id}`)).status, 503);
  on.no = null;
  // The worker's own, for Save as PDF.
  db.raw.exec("UPDATE payslips SET status = 'APPROVED'");
  const own = () => ask("GET", "/api/worker/payslip/2027-02");
  const right = await own();
  assert.equal(right.status, 200, JSON.stringify(right.body));
  for (const no of [/payroll_hour_deductions/i, /pay_rule_versions/i]) {
    on.no = no;
    assert.equal((await own()).status, 503, String(no));
    on.no = null;
    assert.deepEqual((await own()).body, right.body);
  }
});

t("My Pay from an old copy still needs its KPI pay", async (db, { on, ask }) => {
  const later = [];
  const ctx = { waitUntil: (p) => later.push(p), passThroughOnException() {} };
  const open = () => ask("GET", "/api/worker/payslips", undefined, ctx);
  await open();
  await Promise.allSettled(later.splice(0));
  const outdate = () => mock.timers.setTime(Date.now() + 20 * 60_000);
  outdate();
  assert.equal((await open()).status, 200);
  assert.equal(all(db, "SELECT 1 FROM worker_payslips_snapshot").length, 1);
  await Promise.allSettled(later.splice(0));
  outdate();
  on.no = /kpi_assignments/i;
  assert.equal((await open()).status, 503);
  await Promise.allSettled(later);
});

t("the office corrects a punch: the times, the hours and the dock, or nothing", async (db, { on, ask }) => {
  db.raw.exec("INSERT INTO attendance_records (id, employee_id, employee_name, department_code, date, clock_in, clock_out, org_id) VALUES ('at1', 'w1', 'Ali', 'WEBBING', '2027-03-04', '08:00', '18:00', 'hookka')");
  const put = (clockOut) => ask("PUT", "/api/attendance/at1/times", { clockIn: "08:00", clockOut });
  const see = () => [
    all(db, "SELECT clock_in, clock_out FROM attendance_records WHERE id = 'at1'"),
    all(db, "SELECT hours FROM working_hour_entries WHERE attendance_id = 'at1'"),
    all(db, "SELECT hours FROM payroll_hour_deductions WHERE worker_id = 'w1'"),
  ];
  const first = await put("16:00");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const before = see();
  assert.ok(before[1].length > 0 && before[2].length > 0, JSON.stringify(before));
  for (const no of [/SELECT \* FROM pay_rule_versions/i, /SELECT[\s\S]*dept_scan_events/i, /SELECT workingHoursPerDay/i]) {
    on.no = no;
    const got = await put("15:00");
    on.no = null;
    assert.equal(got.status, 503, `${no}: ${JSON.stringify(got.body)}`);
    assert.deepEqual(see(), before, `${no}: nothing changed`);
  }
  assert.equal((await put("15:00")).status, 200);
  assert.notDeepEqual(see(), before);
});

t("labour to date is not a figure without its docks", async (db) => {
  const raw = refusing(db);
  await loadLabourToDate(raw.handle, "hookka", "2027-03");
  raw.state.no = /payroll_hour_deductions/i;
  await assert.rejects(loadLabourToDate(raw.handle, "hookka", "2027-03"), /max clients/);
});
