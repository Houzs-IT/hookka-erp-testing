// A freeze of over 1 s explains itself: which of our build files and what started it,
// with no person, no element, no record id (src/lib/freeze-cause.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freezeCause, maskPath } from "../src/lib/freeze-cause.ts";
import { initFeRum, reportApiCall, _stopFeRumForTests } from "../src/lib/fe-rum.ts";
import feRum from "../src/api/routes/fe-rum.ts";

const ORIGIN = "https://erp.example";
const script = (invokerType, invoker, more = {}) => ({ invokerType, invoker, sourceURL: `${ORIGIN}/assets/production-Ab12.js`, sourceFunctionName: "Qe", sourceCharPosition: 77, duration: 4200, ...more });
const frame = (...scripts) => ({ startTime: 1000, duration: 4600, styleAndLayoutStart: 5300, scripts });
const cause = (f, waited = 0) => freezeCause(f, ORIGIN, waited);

test("only a freeze over 1 s is explained, and the wait at a message box is not part of it", () => {
  assert.equal(cause({ startTime: 0, duration: 1000, scripts: [] }), null);
  assert.equal(cause(frame(), 3700), null);
  assert.equal(cause(frame(), 600).value, 4000);
});

test("our file, function and position, and the drawing time", () => {
  assert.deepEqual(cause(frame(script("user-callback", "TimerHandler:setInterval"))), {
    value: 4600, by: "timer", file: "production-Ab12.js", fn: "Qe", at: 77, script: 4200, draw: 300,
  });
});

test("what started it, in the browser's own words for each kind", () => {
  const by = (type, invoker) => cause(frame(script(type, invoker))).by;
  assert.equal(by("event-listener", "DIV#root.onclick"), "click");
  assert.equal(by("event-listener", "INPUT#customer.oninput"), "typing");
  assert.equal(by("event-listener", "MessagePort.onmessage"), "screen-update");
  assert.equal(by("event-listener", "XMLHttpRequest.onload"), "response");
  assert.equal(by("resolve-promise", "Response.json.then"), "response");
  assert.equal(by("resolve-promise", "Window.fetch.then"), "response");
  assert.equal(by("resolve-promise", "Promise.then"), "promise");
  assert.equal(by("module-script", `${ORIGIN}/assets/index.js`), "page-load");
});

test("nothing that names a person, a record or a page element leaves the browser", () => {
  const out = JSON.stringify(cause(frame(
    script("event-listener", "BUTTON#row-SO-000123.onclick", { sourceURL: `${ORIGIN}/sales/SO-000123`, sourceFunctionName: "x" }),
    script("event-listener", "IMG[src=https://files.example/a.png].onload", { sourceURL: "chrome-extension://abc/content.js", duration: 100 }),
  )));
  assert.doesNotMatch(out, /SO-000123|row-|files\.example|extension/);
  assert.match(out, /"file":"","fn":""/, "script that is not one of our build files is not named");
  assert.equal(maskPath("/api/sales-orders/so-9f2/lines?q=Ali"), "/api/sales-orders/:id/lines");
  assert.equal(maskPath("/worker/scan"), "/worker/scan");
});

function browser(t, supported) {
  const sent = [];
  const observers = {};
  const keep = {};
  const put = (k, v) => { keep[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  put("window", { location: { pathname: "/production/PO-12", origin: ORIGIN }, addEventListener: () => {} });
  put("history", { pushState: () => {}, replaceState: () => {} });
  put("PerformanceObserver", supported && class { static supportedEntryTypes = supported; constructor(cb) { this.cb = cb; } observe({ type }) { observers[type] = (entries) => this.cb({ getEntries: () => entries }); } });
  put("fetch", async (_u, init) => { sent.push(...JSON.parse(init.body).events); return new Response("{}"); });
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => {
    _stopFeRumForTests();
    for (const [k, d] of Object.entries(keep)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  });
  initFeRum();
  const flush = async () => { t.mock.timers.tick(10_000); await Promise.resolve(); };
  return { sent, observers, flush };
}

test("the browser sends one freeze event, after the answer it followed, with no name", async (t) => {
  t.mock.method(performance, "now", () => 900);
  const b = browser(t, ["longtask", "long-animation-frame"]);
  reportApiCall({ endpoint: "/api/production-orders/PO-12", method: "GET", status: 200, duration: 80 });
  b.observers["long-animation-frame"]([frame(script("resolve-promise", "Response.json.then")), { startTime: 9000, duration: 400, scripts: [] }]);
  await b.flush();
  const got = b.sent.filter((e) => e.kind === "freeze");
  assert.equal(got.length, 1);
  assert.equal(got[0].route, "/production/:id");
  assert.equal(got[0].after, "/api/production-orders/:id");
  assert.equal("who" in got[0], false);
});

test("a browser without long-animation-frame stays as it was", (t) => {
  const b = browser(t, ["longtask"]);
  assert.equal(b.observers["long-animation-frame"], undefined);
  assert.ok(b.observers.longtask);
});

test("a browser without PerformanceObserver still opens the app", (t) => {
  assert.doesNotThrow(() => browser(t, undefined));
});

test("the open endpoint keeps only the known shapes, and no user", async () => {
  const points = [];
  const events = [
    { kind: "freeze", route: "/production/PO-12", by: "click", file: "production-Ab12.js", fn: "Qe", at: 77, value: 4600, script: 4200, draw: 300, after: "/api/x/PO-12" },
    { kind: "freeze", route: "/a", by: "free text", file: "Some Name", fn: "two words", value: 2000 },
    { kind: "freeze", route: "/a", by: "click", value: 900 },
  ];
  const res = await feRum.request("/event", { method: "POST", body: JSON.stringify({ events }) }, { ERP_METRICS: { writeDataPoint: (p) => points.push(p) } });
  assert.equal(res.status, 200);
  assert.deepEqual(points.map((p) => p.blobs), [
    ["fe_freeze", "/production/:id", "click", "production-Ab12.js", "", "Qe", "/api/x/:id", "77"],
    ["fe_freeze", "/a", "unknown", "", "", "", "", "0"],
  ]);
  assert.deepEqual(points[0].doubles, [4600, 4200, 300]);
});

test("System Health reads the causes with the speed figures, and IT Support gets them", () => {
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  assert.match(read("api/routes/admin-health.ts"), /blob1 = 'fe_freeze'[\s\S]*freezes: freezes \?\? \[\]/);
  assert.match(read("api/lib/health-details.ts"), /blob1 = 'fe_freeze'[\s\S]*kind: "Page froze"/);
});
