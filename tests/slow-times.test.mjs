// "When is it slow" on System Health: a day's waits sorted into the parts of the working day (Malaysia time), with the
// pages under the names people know, and the same figures in the report to the IT Hub.
import test from "node:test";
import assert from "node:assert/strict";
import { dayLimitsUtc, pageName, partsOfDay, slowTimes } from "../src/lib/slow-times.ts";
import { titleForPath } from "../src/lib/route-titles.ts";
import { readSlowTimes } from "../src/api/lib/slow-times-read.ts";
import { buildHealthReport } from "../src/api/lib/health-hub.ts";

const SHIFT = { startMin: 480, endMin: 1080 };
// 27 December in Malaysia starts at 16:00 on the 26th, UTC.
const utc = (myt) => new Date(Date.parse(`2026-12-27T${myt}:00Z`) - 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
const slow = (myt, route, who, extra = {}) => ({ at: utc(myt), blank: false, route, who, endpoint: "/api/worker/today", n: 1, worstMs: 4000, ...extra });
const part = (t, key) => t.parts.find((p) => p.key === key);

test("a day is cut around the shift, and the night runs over midnight", () => {
  assert.deepEqual(partsOfDay(480, 1080).map((p) => [p.key, p.from, p.to]), [
    ["start", 450, 540], ["morning", 540, 780], ["afternoon", 780, 1050], ["end", 1050, 1140], ["night", 1140, 450],
  ]);
  assert.equal(partsOfDay(510, 1050)[0].from, 480, "another shift moves the cuts");
  assert.deepEqual(partsOfDay(1200, 300), partsOfDay(480, 1080), "a shift that makes no sense falls back to the usual one");
  assert.deepEqual(dayLimitsUtc("2026-12-27"), { from: "2026-12-26 16:00:00", to: "2026-12-27 16:00:00" });
});

test("a wait is counted in the part of the day it happened, Malaysia time", () => {
  const t = slowTimes("2026-12-27", [slow("07:45", "/worker/scan", "worker:A"), slow("09:00", "/worker/scan", "worker:A"), slow("17:30", "/sales", "u1"), slow("02:10", "/sales", "u1"), slow("23:50", "/sales", "u2")],
    [{ at: utc("07:45"), route: "/worker/scan", n: 12 }, { at: utc("08:45"), route: "/worker", n: 3 }, { at: utc("12:45"), route: "/sales", n: 5 }], SHIFT);
  assert.deepEqual(t.parts.map((p) => [p.key, p.waits, p.opens]), [["start", 1, 15], ["morning", 1, 5], ["afternoon", 0, 0], ["end", 1, 0], ["night", 2, 0]]);
  assert.equal(part(t, "start").hours, "07:30 – 09:00");
  assert.equal(part(t, "night").hours, "Before 07:30 and after 19:00", "one calendar day holds the end of one night and the start of the next");
  assert.equal(part(t, "start").pages[0].opens, 12);
  assert.deepEqual(part(t, "morning").pages.map((p) => p.name), ["Worker app · Scan"], "a page nobody waited on is not listed");
});

test("one wait that lasts over the minute is one wait; two people waiting are two", () => {
  const t = slowTimes("2026-12-27", [
    slow("08:00", "/worker", "worker:A"), slow("08:01", "/worker", "worker:A", { blank: true, endpoint: "", worstMs: 15000 }),
    slow("08:01", "/worker", "worker:A", { endpoint: "/api/worker/history", worstMs: 18700 }),
    slow("08:20", "/worker", "worker:A"), slow("08:01", "/worker", "worker:B"),
  ], [], SHIFT);
  const [home] = part(t, "start").pages;
  assert.deepEqual({ ...home, requests: [] }, { name: "Worker app · Home", waits: 3, blank: 1, lost: 0, broken: 0, people: 2, worstMs: 18700, opens: 0, requests: [] });
  assert.equal(home.requests[0].path, "/api/worker/today", "the request that was slow most often");
});

test("phones that did not say whose they are: one page asking three things at once is one wait, not three", () => {
  const t = slowTimes("2026-12-27", [
    slow("08:00", "/worker", "", { endpoint: "/api/worker/today", n: 4 }), slow("08:00", "/worker", "", { endpoint: "/api/worker/history", n: 2 }), slow("08:01", "/worker", "", { n: 1 }),
  ], [], SHIFT);
  assert.equal(part(t, "start").pages[0].waits, 5);
  assert.equal(part(t, "start").pages[0].people, 0);
});

test("what runs behind the page is not a wait; the same page waiting for its own list is", () => {
  const row = { at: "2026-12-28 02:00:00", blank: false, route: "/delivery", who: "u1", n: 1, worstMs: 37000 };
  const day = (endpoints) => slowTimes("2026-12-28", endpoints.map((endpoint) => ({ ...row, endpoint })), [], { startMin: 480, endMin: 1080 });
  const waits = (t) => t.parts.reduce((n, p) => n + p.waits, 0);
  assert.equal(waits(day(["/api/shell/badges", "/api/scan-queue/batch/sqb-1/work"])), 0);
  const t = day(["/api/shell/badges", "/api/delivery-orders"]);
  assert.equal(waits(t), 1);
  assert.deepEqual(t.parts.find((p) => p.waits).pages[0].requests, [{ path: "/api/delivery-orders", n: 1 }]);
  assert.equal(waits(day(["/api/scan-queue/batch/sqb-1"])), 1);
});

test("pages carry the names in the menu, and no code or record id", () => {
  assert.equal(pageName("/production/fab-cut"), "Production · Fab Cut");
  assert.equal(pageName("/production/foam?x=1"), "Production · Foam Bonding");
  assert.equal(pageName("/m/sales"), "Sales Orders (phone)");
  assert.equal(pageName("/m"), "Home (phone)");
  assert.equal(pageName("/worker/pay"), "Worker app · My Pay");
  assert.equal(pageName("/dashboard-experimental"), pageName("/dashboard"));
  assert.equal(titleForPath("/production/pord-6f21"), "Production Order");
  assert.equal(titleForPath("/products/prod-6f21/bom"), "Product BOM");
  const t = slowTimes("2026-12-27", [slow("10:00", "/sales/so-1", "u1"), slow("10:30", "/sales/so-2", "u1")], [], SHIFT);
  assert.deepEqual(part(t, "morning").pages.map((p) => [p.name, p.waits]), [["Sales Order", 2]], "two orders are one page");
});

const ANSWERS = {
  waits: { data: [{ bucket: utc("08:00"), kind: "fe_stuck", route: "/worker/scan", endpoint: "", who: "worker:A", n: "1", worst: 15001 }] },
  opens: { data: [{ bucket: utc("08:00"), route: "/worker/scan", n: "40" }] },
};
const noRules = { prepare: () => { throw new Error("no database"); } };

test("only answers slower than 3 seconds and empty pages are asked for, for that Malaysian day", async () => {
  const asked = [];
  const t = await readSlowTimes(async (sql) => (asked.push(sql), sql.includes("fe_stuck") ? ANSWERS.waits : ANSWERS.opens), noRules, "2026-12-27");
  assert.equal(asked.length, 2);
  for (const sql of asked) assert.match(sql, /timestamp >= toDateTime\('2026-12-26 16:00:00'\) AND timestamp < toDateTime\('2026-12-27 16:00:00'\)/);
  assert.match(asked.find((s) => s.includes("fe_stuck")), /blob1 = 'fe_stuck' OR \(blob1 = 'fe_api' AND double1 >= 3000\)/);
  assert.deepEqual([part(t, "start").waits, part(t, "start").opens, part(t, "start").pages[0].blank], [1, 40, 1]);
  await assert.rejects(readSlowTimes(async () => ({}), noRules, "2026-12-27') OR 1=1 --"), "a day that is not a date never reaches the query");
});

test("the report to the IT Hub says when and where, and warns only when it is a pattern", () => {
  const signals = (slowNow) => ({
    db: { ok: true, latency_ms: 5 }, emails: null, history: null, scans: null, dbSizeBytes: null, banner: null, endpoints: null, problems: [], slowTimes: slowNow,
  });
  const check = (s) => buildHealthReport(signals(s), "2026-12-27T04:00:00.000Z").checks.find((c) => c.key === "slow_times");
  const day = (n, opens) => slowTimes("2026-12-27", Array.from({ length: n }, (_, i) => slow(`08:${String(i).padStart(2, "0")}`, "/worker/scan", `worker:${i}`)), [{ at: utc("08:00"), route: "/worker/scan", n: opens }], SHIFT);
  assert.equal(check(null), undefined, "not measured is not reported as fine");
  assert.equal(check(day(0, 50)).status, "ok");
  assert.equal(check(day(5, 50)).status, "ok", "five waits are not a pattern");
  assert.equal(check(day(30, 5000)).status, "ok", "thirty of five thousand is not one either");
  const bad = check(day(30, 200));
  assert.equal(bad.status, "warning");
  assert.equal(bad.value, "30 waits, 200 pages opened");
  assert.match(bad.summary, /Worst: start of work, Worker app · Scan\./);
  assert.equal(bad.detail, "Start of work 30 of 200: Worker app · Scan 30x up to 4.0 s");
});

test("a slow answer on a worker's phone says whose phone it was, in the beacon and in the measurement", async (t) => {
  const { reportApiCall, initFeRum, _stopFeRumForTests } = await import("../src/lib/fe-rum.ts");
  const { default: sink } = await import("../src/api/routes/fe-rum.ts");
  const keep = Object.fromEntries(["window", "history", "localStorage", "fetch", "PerformanceObserver", "requestAnimationFrame"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const put = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  let sent;
  put("window", { location: { pathname: "/worker/scan" }, addEventListener: () => {} });
  put("history", { pushState: () => {}, replaceState: () => {} });
  put("localStorage", { getItem: (k) => (k === "hookka.worker.me" ? '{"name":"Aung"}' : null) });
  put("requestAnimationFrame", () => 0);
  put("PerformanceObserver", class { observe() {} });
  put("fetch", async (_u, init) => ((sent = init.body), new Response("{}")));
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => {
    _stopFeRumForTests();
    for (const [k, d] of Object.entries(keep)) if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k];
  });
  initFeRum();
  reportApiCall({ endpoint: "/api/worker/today", method: "GET", status: 200, duration: 5200 });
  t.mock.timers.tick(10_000);
  const points = [];
  const env = { ERP_METRICS: { writeDataPoint: (p) => points.push(p) } };
  const post = (body) => sink.request("/event", { method: "POST", headers: { "content-type": "application/json" }, body }, env);
  assert.equal((await post(sent)).status, 200);
  assert.deepEqual(points[0].blobs, ["fe_api", "/worker/scan", "/api/worker/today", "GET", "worker:Aung", "200", ""]);
  assert.deepEqual(points[0].doubles, [5200]);
});

test("waits in which no answer ever came are told apart from slow answers", async () => {
  const lost = (at, who, extra = {}) => slow(at, "/worker", who, { lost: true, ...extra });
  const t = slowTimes("2026-12-27", [
    lost("08:00", "worker:A"), slow("08:01", "/worker", "worker:A"), // one wait over two minutes, an answer missing in it
    slow("08:10", "/worker", "worker:A"), // an answer, only slow
    slow("08:20", "/worker", "worker:B"), lost("08:21", "worker:B"),
    lost("08:30", "", { n: 2 }), lost("08:30", "", { endpoint: "/api/worker/history" }), // two phones without a name
  ], [], SHIFT);
  const part = t.parts.find((p) => p.key === "start");
  assert.deepEqual([part.waits, part.lost, part.broken, part.pages[0].lost], [5, 4, 0, 4]);

  const rows = [{ bucket: utc("08:00"), kind: "fe_api", route: "/worker", endpoint: "/api/worker/today", who: "worker:A", status: "0", why: "broken", n: "1", worst: 12000 },
    { bucket: utc("08:30"), kind: "fe_api", route: "/worker", endpoint: "/api/worker/today", who: "worker:A", status: "0", why: "late", n: "1", worst: 30000 },
    { bucket: utc("08:40"), kind: "fe_api", route: "/worker", endpoint: "/api/worker/today", who: "worker:A", status: "0", why: "left", n: "1", worst: 5000 },
    { bucket: utc("09:30"), kind: "fe_api", route: "/worker", endpoint: "/api/worker/today", who: "worker:A", status: "200", n: "1", worst: 4000 }];
  const day = await readSlowTimes(async (sql) => ({ data: /fe_stuck/.test(sql) ? rows : [] }), { prepare: () => ({ all: () => Promise.reject(new Error("x")), bind() { return this; } }) }, "2026-12-27");
  assert.deepEqual(day.parts.map((p) => [p.waits, p.lost, p.broken]).slice(0, 2), [[3, 2, 1], [1, 0, 0]]);
});
