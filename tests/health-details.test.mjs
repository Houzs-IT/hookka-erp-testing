// The lists sent to the IT Hub after the health report: nothing personal leaves, what could not be
// read is never green, and a failure here never touches the report itself.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildHealthDetails, readMeasured, refuseAll, sendHealthDetails, shortAddress } from "../src/api/lib/health-details.ts";
import { buildHealthReport, sendHealthToHub } from "../src/api/lib/health-hub.ts";
import { slowTimes } from "../src/lib/slow-times.ts";

const NOW = new Date("2027-01-02T04:00:00.000Z");
const AT = "2027-01-02 03:10:00";
const note = (at = "2027-01-02T03:00:00.000Z", facts) => ({ at, since: at, ...(facts ? { facts } : {}) });
const signals = (over = {}) => ({
  db: { ok: true, latency_ms: 12 },
  emails: { waiting: 1, oldestMinutes: 3, failed24h: 1, failedTotal: 9, failedOpen: 1, withoutFile: 0 },
  history: { unsaved: 0, oldestMinutes: 0, givenUp: 0 },
  dbSizeBytes: 1.5 * 1024 ** 3,
  scans: { waiting: 0, oldestMinutes: 0, failed24h: 0 },
  goodsLeft: 0,
  background: { at: "2027-01-02T03:58:00.000Z", failing: {} },
  banner: { live: true, inputs: { p50: 90, p95: 300, waits: { day: "2027-01-02", waits: 1, opens: 400 }, cacheHitRatio: 0.5, fiveXX: 2, feErrCount: 0 }, status: { tone: "green", detail: "" }, statuses: [{ status: "500", count: 2 }, { status: "404", count: 9 }] },
  endpoints: [
    { route: "/api/sales-orders", hits: 120, p50: 300, p95: 2600, avgDur: 500, avgDb: 250, dbPct: 50 },
    { route: "/api/internal/warm-lists", hits: 200, p50: 900, p95: 64000, avgDur: 1000, avgDb: 100, dbPct: 10 },
    { route: "/api/products", hits: 80, p50: 80, p95: 400, avgDur: 120, avgDb: 30, dbPct: 25 },
  ],
  slowTimes: slow, problems: [],
  jobs: { mailIn: { note: note(), filesNotSaved: 0 }, chatNotices: "off", ledger: { note: note(), missing: 0 }, backup: note(undefined, { bytes: 9e8, parts: 3 }), push: "off", sister: "unused", hrmsPush: { at: "2027-01-02T03:40:00.000Z", status: "ok", summary: "sent 5: saved 2, updated 1, already there 2, rejected 0", error: null } },
  transferItems: [{ at: "2027-01-02T02:00:00.000Z", what: "An email could not be sent", where: "Mail Center", error: "SO-2612-001 to [email] for RM 1,250.00 refused", transfer: "email" }],
  ...over,
});
const slow = slowTimes("2027-01-02",
  [{ at: "2027-01-02 02:10:00", blank: false, route: "/m/sales/SO-2612-001", who: "user-1a2b3c4d", endpoint: "/api/sales-orders/SO-2612-001", n: 1, worstMs: 5200 }],
  [{ at: "2027-01-02 02:10:00", route: "/m/sales/SO-2612-001", n: 7 }], { startMin: 480, endMin: 1080 });
const KEYS = [{ key: "brevo", label: "Mail (Brevo)", verdict: "ok", note: "" }, { key: "anthropic", label: "Anthropic", verdict: "refused", note: "The provider refused the key" }];
const GITHUB = { configured: true, runs: [{ name: "Warm", status: "in_progress", conclusion: null, at: "" }, { name: "Warm", status: "completed", conclusion: "success", at: "2027-01-02T03:00:00Z" }], failing: [{ name: "Nightly", consecutive: 3, since: "2026-12-30T01:00:00Z" }] };
const ROWS = {
  req: [{ route: "/api/invoices/INV-1", method: "GET", msg: "boom for boss@example.com", n: 2, last_at: AT }, { route: "/api/invoices/INV-2", method: "GET", msg: "boom for it@example.com", n: 1, last_at: AT }],
  fe_error: [{ route: "/sales/SO-2612-001", msg: "x is undefined", who: "user-1a2b3c4d", n: 3, last_at: AT }, { route: "/sales/SO-2612-002", msg: "x is undefined", who: "user-9a2b3c4d", n: 1, last_at: AT }],
  fe_api: [{ endpoint: "/api/worker/me", method: "GET", status: "0", why: "broken", who: "worker:Invented Person", n: 4, worst: 30000, last_at: AT }, { endpoint: "/api/mrp", method: "GET", status: "200", why: "", who: "", n: 40, worst: 8000, last_at: AT }],
  fe_stuck: [{ route: "/worker/scan", who: "worker:Invented Person", n: 1, worst: 15001, last_at: AT }],
  fe_freeze: [{ route: "/planning", started: "click", file: "mrp-a1.js", fn: "sort", answer: "/api/mrp", n: 2, worst: 4100, last_at: AT }],
  slow_sql: [{ route: "/api/customers/ACME", op: "all", snippet: "SELECT a FROM t WHERE name = 'Invented Customer' AND n > 123456", n: 5, average: 900, worst: 3500, last_at: AT }],
  fe_perf: [{ metric: "ttfb", n: 300, average: 180, worst: 2100 }, { metric: "lcp", n: 280, average: 1200, worst: 4600 }, { metric: "fcp", n: 280, average: 700, worst: 2900 }],
};
const kindOf = (sql) => /blob1 = '(\w+)'/.exec(sql)[1];
const ask = async (sql) => ({ data: ROWS[kindOf(sql)] });
const kvOf = (start = {}) => { const m = new Map(Object.entries(start)); return { m, get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => void m.set(k, v) }; };
const dbOf = (over) => ({ asked: [], prepare(sql) { this.asked.push(sql); return { bind: () => this.prepare0(sql), ...this.prepare0(sql) }; }, prepare0(sql) { return { all: async () => over(sql) }; } });
const signInRows = () => ({ results: [
  { action: "login.fail", account: "user-1a2b3c4d", ip: "203.0.113.77", n: 3, at: "2027-01-02 03:00:00+00" },
  { action: "login.fail", account: "someone@example.com", ip: "203.0.113.9", n: 2, at: "2027-01-02 02:00:00+00" },
] });
const deps = (over = {}) => ({ db: dbOf(signInRows), kv: kvOf(), readKeys: async () => KEYS, readGithub: async () => GITHUB, measure: (s) => readMeasured(ask, s), now: NOW, ...over });
const build = (d = {}, s = signals()) => buildHealthDetails(deps(d), s, buildHealthReport(s, NOW.toISOString()));

const COLUMNS = {
  jobs: ["name", "status", "note", "last_at", "last_good_at"],
  transfers: ["key", "label", "status", "note", "handled_by", "can_close", "open", "waiting", "oldest_waiting_min", "failed", "refused", "older", "last_good_at"],
  transfer_items: ["transfer", "what", "status", "reason", "at"],
  errors: ["kind", "place", "message", "count", "people", "last_at"],
  status_codes: ["name", "status", "seen_by", "count", "note", "last_at"],
  endpoints: ["endpoint", "status", "hits", "p50_ms", "p95_ms", "db_share"],
  backups: ["name", "status", "note", "last_at"],
  database: ["name", "status", "value", "note", "read_at"],
  services: ["name", "status", "value", "note", "last_at"],
  sign_ins: ["who", "kind", "count", "last_at"],
};

test("every list has the hub's own columns, and fits its limits", async () => {
  const { sections, time } = await build();
  assert.equal(time, NOW.toISOString());
  assert.deepEqual(Object.keys(sections).sort(), Object.keys(COLUMNS).sort());
  for (const [name, s] of Object.entries(sections)) {
    assert.ok(s.rows.length > 0, name);
    assert.ok(s.rows.length <= 100 && s.total >= s.rows.length, name);
    for (const row of s.rows) assert.deepEqual(Object.keys(row).sort(), [...COLUMNS[name]].sort(), name);
  }
  assert.ok(sections.transfers.rows.every((r) => r.can_close === false), "nothing of Hookka is closed from the hub");
});

test("no name, email, document number, amount or whole address leaves", async () => {
  const kv = kvOf();
  const all = JSON.stringify((await build({ kv })).sections);
  for (const secret of ["Invented", "example.com", "2612-001", "1,250", "203.0.113.77", "203.0.113.9", "ACME", "INV-1", "123456"]) assert.ok(!all.includes(secret), secret);
  assert.ok(!JSON.stringify([...kv.m]).includes("example.com") && !JSON.stringify([...kv.m]).includes("203.0.113.77"), "nor is it kept");
  assert.equal(shortAddress("2001:db8:1:2::5"), "2001:db8:1:*");
});

test("slow pages by part of the day, failed calls, stuck pages, freezes and slow SQL can all be read", async () => {
  const { errors, database, sign_ins } = (await build()).sections;
  const of = (kind) => errors.rows.find((r) => r.kind === kind);
  assert.deepEqual([of("Server error").count, of("Server error").place], [3, "GET /api/invoices/:id"], "two records are one place");
  assert.equal(of("Screen error").people, 2);
  assert.match(of("Call without an answer").message, /connection broke off, up to 30\.0 s/);
  assert.equal(of("Call without an answer").people, 1);
  assert.equal(of("Slow call").people, null, "nobody said who: not known, not nobody");
  assert.match(of("Page stuck").message, /up to 15\.0 s/);
  assert.match(of("Page froze").message, /a click or tap, after the answer from \/api\/mrp, code mrp-a1\.js, function sort, up to 4\.1 s/);
  assert.match(of("Slow page: morning").message, /1x in 7 openings, up to 5\.2 s\. Waited for \/api\/sales-orders\/:id/);
  const question = database.rows.find((r) => r.name.startsWith("Slow question"));
  assert.equal(question.status, "warning");
  assert.match(question.note, /5x in 24 hours, 900 ms on average\. all: SELECT a FROM t WHERE name = \? AND n > \?/);
  assert.match(sign_ins.summary, /^5 failed sign-ins/);
  assert.equal(sign_ins.rows.find((r) => r.who === "203.0.113.*").count, 5);
  assert.ok(sign_ins.rows.some((r) => r.who === "Account 1a2b3c4d") && sign_ins.rows.some((r) => r.who === "Account not known"));
});

test("what could not be read is not measured, never green", async () => {
  const fail = async () => { throw new Error("no"); };
  const s = signals({ emails: null, goodsLeft: null, dbSizeBytes: null, slowTimes: null, transferItems: undefined, endpoints: null, banner: { live: false, reason: "AE query failed" }, jobs: { mailIn: null, chatNotices: null, ledger: null, backup: null, push: null, sister: null } });
  const { sections } = await build({ readKeys: fail, readGithub: fail, measure: fail, db: dbOf(() => { throw new Error("no"); }) }, s);
  for (const [name, x] of Object.entries(sections)) assert.notEqual(x.status, "ok", name);
  for (const name of ["transfer_items", "errors", "services", "sign_ins", "backups"]) assert.equal(sections[name].status, "not_measured", name);
  // One question of five without an answer: the rest shows, and the list says what is missing.
  const part = await build({ measure: (t) => readMeasured(async (q) => { if (kindOf(q) === "fe_api") throw new Error("no"); return ask(q); }, t) });
  assert.equal(part.sections.errors.status, "not_measured");
  assert.match(part.sections.errors.summary, /Could not be read: slow and failed calls/);
  assert.ok(part.sections.errors.rows.length > 0);
});

test("the status codes, the whole endpoint table and the page speeds reach IT", async () => {
  const { sections } = await build();
  const codes = sections.status_codes;
  assert.equal(codes.rows.find((r) => r.name === "No answer (status 0)").status, "warning");
  assert.equal(codes.rows.find((r) => r.name === "HTTP 500" && r.seen_by === "The server").count, 2);
  assert.equal(codes.rows.find((r) => r.name === "HTTP 200").status, "ok");
  assert.equal(codes.status, "warning");
  assert.match(codes.summary, /^6 failed or unanswered calls in 24 hours, by status code$/);
  const table = sections.endpoints;
  assert.deepEqual(table.rows.map((r) => [r.endpoint, r.status]), [
    ["/api/internal/warm-lists (background job)", "ok"],
    ["/api/sales-orders", "warning"],
    ["/api/products", "ok"],
  ], "the whole table, slowest first, and nobody waits for a background job");
  assert.deepEqual([table.status, table.rows[1].db_share, table.rows[1].p50_ms], ["warning", "50%", 300]);
  const speed = sections.errors.rows.filter((r) => r.kind === "Page speed");
  assert.deepEqual(speed.map((r) => r.place), ["The page shows its content (LCP)", "The first thing on the screen (FCP)", "The server starts answering (TTFB)"]);
  assert.match(speed[0].message, /1\.2 s on average, up to 4\.6 s, in 280 measurements/);
  const hrms = sections.jobs.rows.find((r) => r.name === "Clock records to Houzs HRMS, every 30 minutes");
  assert.deepEqual([hrms.status, hrms.last_at], ["ok", "2027-01-02T03:40:00.000Z"]);
});

test("status codes and the endpoint table say when they were not read", async () => {
  const s = signals({ endpoints: null, banner: { live: true, inputs: { p50: 90, p95: 300, cacheHitRatio: 0.5, fiveXX: 0, feErrCount: 0 }, status: { tone: "green", detail: "" } } });
  const { sections } = await build({}, s);
  assert.equal(sections.endpoints.status, "not_measured");
  assert.equal(sections.status_codes.status, "warning", "the pages' status-0 calls still warn; the missing source never makes it green");
  assert.match(sections.status_codes.summary, /Could not be read: the server's answers/);
  const gone = await build({ measure: async () => null }, s);
  assert.equal(gone.sections.status_codes.status, "not_measured");
  assert.equal(gone.sections.status_codes.summary, "The status codes could not be read");
});

test("not set up is said as such", async () => {
  const s = signals({ banner: { live: false, reason: "Analytics Engine is not configured" }, slowTimes: null });
  const { sections } = await build({ readGithub: async () => ({ configured: false, runs: [] }), measure: async () => null }, s);
  assert.equal(sections.errors.status, "off");
  assert.equal(sections.backups.rows.find((r) => r.name === "Jobs on GitHub").status, "off");
  assert.equal(sections.transfers.rows.find((r) => r.key === "chat_sign_out").status, "off");
});

test("a slow database is left alone, failed sign-ins are read twice an hour, table sizes only at night", async () => {
  const busy = dbOf(signInRows);
  const d = await build({ db: busy }, signals({ db: { ok: true, latency_ms: 2500 } }));
  assert.equal(busy.asked.length, 0);
  assert.match(d.sections.sign_ins.summary, /database is busy/);
  assert.equal(d.sections.database.rows[0].status, "warning");

  const kv = kvOf();
  const day = dbOf(signInRows);
  await build({ db: day, kv });
  await build({ db: day, kv, now: new Date(NOW.getTime() + 5 * 60_000) });
  assert.equal(day.asked.length, 1);
  assert.ok(!day.asked.some((q) => q.includes("pg_class")), "not by day");

  const night = dbOf((sql) => (sql.includes("pg_class") ? { results: [{ name: "audit_events", bytes: 2 * 1024 ** 3 }] } : signInRows()));
  const at = await build({ db: night, kv: kvOf(), now: new Date("2027-01-01T19:00:00.000Z") });
  assert.equal(at.sections.database.rows.find((r) => r.name === "Large table: audit_events").value, "2.0 GB");
});

test("the details go after the report, with the same key, and their failure changes nothing", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const db = new DatabaseSync(":memory:");
  const d1 = { prepare: (sql) => { const s = (b) => ({ first: async () => db.prepare(sql).get(...b) ?? null, all: async () => ({ results: db.prepare(sql).all(...b) }), run: async () => db.prepare(sql).run(...b) }); return { ...s([]), bind: (...b) => s(b) }; } };
  const hubDeps = { db: d1, measureBanner: async () => signals().banner, measureEndpoints: async () => null, measureSlowTimes: async () => null, measureErrorPlaces: async () => [], now: NOW };
  const env = { IT_HUB_URL: "https://hub.example", IT_HUB_API_KEY: "k" };
  for (const answer of ["ok", "old hub", "throws"]) {
    const sent = [];
    globalThis.fetch = async (url, init) => {
      sent.push([String(url), init.headers.authorization, JSON.parse(init.body)]);
      if (String(url).endsWith("/health")) return new Response("{}", { status: 201 });
      if (answer === "throws") throw new Error("network");
      if (answer === "old hub") return new Response("", { status: 404 });
      return Response.json({ ok: true, requests: String(url).endsWith("/details") ? [{ id: 7, transfer: "email" }] : [] });
    };
    const r = await sendHealthToHub(env, { ...hubDeps, sendDetails: (target, s, report) => sendHealthDetails(target, deps(), s, report) });
    assert.deepEqual(r, { sent: true }, answer);
    assert.deepEqual(sent.map((x) => x[0]), ["https://hub.example/api/v1/sys/health", "https://hub.example/api/v1/sys/health/details", ...(answer === "ok" ? ["https://hub.example/api/v1/sys/health/details/results"] : [])]);
    assert.ok(sent.every((x) => x[1] === "Bearer k"));
    if (answer === "ok") assert.deepEqual([sent[2][2].results[0].id, sent[2][2].results[0].ok], [7, false]);
  }
  assert.deepEqual(await sendHealthToHub(env, { ...hubDeps, sendDetails: async () => { throw new Error("x"); } }), { sent: true });
  // A report the hub did not take is not followed by details.
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("", { status: 500 }); };
  assert.equal((await sendHealthToHub(env, { ...hubDeps, sendDetails: async () => { calls += 10; } })).sent, false);
  assert.equal(calls, 1);
  assert.deepEqual(refuseAll({}), []);
});
