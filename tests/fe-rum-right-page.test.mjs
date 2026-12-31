import test from "node:test";
import assert from "node:assert/strict";
import { initFeRum, reportApiCall, reportApiStart, routeAt, _stopFeRumForTests } from "../src/lib/fe-rum.ts";

// A browser small enough to read: an address, a history, one observer per type.
function browser(t, path, document, boxes) {
  const sent = [];
  const observers = {};
  const listeners = {};
  const location = { pathname: path };
  const go = (_s, _t, url) => { location.pathname = String(url).split("?")[0]; };
  const keep = {};
  const put = (k, v) => { keep[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  put("window", { ...boxes, location, addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); } });
  put("history", { pushState: go, replaceState: go });
  if (document) put("document", document);
  put("requestAnimationFrame", () => 0);
  put("PerformanceObserver", class { constructor(cb) { this.cb = cb; } observe({ type }) { observers[type] = (entries) => this.cb({ getEntries: () => entries }); } });
  put("fetch", async (_u, init) => { sent.push(...JSON.parse(init.body).events); return new Response("{}"); });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => {
    _stopFeRumForTests();
    for (const [k, d] of Object.entries(keep)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  });
  initFeRum();
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  return { sent, observers, listeners, location, settle, tick: async (ms) => { await settle(); t.mock.timers.tick(ms); await settle(); } };
}
const later = async () => { const t = performance.now() + 5; while (performance.now() < t) await new Promise((r) => setImmediate(r)); };
const kinds = (sent, kind) => sent.filter((e) => e.kind === kind);

test("routeAt: the page open at that moment", () => {
  const log = [{ at: 0, route: "/a" }, { at: 100, route: "/b" }];
  assert.equal(routeAt(log, 99), "/a");
  assert.equal(routeAt(log, 100), "/b");
  assert.equal(routeAt([], 5), null);
});

test("a freeze that began before leaving is charged to the page that was open then", async (t) => {
  const b = browser(t, "/production");
  const during = performance.now();
  await new Promise((r) => setImmediate(r));
  history.pushState(null, "", "/settings");
  b.observers.longtask([{ startTime: during, duration: 900 }, { startTime: performance.now() + 1, duration: 60 }]);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "perf").map((e) => [e.route, e.value]), [["/production", 900], ["/settings", 60]]);
});

test("a page that got a fast answer is not reported as stuck", async (t) => {
  const b = browser(t, "/invoices");
  reportApiCall({ endpoint: "/api/invoices", method: "GET", status: 200, duration: 120 });
  await b.tick(20_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
  assert.deepEqual(kinds(b.sent, "api"), [], "and the fast call itself still stays out of the feed");
});

test("a refusal is an answer: a wrong password is not a stuck page; a broken server is", async (t) => {
  const b = browser(t, "/login");
  reportApiStart("/api/auth/login");
  reportApiCall({ endpoint: "/api/auth/login", method: "POST", status: 401, duration: 300 });
  await b.tick(20_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
  history.pushState(null, "", "/sales");
  await b.tick(1);
  reportApiStart("/api/sales-orders");
  reportApiCall({ endpoint: "/api/sales-orders", method: "GET", status: 500, duration: 300 });
  await b.tick(20_000);
  assert.deepEqual(kinds(b.sent, "stuck").map((e) => e.route), ["/sales"]);
});

test("a file the AI is reading is not a wait; one that failed is still told", async (t) => {
  const b = browser(t, "/sales");
  const endpoint = "/api/scan-queue/batch/sqb-1/work";
  reportApiCall({ endpoint, method: "POST", status: 200, duration: 41_000 });
  reportApiCall({ endpoint, method: "POST", status: 500, duration: 5_000 });
  reportApiCall({ endpoint: "/api/sales-orders", method: "GET", status: 200, duration: 4_000 });
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "api").map((e) => [e.endpoint, e.status]), [[endpoint, 500], ["/api/sales-orders", 200]]);
});

test("a filter written into the URL does not start the stuck clock again", async (t) => {
  const b = browser(t, "/invoices");
  reportApiCall({ endpoint: "/api/invoices", method: "GET", status: 200, duration: 120 });
  history.replaceState(null, "", "/invoices?status=SENT");
  await b.tick(20_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
});

test("a page that never gets an answer is still reported, with its own name", async (t) => {
  const b = browser(t, "/invoices");
  reportApiCall({ endpoint: "/api/invoices", method: "GET", status: 200, duration: 120 });
  history.pushState(null, "", "/sales");
  await b.settle();
  reportApiStart("/api/sales-orders");
  reportApiCall({ endpoint: "/api/sales-orders", method: "GET", status: 503, duration: 200 });
  await b.tick(15_000);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "stuck").map((e) => e.route), ["/sales"]);
});

test("the beacon's own answer does not count as data", async (t) => {
  const b = browser(t, "/invoices");
  reportApiStart("/api/invoices");
  reportApiCall({ endpoint: "/api/fe-rum/event", method: "POST", status: 200, duration: 50 });
  await b.tick(15_000);
  await b.tick(10_000);
  assert.equal(kinds(b.sent, "stuck").length, 1);
});

test("a sign-in page asks the server nothing and is not stuck (BUG-2026-12-26-205220)", async (t) => {
  const b = browser(t, "/worker/login");
  reportApiStart("/api/fe-rum/event");
  await b.tick(15_000);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
});

test("a page whose own code has not arrived is stuck, though it asked nothing", async (t) => {
  const b = browser(t, "/worker", { visibilityState: "visible", querySelector: (q) => (q === "[data-page-loading]" ? {} : null) });
  await b.tick(15_000);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "stuck").map((e) => e.route), ["/worker"]);
});

test("a locked phone is not stuck; back in front, its clock starts over", async (t) => {
  const document = { visibilityState: "visible", querySelector: () => null };
  const b = browser(t, "/worker/scan", document);
  const show = (state) => { document.visibilityState = state; for (const fn of b.listeners.visibilitychange) fn(); };
  reportApiStart("/api/worker/history");
  await b.tick(5_000);
  show("hidden");
  await b.tick(600_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
  show("visible");
  await b.tick(14_000);
  assert.deepEqual(kinds(b.sent, "stuck"), []);
  await b.tick(1_000);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "stuck").map((e) => e.route), ["/worker/scan"]);
});

test("only the time somebody looked at the page is a wait, and an answer that never came says why", async (t) => {
  const document = { visibilityState: "visible", querySelector: () => null };
  const b = browser(t, "/worker/scan", document);
  let clock = 100_000;
  t.mock.method(performance, "now", () => clock);
  const show = (state) => { document.visibilityState = state; for (const fn of b.listeners.visibilitychange) fn(); };
  const call = (endpoint, ms, status, why) => reportApiCall({ endpoint, method: "GET", status, duration: ms, ...(why ? { why } : {}) });
  call("/a", 5_000, 200);
  call("/b", 30_000, 0, "late");
  call("/c", 900, 0, "broken"); // fails at once: told, however short
  call("/d", 900, 0, "left"); // the page asked again or was left: nothing lost
  call("/e", 6_000, 0, "left"); // but six seconds were waited
  show("hidden");
  clock += 9_000;
  call("/f", 10_000, 0, "broken"); // the phone was locked one second after asking
  call("/g", 14_000, 200); // locked after five seconds
  show("visible");
  clock += 4_000;
  call("/h", 4_000, 200); // asked after it was opened again
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "api").map((e) => [e.endpoint, e.value, e.why ?? ""]), [["/a", 5000, ""], ["/b", 30000, "late"], ["/c", 900, "broken"], ["/e", 6000, "left"], ["/g", 5000, ""], ["/h", 4000, ""]]);
});

test("every request the page sends is announced, and every loading page is marked", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  assert.match(read("lib/api-client.ts"), /reportApiStart\(pathOf\(url\)\)/);
  assert.equal(read("router.tsx").match(/data-page-loading/g).length, 2);
  assert.match(read("components/layout/route-loading.tsx"), /data-page-loading/);
  assert.match(read("pages/m/MobileLayout.tsx"), /data-page-loading/);
});

test("an open print window is not a freeze; a real one before or after it is", async (t) => {
  const b = browser(t, "/production/packing");
  const at = performance.now();
  await later();
  b.listeners.beforeprint[0]();
  const during = performance.now();
  await later();
  b.listeners.afterprint[0]();
  await later();
  b.observers.longtask([{ startTime: at, duration: 1 }, { startTime: during, duration: 24_000 }, { startTime: performance.now(), duration: 300 }]);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "perf").map((e) => e.value), [1, 300]);
});

test("the wait at a message box is not a freeze; the work around it still is", async (t) => {
  let clock = 1_000;
  t.mock.method(performance, "now", () => clock);
  const wait = (ms, answer) => () => { clock += ms; return answer; };
  const b = browser(t, "/purchase-returns", undefined, { alert: wait(1_400), confirm: wait(2_000, true), prompt: wait(900, "x") });
  window.alert("saved");
  assert.equal(window.confirm("sure?"), true, "the answer still reaches the caller");
  clock += 300; // real work after the answer
  assert.equal(window.prompt("why?"), "x");
  b.observers.longtask([
    { startTime: 995, duration: 1_410 }, // the alert and 10 ms around it
    { startTime: 2_400, duration: 2_300 }, // the confirm, then 300 ms of work
    { startTime: 6_000, duration: 120 }, // nothing to do with a box
  ]);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "perf").map((e) => e.value), [300, 120]);
});
