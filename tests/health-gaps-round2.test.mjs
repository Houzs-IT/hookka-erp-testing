// Round 2 of the IT Hub gaps: the clock-record push to Houzs HRMS has its own light
// (so IT sees it die, fail or get records rejected), and the request counts of the
// day go to the hub as numbers. Nothing shows green for what was not measured.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildHealthReport } from "../src/api/lib/health-hub.ts";
import { hrmsPushFigures, jobChecks, readJobSignals } from "../src/api/lib/health-jobs.ts";
import { mapKv } from "./_map-kv.mjs";

const NOW = Date.parse("2027-01-02T04:00:00.000Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const others = () => ({ mailIn: "off", chatNotices: "off", ledger: null, backup: null, push: "off", sister: "off" });
const light = (hrmsPush) => jobChecks({ ...others(), hrmsPush }, NOW).find((c) => c.key === "hrms_clock_push");
const run = (over = {}) => ({ at: ago(10), status: "ok", summary: "sent 12: saved 3, updated 1, already there 8, rejected 0", error: null, ...over });

test("an older caller that did not read the HRMS push gets no light for it", () => {
  const checks = jobChecks(others(), NOW);
  assert.equal(checks.length, 6);
  assert.ok(!checks.some((c) => c.key === "hrms_clock_push"));
});

test("off, not read and never ran are told apart, and none is green", () => {
  assert.deepEqual([light("off").status, light("off").value], ["off", "Not set up"]);
  assert.deepEqual([light(null).status, light(null).value], ["warning", "Not read"]);
  assert.deepEqual([light(run({ at: null })).status, light(run({ at: null })).value], ["off", "Not measured"]);
});

test("a push that runs and saves is green, with its figures on the light", () => {
  const c = light(run());
  assert.deepEqual([c.status, c.value], ["ok", "Saved 3, updated 1"]);
  assert.deepEqual(hrmsPushFigures(run().summary), { saved: 3, updated: 1, rejected: 0 });
  assert.equal(hrmsPushFigures(null), null);
  assert.equal(hrmsPushFigures("off: HRMS_ATTENDANCE_KEY is not set"), null);
});

test("the light turns yellow when the push stops, fails, or HRMS rejects records", () => {
  const stopped = light(run({ at: ago(130) }));
  assert.deepEqual([stopped.status, stopped.value], ["warning", "Last run 2 hours ago"]);
  assert.match(stopped.summary, /has stopped/);
  const failed = light(run({ status: "error", error: "HRMS answered HTTP 401 (the key does not match HRMS)" }));
  assert.deepEqual([failed.status, failed.value], ["warning", "Failed"]);
  assert.match(failed.summary, /HTTP 401/);
  const rejected = light(run({ summary: "sent 9: saved 0, updated 0, already there 5, rejected 4 · rejected because 4x no employee with this number" }));
  assert.deepEqual([rejected.status, rejected.value], ["warning", "4 rejected"]);
  assert.match(rejected.summary, /HR: check the workers' HRMS employee numbers/);
});

test("the signal comes from the last agent_runs row, and a short key means off", async () => {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE agent_runs (id, agent, started_at, finished_at, status, summary, error);
    INSERT INTO agent_runs VALUES
      ('r1','hrms-attendance-push','${ago(40)}','${ago(40)}','ok','sent 2: saved 2, updated 0, already there 0, rejected 0',NULL),
      ('r2','hrms-attendance-push','${ago(10)}','${ago(10)}','error',NULL,'HRMS answered HTTP 503 (HRMS has no key set)'),
      ('r3','production-brief','${ago(1)}','${ago(1)}','ok','not this agent',NULL);`);
  const stmt = (q, a = []) => ({ bind: (...v) => stmt(q, v), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => sql.prepare(q).run(...a) });
  const db = { prepare: (q) => stmt(q) };
  const env = { SESSION_CACHE: mapKv(), HRMS_ATTENDANCE_KEY: "k".repeat(64) };
  const s = await readJobSignals(db, env, new Date(NOW));
  assert.deepEqual(s.hrmsPush, { at: ago(10), status: "error", summary: null, error: "HRMS answered HTTP 503 (HRMS has no key set)" });
  assert.equal((await readJobSignals(db, { SESSION_CACHE: mapKv(), HRMS_ATTENDANCE_KEY: "short" }, new Date(NOW))).hrmsPush, "off");
  assert.equal((await readJobSignals(db, { SESSION_CACHE: mapKv() }, new Date(NOW))).hrmsPush, "off");
  // A site whose push never ran at all: the table is not there, and that is "not read", never green.
  const empty = new DatabaseSync(":memory:");
  const bare = { prepare: (q) => ({ bind: (...v) => ({ first: async () => empty.prepare(q).get(...v) ?? null, all: async () => ({ results: empty.prepare(q).all(...v) }) }), first: async () => empty.prepare(q).get() ?? null, all: async () => ({ results: empty.prepare(q).all() }) }) };
  assert.equal((await readJobSignals(bare, env, new Date(NOW))).hrmsPush, null);
});

test("the day's request counts go to the hub as numbers, hour by hour", () => {
  const s = {
    db: { ok: true, latency_ms: 5 }, emails: null, history: null, dbSizeBytes: null, scans: null, goodsLeft: null,
    banner: {
      live: true,
      inputs: { p50: 1, p95: 2, cacheHitRatio: 0, fiveXX: 0, feErrCount: 0, requests: 1234 },
      status: { tone: "green", detail: "" },
      hourly: [0, 5, 7],
    },
    endpoints: null, slowTimes: null, problems: [],
  };
  const r = buildHealthReport(s, new Date(NOW).toISOString());
  assert.equal(r.counts.requests_24h, 1234);
  assert.equal(r.counts.requests_by_hour, "0,5,7");
  const quiet = buildHealthReport({ ...s, banner: { ...s.banner, inputs: { ...s.banner.inputs, requests: undefined }, hourly: null } }, new Date(NOW).toISOString());
  assert.equal(quiet.counts.requests_24h, null);
  assert.ok(!("requests_by_hour" in quiet.counts));
});
