// The health report sent to the IT Hub: the shape the hub reads, its caps,
// statuses that say what was measured, and silence when the hub is not set up.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  buildHealthReport,
  maskRoute,
  scrubError,
  sendHealthToHub,
  errorFigures,
} from "../src/api/lib/health-hub.ts";
import { keepRun, nextRun, readRun } from "../src/api/lib/background-run.ts";
import { readErrorPlaces } from "../src/api/lib/error-places.ts";
import { slowTimes } from "../src/lib/slow-times.ts";

const NOW = "2026-12-26T04:00:00.000Z";
const banner = (tone, inputs = {}) => ({
  live: true,
  inputs: { p50: 90, p95: 300, waits: { day: "2026-12-26", waits: 0, opens: 400 }, cacheHitRatio: 0.5, fiveXX: 0, feErrCount: 0, ...inputs },
  status: { tone, detail: "detail" },
});
const healthy = () => ({
  db: { ok: true, latency_ms: 12 },
  emails: { waiting: 3, oldestMinutes: 4, failed24h: 0, failedTotal: 9, failedOpen: 0, withoutFile: 0 },
  history: { unsaved: 0, oldestMinutes: 0, givenUp: 0 },
  dbSizeBytes: 1.5 * 1024 ** 3,
  scans: { waiting: 0, oldestMinutes: 0, failed24h: 0 },
  goodsLeft: 0,
  banner: banner("green"),
  endpoints: [{ route: "/api/a", hits: 10, p95: 200 }],
  slowTimes: null,
  problems: [],
});
const check = (r, key) => r.checks.find((c) => c.key === key);

test("a healthy system reports ok, and waiting mail is not a problem", () => {
  const r = buildHealthReport(healthy(), NOW);
  assert.equal(r.ok, true);
  assert.equal(r.time, NOW);
  assert.deepEqual(r.db, { ok: true, latency_ms: 12 });
  assert.deepEqual(r.checks.map((c) => c.key), ["database", "db_size", "email", "history", "scans", "finished_goods", "speed_errors", "apis"]);
  assert.ok(r.checks.every((c) => c.status === "ok"));
  assert.equal(r.counts.emails_waiting, 3);
});

test("statuses say what was measured", () => {
  const s = healthy();
  s.emails = { waiting: 2, oldestMinutes: 75, failed24h: 0, failedTotal: 0, failedOpen: 0, withoutFile: 0 };
  s.history = null;
  s.banner = { live: false, reason: "Analytics Engine is not configured" };
  s.endpoints = null;
  let r = buildHealthReport(s, NOW);
  assert.equal(r.ok, false);
  assert.equal(check(r, "email").status, "critical");
  assert.equal(check(r, "history").status, "warning", "unread is never shown as fine");
  assert.equal(check(r, "speed_errors").status, "off");
  assert.equal(check(r, "apis"), undefined);
  assert.equal(r.counts.history_not_saved, null);

  s.goodsLeft = 2;
  assert.match(check(buildHealthReport(s, NOW), "finished_goods").summary, /^2 finished order/);
  assert.equal(check(buildHealthReport(s, NOW), "finished_goods").status, "warning");

  s.banner = { live: false, reason: "AE SQL 500" };
  assert.equal(check(buildHealthReport(s, NOW), "speed_errors").status, "warning");
  for (const [tone, status] of [["amber", "warning"], ["red", "critical"]]) {
    s.banner = banner(tone);
    assert.equal(check(buildHealthReport(s, NOW), "speed_errors").status, status);
  }
  r = buildHealthReport({ ...healthy(), db: { ok: false, latency_ms: null } }, NOW);
  assert.equal(r.ok, false);
  assert.equal(check(r, "database").status, "critical");
});

test("the five-minute job: a step that keeps failing is told, a blip is not, and a job that stopped is red", () => {
  const at = (min) => new Date(Date.parse(NOW) - min * 60_000).toISOString();
  const said = (background) => check(buildHealthReport({ ...healthy(), background }, NOW), "background");
  assert.equal(said(undefined), undefined, "nothing noted yet");
  assert.equal(said(null).status, "warning", "not read is never fine");
  // Three runs: the step keeps the time of its first failure; one that was left for later keeps it too; one that worked is forgotten.
  let run = null;
  for (const min of [25, 15, 5]) run = nextRun(run, ["finishedGoods x2", ...(min === 25 ? ["barcodes", "compliance"] : [])], min === 25 ? [] : ["compliance"], at(min));
  assert.deepEqual(run, { at: at(5), failing: { finishedGoods: at(25), compliance: at(25) } });
  assert.equal(said(run).status, "warning");
  assert.match(said(run).summary, /since 11:35: goods of finished orders, Daily Report\./);
  assert.equal(said({ at: at(1), failing: { punches: at(6) } }).status, "ok");
  assert.equal(said({ at: at(1), failing: { punches: at(30) } }).status, "critical", "hours are pay");
  assert.equal(said({ at: at(45), failing: {} }).status, "critical");
});

test("the run is kept where writing it leaves the stored reports alone", async () => {
  const kept = new Map();
  const kv = { get: async (k) => (kept.has(k) ? JSON.parse(kept.get(k)) : null), put: async (k, v) => void kept.set(k, v) };
  assert.equal(await readRun(kv), null);
  await keepRun(kv, ["punches"], [], "2026-12-26T03:00:00.000Z");
  await keepRun(kv, ["punches"], [], "2026-12-26T03:05:00.000Z");
  assert.deepEqual(await readRun(kv), { at: "2026-12-26T03:05:00.000Z", failing: { punches: "2026-12-26T03:00:00.000Z" } });
});

test("an incident that ended hours ago is told as over; one that goes on or comes back stays red", () => {
  const bad = { p95: 4814, fiveXX: 213 };
  const calm = { requests: 400, p95: 230, lastErrorAt: "2026-12-26T01:57:00.000Z", errorHours: 1, fewErrors: 0 }; // two hours and three minutes before NOW
  const said = (recent, inputs = {}) => {
    const r = buildHealthReport({ ...healthy(), banner: { ...banner("red", { ...bad, ...inputs }), recent } }, NOW);
    return { ok: r.ok, ...check(r, "speed_errors") };
  };
  const over = said(calm);
  assert.deepEqual([over.ok, over.status, over.value], [true, "ok", "Over"]);
  assert.match(over.summary, /^Normal for the last 2 hours: 95% of requests within 230 ms, no server errors\. All 24 hours: .*213 server errors, most of them until 09:57\.$/);
  const release = said({ ...calm, fewErrors: 2 });
  assert.deepEqual([release.ok, release.value], [true, "Over"], "a release drops a request or two");
  assert.match(release.summary, /within 230 ms, 2 server errors\. /);
  for (const [why, recent, inputs] of [
    ["not measured", null],
    ["still going on", { ...calm, lastErrorAt: "2026-12-26T02:30:00.000Z" }],
    ["still slow", { ...calm, p95: 1900 }],
    ["comes back all day", { ...calm, errorHours: 5 }],
    ["hardly anybody used it", { ...calm, requests: 3 }],
    ["few people, and errors among them", { ...calm, requests: 40, fewErrors: 3 }],
    ["a key is refused", calm, { keysRefused: ["Brevo"] }],
    ["screens fail", calm, { feErrCount: 60 }],
  ]) assert.deepEqual([said(recent, inputs).ok, said(recent, inputs).status], [false, "critical"], why);
});

test("single errors are counted apart from an hour of trouble", () => {
  const now = Date.parse("2026-12-28T01:50:00.000Z");
  const hours = [{ at: "2026-12-27T14:58:00.000Z", errors: 213 }, { at: "2026-12-27T16:20:00.000Z", errors: 1 }, { at: "2026-12-28T01:31:00.000Z", errors: 2 }];
  assert.deepEqual(errorFigures(hours, now), { lastErrorAt: "2026-12-27T14:58:00.000Z", errorHours: 1, fewErrors: 2 });
  assert.deepEqual(errorFigures([{ at: "2026-12-28T01:31:00.000Z", errors: 5 }], now), { lastErrorAt: "2026-12-28T01:31:00.000Z", errorHours: 1, fewErrors: 0 });
  assert.deepEqual(errorFigures([], now), { lastErrorAt: null, errorHours: 0, fewErrors: 0 });
});

test("a bad afternoon is no warning any more when the evening is quiet", () => {
  const part = (key, opens, waits) => ({ key, label: key, fromMin: 0, hours: "", opens, waits, pages: waits ? [{ name: "Sales Orders", waits, blank: 0, people: 1, worstMs: 30000, opens, requests: [] }] : [] });
  const at = (...parts) => check(buildHealthReport({ ...healthy(), slowTimes: { day: "2026-12-26", parts } }, NOW), "slow_times");
  const evening = at(part("Afternoon", 200, 66), part("Evening", 90, 1));
  assert.equal(evening.status, "ok");
  assert.match(evening.summary, /67 times\. Worst: afternoon/);
  assert.equal(at(part("Afternoon", 200, 66), part("Evening", 90, 20)).status, "warning");
  assert.equal(at(part("Morning", 100, 1), part("Afternoon", 200, 66), part("Evening", 0, 0)).status, "warning");
});

test("the hub's caps are kept", () => {
  const s = healthy();
  s.problems = Array.from({ length: 50 }, () => ({ at: NOW, what: "x".repeat(500), error: "e ".repeat(500) }));
  s.endpoints = Array.from({ length: 20 }, (_, i) => ({ route: `/api/${"long-name-".repeat(9)}${"abcdefghijklmnopqrst"[i]}`, hits: i, p95: 9000 - i }));
  const r = buildHealthReport(s, NOW);
  assert.equal(r.problems.length, 30);
  assert.ok(Object.keys(r.counts).length <= 40);
  assert.ok(r.checks.length <= 40);
  for (const c of r.checks) {
    assert.ok(c.value.length <= 40 && c.summary.length <= 200 && (c.detail ?? "").length <= 2000, c.key);
  }
  assert.ok(r.problems.every((p) => p.what.length <= 200 && p.error.length <= 300));
  assert.ok(JSON.stringify(r).length < 64 * 1024);
});

test("the ten slowest and the three busiest, with ids and tokens masked", () => {
  const s = healthy();
  s.endpoints = [
    { route: "/api/sales-orders/SO-2612-001", hits: 5, p95: 4000 },
    { route: "/api/sales-orders/SO-2612-002", hits: 4, p95: 3900 },
    { route: "/api/b", hits: 900, p95: 100 },
    { route: "/api/c", hits: 800, p95: 90 },
    { route: "/api/d", hits: 700, p95: 80 },
  ];
  const c = check(buildHealthReport(s, NOW), "apis");
  assert.equal(c.status, "warning");
  assert.equal(
    c.detail,
    "Slowest: /api/sales-orders/:id 4000 ms, /api/b 100 ms, /api/c 90 ms, /api/d 80 ms. Busiest: /api/b 900x, /api/c 800x, /api/d 700x.",
  );
  assert.equal(maskRoute("/api/public/survey/AbCdEfGhIjKlMnOpQrStUvWxYz"), "/api/public/survey/:id");
  assert.equal(scrubError("550 to a.b@example.com refused"), "550 to [email] refused");
});

/** A database with the three tables, behind the D1-shaped calls the reader makes. */
function fakeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE outbox_emails (status TEXT, created_at TEXT, last_attempt_at TEXT, last_error TEXT, payload_json TEXT);
    CREATE TABLE audit_dlq (attempted_at TEXT, replayed_at TEXT, attempts INTEGER, error_kind TEXT, error_message TEXT);
    CREATE TABLE scan_queue (status TEXT, created_at TEXT, completed_at TEXT, error TEXT);
    INSERT INTO outbox_emails VALUES ('PENDING','2026-12-26T03:30:00.000Z',NULL,NULL,NULL);
    INSERT INTO outbox_emails VALUES ('FAILED','2026-12-26T01:00:00.000Z','2026-12-26T01:10:00.000Z','bounced x@y.com',NULL);
    INSERT INTO outbox_emails VALUES ('FAILED','2026-11-01T01:00:00.000Z','2026-11-01T01:10:00.000Z','Dealt with by A. old',NULL);
    INSERT INTO audit_dlq VALUES ('2026-12-26T02:00:00.000Z',NULL,0,'audit_events.insert_failed','busy');
    INSERT INTO scan_queue VALUES ('queued','2026-11-01T00:00:00.000Z',NULL,NULL);
    INSERT INTO scan_queue VALUES ('failed','2026-12-26T01:00:00.000Z','2026-12-26T03:00:00.000Z','Not finished: closed');`);
  db.function("current_database", () => "test");
  db.function("pg_database_size", (_name) => 3 * 1024 ** 3);
  const stmt = (sql, args = []) => ({
    bind: (...v) => stmt(sql, v),
    run: async () => ({}),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { raw: db, prepare: (sql) => stmt(sql), batch: async () => [] };
}

const ENV = { IT_HUB_URL: "https://hub.test/", IT_HUB_API_KEY: "test-key" };
const deps = (db) => ({
  db,
  measureBanner: async () => banner("green"),
  measureEndpoints: async () => null,
  measureSlowTimes: async () => null,
  measureErrorPlaces: async () => null,
  now: new Date(NOW),
});

test("a job on GitHub that keeps failing is in the report, one that failed a moment ago is not", async (t) => {
  let body;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  });
  const send = async (read) => {
    await sendHealthToHub(ENV, { ...deps(fakeDb()), readGithub: async () => read });
    return body.checks.find((c) => c.key === "github_jobs");
  };
  const old = { name: "ZZTEST off-site copy", consecutive: 3, since: "2026-12-23T18:00:00Z" };
  const fresh = { name: "ZZTEST five minutes", consecutive: 1, since: "2026-12-26T03:30:00Z" };
  const bad = await send({ configured: true, failing: [old, fresh] });
  assert.deepEqual([bad.status, bad.value, bad.detail], ["warning", "1 failing", "ZZTEST off-site copy, failing since 2026-12-23"]);
  assert.equal((await send({ configured: true, failing: [fresh] })).status, "ok");
  assert.equal((await send({ configured: false })).status, "off");
  assert.equal(await send({ configured: true, error: "GitHub API 502" }), undefined, "not read is not shown as fine");
});

test("reads the queues and posts the report with the hub key", async (t) => {
  let call;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    call = { url: String(url), init };
    return new Response("{}", { status: 201 });
  });
  assert.deepEqual(await sendHealthToHub(ENV, deps(fakeDb())), { sent: true });
  assert.equal(call.url, "https://hub.test/api/v1/sys/health");
  assert.equal(call.init.headers.authorization, "Bearer test-key");
  assert.ok(call.init.signal);
  const r = JSON.parse(call.init.body);
  assert.deepEqual(
    [r.counts.emails_waiting, r.counts.emails_failed_24h, r.counts.emails_failed_total, r.counts.history_not_saved, r.counts.scans_waiting],
    [1, 1, 2, 1, 1],
  );
  assert.equal(r.checks.find((c) => c.key === "email").status, "warning");
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].error, "bounced [email]");
});

test("the database size is reported in GB and warns at 6 GB", () => {
  const at = (bytes) => buildHealthReport({ ...healthy(), dbSizeBytes: bytes }, NOW);
  assert.equal(check(at(1.5 * 1024 ** 3), "db_size").value, "1.50 GB");
  assert.equal(check(at(1.5 * 1024 ** 3), "db_size").status, "ok");
  assert.equal(at(1.5 * 1024 ** 3).counts.db_size_gb, 1.5);
  assert.equal(check(at(6 * 1024 ** 3), "db_size").status, "warning");
  assert.equal(at(6 * 1024 ** 3).ok, true);
  assert.equal(check(at(null), "db_size").value, "Not read");
});

test("a history record the replay job gave up on is named as such, with its error", async (t) => {
  const db = fakeDb();
  db.raw.exec("UPDATE audit_dlq SET attempts = 20, attempted_at = '2026-06-03T00:00:00.000Z', error_message = 'violates foreign key constraint'");
  let body;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  });
  await sendHealthToHub(ENV, deps(db));
  const history = body.checks.find((c) => c.key === "history");
  assert.equal(history.status, "warning");
  assert.match(history.summary, /could not be written after 20 tries and are no longer retried/);
  assert.equal(body.counts.history_given_up, 1);
  assert.equal(body.counts.db_size_gb, 3);
  const problem = body.problems.find((p) => p.where === "audit_events.insert_failed");
  assert.equal(problem.error, "violates foreign key constraint");
});

const ERROR_ROWS = {
  req: [
    { route: "/api/things/th-1001", method: "PUT", msg: "no such column", n: 2, last_at: "2026-12-26 01:00:00" },
    { route: "/api/things/th-1002", method: "PUT", msg: "no such column", n: 3, last_at: "2026-12-26 02:30:00" },
    { route: "/api/things/th-1002", method: "PUT", msg: "busy", n: 1, last_at: "2026-12-26 00:30:00" },
    ...Array.from({ length: 15 }, (_, i) => ({ route: `/api/other-${"abcdefghijklmno"[i]}`, method: "GET", msg: "", n: 1, last_at: "2026-12-25 05:00:00" })),
  ],
  fe_error: [{ route: "/worker/scan", msg: "x is not a function for a@b.com", n: 7, last_at: "2026-12-26 03:00:00" }],
};
const askErrors = async (sql) => ({ data: ERROR_ROWS[/blob1 = '(\w+)'/.exec(sql)[1]] });

test("the report names where the errors were: one line per place, the most frequent, ids and addresses left out", async () => {
  const found = await readErrorPlaces(askErrors, Date.parse("2026-12-26T03:00:00Z"));
  assert.deepEqual(found[0], { at: "2026-12-26T02:30:00.000Z", what: "5 server errors in 24 hours", where: "PUT /api/things/:id", error: "no such column" });
  assert.deepEqual([found[1].what, found[1].error, found[2].error], ["Over: 1 server error in 24 hours, none in the last 2", "busy", null]);
  assert.equal(found.filter((p) => /server/.test(p.what)).length, 10);
  const later = await readErrorPlaces(askErrors, Date.parse("2026-12-26T04:45:00Z"));
  assert.equal(later[0].what, "Over: 5 server errors in 24 hours, none in the last 2");
  assert.equal(later.at(-1).what, "7 screen errors in 24 hours");
  assert.deepEqual(found.at(-1), { at: "2026-12-26T03:00:00.000Z", what: "7 screen errors in 24 hours", where: "Worker app · Scan, /worker/scan", error: "x is not a function for [email]" });
});

test("a day of failed mails does not push the errors off the list", async (t) => {
  const db = fakeDb();
  for (let i = 0; i < 15; i++) {
    db.raw.exec(`INSERT INTO outbox_emails VALUES ('FAILED','2026-12-26T03:00:00.000Z','2026-12-26T03:${10 + i}:00.000Z','refused',NULL);
      INSERT INTO scan_queue VALUES ('failed','2026-12-26T03:00:00.000Z','2026-12-26T03:${10 + i}:00.000Z','unreadable');`);
  }
  let body;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  });
  await sendHealthToHub(ENV, { ...deps(db), measureErrorPlaces: () => readErrorPlaces(askErrors) });
  assert.equal(body.problems.length, 30);
  assert.equal(body.problems.filter((p) => /in 24 hours/.test(p.what)).length, 11);
  assert.deepEqual(body.problems.map((p) => p.at), body.problems.map((p) => p.at).toSorted().reverse());
});

test("the slowest pages are named with what they were waiting for", async (t) => {
  let body;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  });
  const wait = (at, endpoint, who) => ({ at: `2026-12-26 ${at}:00`, blank: false, route: "/worker/scan", who, endpoint, n: 1, worstMs: 4200 });
  const day = slowTimes("2026-12-26", [wait("06:00", "/api/worker/cards/jc-1001", "a"), wait("06:05", "/api/worker/cards/jc-1001", "b"), wait("06:05", "/api/worker/me", "b")], [{ at: "2026-12-26 06:00:00", route: "/worker/scan", n: 40 }], { startMin: 480, endMin: 1080 });
  await sendHealthToHub(ENV, { ...deps(fakeDb()), measureSlowTimes: async () => day });
  assert.deepEqual(body.problems.find((p) => p.where === "Worker app · Scan"), {
    at: "2026-12-26T05:00:00.000Z", // the afternoon starts at 13:00 in Malaysia
    what: "Afternoon: 2 waits longer than 3 seconds in 40 openings, up to 4.2 s",
    where: "Worker app · Scan",
    error: "/api/worker/cards/:id 2x, /api/worker/me 1x",
  });
});

test("without the address or the key nothing is read or sent", async (t) => {
  t.mock.method(globalThis, "fetch", async () => assert.fail("must not send"));
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  const db = { prepare: () => assert.fail("must not read") };
  for (const env of [{}, { IT_HUB_URL: ENV.IT_HUB_URL }, { IT_HUB_API_KEY: "test-key" }]) {
    assert.deepEqual(await sendHealthToHub(env, deps(db)), { sent: false, reason: "not configured" });
  }
  assert.equal(logs.length, 1);
});

test("a hub that fails never throws", async (t) => {
  t.mock.method(console, "warn", () => {});
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("no", { status: 500 }));
  assert.deepEqual(await sendHealthToHub(ENV, deps(fakeDb())), { sent: false, reason: "IT Hub 500" });
  fetchMock.mock.mockImplementation(async () => {
    throw new Error("timeout");
  });
  assert.deepEqual(await sendHealthToHub(ENV, deps(fakeDb())), { sent: false, reason: "send failed" });
});
