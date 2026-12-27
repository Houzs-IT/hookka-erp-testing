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
import { freshReads, joinedReads } from "../src/api/lib/db-reads.ts";
import { loadPayRuleVersions } from "../src/api/lib/pay-rules-store.ts";
import { refusedReads, stopIfRefused } from "../src/api/lib/refused-reads.ts";
import { withSnapshot } from "../src/api/lib/snapshot.ts";
import { SupabaseAdapter } from "../src/api/lib/supabase-compat.ts";
import payslips from "../src/api/routes/payslips.ts";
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
  const state = { no: null };
  const refused = [];
  const lost = async () => {
    const e = busy();
    refused.push(e);
    throw e;
  };
  const LOST = { all: lost, first: lost, run: lost };
  LOST.bind = () => LOST;
  const handle = new Proxy(db, { get: (o, k) => {
    if (k === "refused") return refused;
    if (k === "prepare") return (sql) => (state.no?.test(sql) ? LOST : o.prepare(sql));
    if (k === "batch") return (list) => (list.includes(LOST) ? lost() : o.batch(list));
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
  app.onError((e, c) => c.json({ error: e.message }, e.code === "EMAXCONNSESSION" ? 503 : 500));
  return {
    on: on.state,
    async ask(method, path, body) {
      const r = await app.request(path, { method, headers: { "x-worker-token": "t1", "content-type": "application/json" }, body: body && JSON.stringify(body) }, {});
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
