import test from "node:test";
import assert from "node:assert/strict";
import { initFeRum, reportApiCall, routeAt, _stopFeRumForTests } from "../src/lib/fe-rum.ts";

// A browser small enough to read: an address, a history, one observer per type.
function browser(t, path) {
  const sent = [];
  const observers = {};
  const listeners = {};
  const location = { pathname: path };
  const go = (_s, _t, url) => { location.pathname = String(url).split("?")[0]; };
  const keep = {};
  const put = (k, v) => { keep[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  put("window", { location, addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); } });
  put("history", { pushState: go, replaceState: go });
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
  reportApiCall({ endpoint: "/api/sales-orders", method: "GET", status: 503, duration: 200 });
  await b.tick(15_000);
  await b.tick(10_000);
  assert.deepEqual(kinds(b.sent, "stuck").map((e) => e.route), ["/sales"]);
});

test("the beacon's own answer does not count as data", async (t) => {
  const b = browser(t, "/invoices");
  reportApiCall({ endpoint: "/api/fe-rum/event", method: "POST", status: 200, duration: 50 });
  await b.tick(15_000);
  await b.tick(10_000);
  assert.equal(kinds(b.sent, "stuck").length, 1);
});
