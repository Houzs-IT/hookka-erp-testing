// History's 92-day limit, the current month on My Pay, the notices a phone is
// sent, and the nightly removal of old stored copies.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { makeDb, needsSqlite, factory, daysAgo, TODAY } from "./_worker-phone-db.mjs";
import { missingLangs } from "./worker-words.mjs";
import workerApp from "../src/api/routes/worker.ts";
import { announcementsWorker } from "../src/api/routes/announcements.ts";
import { pruneWorkerSnapshots } from "../src/api/lib/worker-perf.ts";

const serve = (app, DB) => {
  const root = new Hono();
  root.use("*", async (c, next) => { c.set("DB", DB); await next(); });
  root.route("/", app);
  return (path, token = "t-w1") => root.request(path, { headers: { "x-worker-token": token } }, {});
};

test("History refuses more than 92 days and takes 92", needsSqlite, async () => {
  const get = serve(workerApp, makeDb(factory()).DB);
  for (const q of [`from=${daysAgo(92)}&to=${TODAY}`, "from=2000-01-01", "from=abc"]) {
    const res = await get(`/history?${q}`);
    assert.equal(res.status, 400, q);
    assert.equal((await res.json()).code, "RANGE_TOO_LONG");
  }
  assert.equal((await get(`/history?from=${daysAgo(91)}&to=${TODAY}`)).status, 200);
  assert.equal((await get("/history")).status, 200);
});

test("Home shows the refusal in the worker's language, not an empty list", () => {
  const page = readFileSync(new URL("../src/pages/worker/index.tsx", import.meta.url), "utf8");
  assert.match(page, /code === "RANGE_TOO_LONG"/);
  assert.match(page, /\{t\("home\.rangeTooLong"\)\}/);
  assert.deepEqual(missingLangs("home.rangeTooLong"), []);
});

test("My Pay is on the new month from 00:00 Malaysia time on the 1st", async (t) => {
  // 00:30 on 1 February in Malaysia; the server's clock still says 31 January.
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-31T16:30:00Z") });
  const binds = [];
  const prepare = (sql) => {
    let args = [];
    const rows = () => {
      if (/FROM worker_tokens/.test(sql)) return [{ workerId: "w1", status: "ACTIVE", issuedAt: Date.now() }];
      if (/FROM workers WHERE id/.test(sql)) return [{ id: "w1", name: "Worker", status: "ACTIVE", basicSalarySen: 0, workingHoursPerDay: 9, workingDaysPerMonth: 26 }];
      if (/FROM working_hour_entries\s+WHERE workerId = \? AND date LIKE/.test(sql)) binds.push(args[1]);
      return [];
    };
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      async all() { return { results: rows() }; },
      async first() { return rows()[0] ?? null; },
      async run() { return { meta: { changes: 0 } }; },
    };
    return stmt;
  };
  const res = await serve(workerApp, { prepare, batch: async (l) => Promise.all(l.map((s) => s.all())) })("/payslips");
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.data.current.period, "2027-02");
  assert.ok(binds.length > 0 && binds.every((b) => b === "2027-02-%"), String(binds));
});

function noticeDb() {
  const base = factory();
  const db = makeDb(base);
  const later = "2099-01-01T00:00:00.000Z";
  const past = "2020-01-01T00:00:00.000Z";
  const notice = (id, extra) => ({ id, org_id: "hookka", title: id, body: "", is_active: 1, expires_at: null, created_at: `2026-01-${id.slice(1).padStart(2, "0")}`, target_type: "ALL", target_dept_codes: null, target_worker_ids: null, ...extra });
  const notices = [
    notice("a1", {}),
    notice("a2", { expires_at: later }),
    notice("a3", { expires_at: past }),
    notice("a4", { is_active: 0 }),
    notice("a5", { target_type: "WORKERS", target_worker_ids: '["w2"]' }),
    notice("a6", { target_type: "DEPTS", target_dept_codes: '["PACKING"]' }),
    notice("a7", { is_active: 0, expires_at: past }),
  ];
  const acks = ["a1", "a3", "a4"].map((id) => ({ announcement_id: id, worker_id: "w1", acked_at: later }));
  const log = [];
  const real = db.DB.prepare;
  const prepare = (sql) => {
    if (!/FROM announcement/.test(sql)) return real(sql);
    let args = [];
    const api = {
      bind: (...a) => ((args = a), api),
      async all() {
        log.push({ sql, args });
        if (/announcement_acks/.test(sql)) return { results: acks.filter((r) => r.worker_id === args[0] && args.slice(1).includes(r.announcement_id)) };
        // The WHERE the route sends, applied the way the database would.
        const now = args[1];
        const live = (r) => r.is_active === 1 && (!r.expires_at || r.expires_at > now);
        const dead = (r) => r.is_active === 0 || (r.expires_at !== null && r.expires_at <= now);
        const keep = /is_active = TRUE/.test(sql) ? live : /is_active = FALSE/.test(sql) ? dead : () => true;
        return { results: notices.filter(keep).reverse() };
      },
      first: async () => (await api.all()).results[0] ?? null,
      run: async () => ({}),
    };
    return api;
  };
  return { DB: { prepare }, log };
}

test("each worker is sent the same notices and ticks as before", needsSqlite, async () => {
  // factory(): every worker is in FAB_SEW. The expected lists are the old rules
  // applied to all seven notices.
  const want = { w1: { live: ["a2", "a1"], acked: ["a1"], past: ["a7", "a4", "a3"] }, w2: { live: ["a5", "a2", "a1"], acked: [], past: ["a7", "a4", "a3"] }, w3: { live: ["a2", "a1"], acked: [], past: ["a7", "a4", "a3"] } };
  for (const [id, w] of Object.entries(want)) {
    const db = noticeDb();
    const get = serve(announcementsWorker, db.DB);
    const live = await (await get("/", `t-${id}`)).json();
    assert.deepEqual(live.data.map((r) => r.id), w.live, id);
    assert.deepEqual(live.ackedIds, w.acked, id);
    const past = await (await get("/?include=past", `t-${id}`)).json();
    assert.deepEqual(past.data.map((r) => r.id), w.past, id);
    // Only the ticks of the notices being sent are read.
    const ack = db.log.find((l) => /announcement_acks/.test(l.sql));
    assert.deepEqual(ack.args, [id, ...w.live], id);
  }
});

test("stored copies older than two days are removed, newer ones stay", needsSqlite, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  const tables = ["worker_payslips_snapshot", "worker_history_snapshot", "worker_team_snapshot"];
  for (const t of tables) {
    sqlite.exec(`CREATE TABLE ${t} (cache_key TEXT, built_at TEXT)`);
    sqlite.exec(`INSERT INTO ${t} VALUES ('old', '2027-01-01T00:00:00.000Z'), ('new', '2027-01-04T00:00:00.000Z')`);
  }
  const prepare = (sql) => {
    let args = [];
    const stmt = {
      bind: (...a) => ((args = a), stmt),
      async all() { return { results: [] }; },
      async run() { if (/^DELETE/.test(sql)) sqlite.prepare(sql).run(...args); return {}; },
    };
    return stmt;
  };
  await pruneWorkerSnapshots({ prepare }, Date.parse("2027-01-05T00:00:00Z"));
  for (const t of tables) assert.deepEqual(sqlite.prepare(`SELECT cache_key FROM ${t}`).all().map((r) => r.cache_key), ["new"], t);
});
