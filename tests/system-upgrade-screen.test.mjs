// The maintenance switch on the screen (docs/MAINTENANCE-SWITCH.md): when the cover comes and goes, who is told ahead,
// and what happens to the questions a page asks meanwhile.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const store = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; }, clear: () => m.clear() };
};
globalThis.localStorage = store();
globalThis.sessionStorage = store();
globalThis.document = { cookie: "", visibilityState: "visible", addEventListener() {}, querySelector: () => null };
const location = { origin: "https://erp.example.test", protocol: "https:", pathname: "/dashboard", search: "", href: "https://erp.example.test/dashboard" };
globalThis.window = Object.assign(globalThis, { location, dispatchEvent: () => true, addEventListener() {} });

let server = async () => Response.json({});
const sent = [];
globalThis.fetch = (input, init) => { sent.push(String(input)); return server(String(input), init); };
await import("../src/lib/api-client.ts");
const state = await import("../src/components/system-upgrade/state.ts");
const { upgradeNotice, noticeSeen } = await import("../src/components/system-upgrade/notice.ts");
const words = await import("../src/components/system-upgrade/words.ts");
const { hasLoadFailures } = await import("../src/lib/load-failures.ts");

const MIN = 60_000;
const T = Date.UTC(2027, 0, 9, 14, 0); // Sat 9 Jan, 10:00 pm in Malaysia
const iso = (ms) => new Date(ms).toISOString();
const said = (raw, askedAt) => state.readAnswer({ now: iso(askedAt), changedAt: 1, ...raw }, askedAt);
const soon = (askedAt) => said({ state: "soon", startsAt: iso(T), serverClosesAt: iso(T + 90_000) }, askedAt);
const refusal = () => Response.json({ success: false, error: "The system is under maintenance.", code: "SYSTEM_UPGRADE" }, { status: 503, headers: { "X-System-Upgrade": "closed" } });
const wait = (ms = 5) => new Promise((go) => setTimeout(go, ms));

beforeEach(() => {
  state.resetUpgradeState();
  localStorage.clear();
  location.pathname = "/dashboard";
  sent.length = 0;
  server = async () => Response.json({});
});

test("the cover comes at the announced time and goes only when the system says open", () => {
  assert.equal(state.upgradeScreen(undefined, T), "none");
  assert.equal(state.upgradeScreen(soon(T - MIN), T - MIN), "soon");
  assert.equal(state.upgradeScreen(soon(T - MIN), T), "covered");
  assert.equal(state.upgradeScreen(said({ state: "closed" }, T + 2 * MIN), T + 2 * MIN), "covered");
  assert.equal(state.upgradeScreen(said({ state: "open", changedAt: 2 }, T + 60 * MIN), T + 60 * MIN), "reopened");
  assert.equal(state.upgradeScreen(said({ state: "open", changedAt: 2 }, T + 60 * MIN), T + 61 * MIN), "none");
});

test("a tester sees the system with a line that says so", () => {
  assert.equal(state.upgradeScreen(said({ state: "closed", tester: true }, T), T), "testing");
});

test("a customer's survey and a guest's room booking are not covered by the time alone", () => {
  for (const path of ["/s/abc", "/book/abc"]) {
    location.pathname = path;
    assert.equal(state.upgradeScreen(said({ state: "closed" }, T), T), "none", path);
  }
  location.pathname = "/s/abc";
  state.saveWasRefused(false);
  assert.equal(state.upgradeScreen(said({ state: "closed" }, T), T), "covered");
});

test("days ahead: only somebody signed in is told, until they press OK, and again in the last hour", () => {
  const ahead = T - 30 * 60 * MIN;
  const answer = said({ state: "open", planned: { startsAt: iso(T), expectedEndAt: iso(T + 180 * MIN) } }, ahead);
  assert.equal(upgradeNotice(answer, ahead), null, "nobody is signed in");
  location.pathname = "/worker";
  localStorage.setItem("hookka.worker.token", "t");
  const notice = upgradeNotice(answer, ahead);
  assert.equal(words.plannedOn(notice.startsAt, notice.endsAt), "Maintenance on Sat 9 Jan, 10:00 pm to 1:00 am.");
  noticeSeen(notice, ahead);
  assert.equal(upgradeNotice(answer, ahead + MIN), null);
  const tonight = T - 5 * 60 * MIN;
  noticeSeen(notice, tonight);
  assert.equal(upgradeNotice(answer, tonight + MIN), null);
  assert.ok(upgradeNotice(answer, T - 50 * MIN), "the last hour says it once more");
  location.pathname = "/worker/login";
  assert.equal(upgradeNotice(answer, T - 50 * MIN), null);
  location.pathname = "/s/abc";
  assert.equal(upgradeNotice(answer, T - 50 * MIN), null);
});

test("a read refused under maintenance waits for the opening and then has its answer, without an error on the page", async () => {
  let closed = true;
  server = async (url) => {
    if (url === "/api/system-upgrade") return Response.json({ state: closed ? "closed" : "open", changedAt: closed ? 1 : 2, now: iso(Date.now()) });
    return closed ? refusal() : Response.json({ data: [1] });
  };
  let got = null;
  const asking = fetch("/api/sales-orders").then(async (r) => { got = await r.json(); });
  await wait(20);
  assert.equal(got, null);
  assert.equal(state.upgradeScreen(state.upgradeAnswer(), Date.now()), "covered");
  assert.equal(hasLoadFailures(), false);
  assert.equal(sent.filter((u) => u === "/api/sales-orders").length, 1, "asked again while closed");
  closed = false;
  await state.askUpgrade(true);
  assert.equal(state.upgradeScreen(state.upgradeAnswer(), Date.now()), "reopened");
  await asking;
  assert.deepEqual(got, { data: [1] });
});

test("an old \"open\" from a server that has not heard yet does not lift the cover", async () => {
  let now = { state: "closed", changedAt: 5 };
  server = async () => Response.json({ ...now, now: iso(Date.now()) });
  const screen = async () => { await state.askUpgrade(true); return state.upgradeScreen(state.upgradeAnswer(), Date.now()); };
  assert.equal(await screen(), "covered");
  now = { state: "open", changedAt: 4 };
  assert.equal(await screen(), "covered");
  now = { state: "open", changedAt: null };
  assert.equal(await screen(), "reopened", "forced open counts at once");
  now = { state: "closed", changedAt: 6 };
  assert.equal(await screen(), "covered");
  now = { state: "open", changedAt: 7 };
  assert.equal(await screen(), "reopened");
});

test("while servers still disagree about an opening, a refused read is not asked again at once", async () => {
  let refusing = true;
  server = async (url) => (url === "/api/system-upgrade" ? Response.json({ state: "open", changedAt: 9, now: iso(Date.now()) }) : refusing ? refusal() : Response.json({ data: [1] }));
  state.upgradeScreen(said({ state: "closed", changedAt: 8 }, Date.now()), Date.now());
  const stop = state.watchUpgrade(() => queueMicrotask(() => state.upgradeScreen(state.upgradeAnswer(), Date.now())));
  const asking = fetch("/api/x");
  await wait(300);
  const asked = sent.filter((u) => u === "/api/x").length;
  refusing = false;
  assert.deepEqual(await (await asking).json(), { data: [1] });
  stop();
  assert.ok(asked <= 2, `asked ${asked} times in 300 ms`);
});

test("a page that leaves stops waiting for its answer", async () => {
  server = async (url) => (url === "/api/system-upgrade" ? Response.json({ state: "closed", changedAt: 1, now: iso(Date.now()) }) : refusal());
  const gone = new AbortController();
  const asking = fetch("/api/x", { signal: gone.signal });
  await wait();
  gone.abort();
  await assert.rejects(asking, { name: "AbortError" });
});

test("a refused save is answered at once, sent once, and the cover says it was not accepted", async () => {
  server = async (url) => (url === "/api/system-upgrade" ? Response.json({ state: "closed", changedAt: 1, now: iso(Date.now()) }) : refusal());
  const res = await fetch("/api/sales-orders", { method: "POST", body: "{}" });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /under maintenance/);
  assert.equal(sent.filter((u) => u === "/api/sales-orders").length, 1);
  assert.equal(state.pressRefused(), true);
});

test("a signal the app sends on its own is nobody's press", async () => {
  server = async () => refusal();
  await fetch("/api/presence", { method: "POST", body: "{}" });
  assert.equal(state.pressRefused(), false);
});

test("the words are English, with times as people say them", () => {
  assert.equal(words.clockTime(T, T), "10:00 pm");
  assert.equal(words.clockTime(T + 3 * 60 * MIN, T), "Sun 10 Jan, 1:00 am");
  assert.equal(words.cancelledOn(T), "Maintenance on Sat 9 Jan is cancelled.");
  assert.doesNotMatch(readFileSync("src/components/system-upgrade/words.ts", "utf8"), /[\u4e00-\u9fff]/);
});

test("it starts before the router and needs nothing an old phone lacks", () => {
  const main = readFileSync("src/main.tsx", "utf8");
  assert.ok(main.indexOf("system-upgrade/start") < main.indexOf("./router"));
  assert.doesNotMatch(readFileSync("src/components/system-upgrade/system-upgrade.css", "utf8"), /:has\(|\binset:/);
  assert.doesNotMatch(readFileSync("src/components/system-upgrade/SystemUpgrade.tsx", "utf8"), /showModal/);
});
