// The maintenance switch, server side (docs/MAINTENANCE-SWITCH.md): off it changes nothing; on it refuses what we do and
// keeps what others send us, and gives it back after the opening in the order it came.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { listKv } from "./_upgrade-kv.mjs";

const { systemUpgradeGate, afterTick, UPGRADE_MESSAGE } = await import("../src/api/lib/system-upgrade-gate.ts");
const { forgetUpgradeState, upgradeCode } = await import("../src/api/lib/system-upgrade.ts");
const { failedItems, heldCounts, refusedClockIns, settleFailed } = await import("../src/api/lib/system-upgrade-held.ts");
const { sessionRowKey } = await import("../src/api/lib/session-token-hash.ts");

const SITE = "https://erp.hookka.com";
const MIN = 60_000;
const SECRET = "cron-secret-of-the-test";
const MAIL = "mail-secret-of-the-test";
const HUB = "hub-secret-of-the-test!";
const PUSH = "push-secret-of-the-test";
const SURVEY = `/api/public/survey/${"ab".repeat(32)}`;

const realFetch = globalThis.fetch;
const realNow = Date.now;
let shift, hub, asked, selfCalls, env, onSelf;

const iso = (ms) => new Date(ms).toISOString();
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
/** A maintenance that began `ago` milliseconds ago. */
const closed = (ago, more = {}) => ({
  changedAt: 1000, on: true, windowId: "w1", startsAt: iso(Date.now() - ago), serverClosesAt: iso(Date.now() - ago + 90_000),
  expectedEndAt: iso(Date.now() + 60 * MIN), note: { en: "Moving house.", zh: "" }, testerHash: null, ...more,
});
const OPEN = { changedAt: 2000, on: false };

beforeEach(() => {
  shift = 0;
  asked = 0;
  selfCalls = [];
  hub = OPEN;
  onSelf = async () => Response.json({ ok: true });
  Date.now = () => realNow() + shift;
  forgetUpgradeState();
  env = {
    SESSION_CACHE: listKv(), SYSTEM_UPGRADE_CODE: "HK",
    SYSTEM_UPGRADE_HOLD_KEYS: `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`,
    CRON_SECRET: SECRET, MAIL_INBOUND_SECRET: MAIL, IT_HUB_WEBHOOK_SECRET: HUB, PUSH_CRON_SECRET: PUSH,
  };
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://support.houzscentury.com/")) {
      asked += 1;
      if (hub === "down") throw new TypeError("fetch failed");
      if (hub === "slow") return new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)));
      return Response.json({ v: 1, systems: { HK: hub } });
    }
    selfCalls.push({ path: new URL(url).pathname, secret: input.headers.get("x-cron-secret"), body: await input.clone().text() });
    return onSelf(input);
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

const req = (path, { method = "GET", headers = {}, body } = {}) =>
  new Request(SITE + path, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
let background = [];
const gate = (request, askApp = async () => Response.json({ success: true })) =>
  systemUpgradeGate({ request, env, keepAlive: (w) => background.push(w), askApp });
const settled = async () => { const b = background; background = []; await Promise.all(b); };
const post = (path, body = {}, headers = {}) => req(path, { method: "POST", body, headers: { "Content-Type": "application/json", ...headers } });
/** The next question to the hub is due, whatever was learnt before. */
const later = async (ms = 16_000) => { shift += ms; await settled(); };
const tick = (answered = Response.json({ ok: true }), askApp) => afterTick(post("/api/internal/process-email-outbox"), env, answered, askApp);

test("without its settings the gate is off and asks nobody", async () => {
  env = {};
  assert.equal(await gate(req("/api/sales-orders")), null);
  assert.equal(await gate(post("/api/sales-orders")), null);
  assert.equal(asked, 0);
  const said = await (await gate(req("/api/system-upgrade?detail=1"))).json();
  assert.equal(said.covered, false);
  assert.equal(said.ready, false);
});

test("the live site is HK, the test site and a developer's computer are HK-TEST", () => {
  const of = (host) => upgradeCode(env, `https://${host}/api/x`);
  assert.equal(of("erp.hookka.com"), "HK");
  assert.equal(of("hookka-erp-testing.pages.dev"), "HK");
  assert.equal(of("staging.hookka-erp-testing.pages.dev"), "HK-TEST");
  assert.equal(of("localhost:8788"), "HK-TEST");
});

test("open: everything passes, and after the first question a read never waits for the hub", async () => {
  assert.equal(await gate(req("/api/sales-orders")), null);
  assert.equal(await gate(post("/api/sales-orders")), null);
  await later(10 * MIN);
  hub = "slow";
  const t0 = performance.now();
  assert.equal(await gate(req("/api/sales-orders")), null);
  assert.ok(performance.now() - t0 < 100, "the read waited");
  await settled();
});

test("the hub does not answer: the system stays open, and saves wait for it once in 90 seconds", async () => {
  hub = "down";
  assert.equal(await gate(post("/api/sales-orders")), null);
  const first = asked;
  hub = "slow";
  await later(30_000);
  const t0 = performance.now();
  assert.equal(await gate(post("/api/sales-orders")), null);
  assert.ok(performance.now() - t0 < 100, "the save waited although the hub was asked 30 seconds ago");
  assert.ok(asked >= first);
  await settled();
});

test("a save asks the hub first when the last answer is older than 90 seconds", async () => {
  assert.equal(await gate(req("/api/sales-orders")), null);
  await later(91_000);
  hub = closed(5 * MIN, { changedAt: 3000 });
  assert.equal((await gate(post("/api/sales-orders"))).status, 503);
});

test("closed: reads and saves are refused in plain words, the health and database addresses stay open", async () => {
  hub = closed(2 * MIN);
  const res = await gate(post("/api/sales-orders", { a: 1 }));
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("X-System-Upgrade"), "closed");
  assert.equal(res.headers.get("Retry-After"), "60");
  assert.match(res.headers.get("Cache-Control"), /no-store/);
  const said = await res.json();
  assert.equal(said.code, "SYSTEM_UPGRADE");
  assert.equal(said.error, UPGRADE_MESSAGE);
  assert.equal(said.success, false);
  for (const path of ["/api/sales-orders", "/api/worker/today", "/api/public/track/x", "/api/mcp"]) assert.equal((await gate(req(path))).status, 503, path);
  for (const path of ["/api/health", "/api/pg-ping", "/api/public/meetings/abc", "/api/v1/public/meetings/abc"]) assert.equal(await gate(req(path)), null, path);
  assert.equal(await gate(post("/api/public/meetings/abc/book")), null);
  assert.equal(await gate(req("/api/sales-orders", { method: "OPTIONS" })), null);
  assert.match(await (await gate(req("/api/files/x", { headers: { Accept: "text/html" } }))).text(), /Under maintenance/);
});

test("the server refuses only 90 seconds after the screens are covered", async () => {
  hub = closed(30_000);
  assert.equal(await gate(post("/api/sales-orders")), null);
  const said = await (await gate(req("/api/system-upgrade"))).json();
  assert.equal(said.state, "soon");
  assert.equal(said.note.en, "Moving house.");
  await later(70_000);
  assert.equal((await gate(post("/api/sales-orders"))).status, 503);
});

test("a closing that the hub did not confirm in the last 5 minutes before it does not close", async () => {
  hub = closed(-10 * MIN);
  await gate(req("/api/system-upgrade"));
  hub = "down";
  await later(20 * MIN);
  assert.equal(await gate(post("/api/sales-orders")), null);
});

test("closed and the hub goes away: still closed, also in a new server that only has the saved copy", async () => {
  hub = closed(5 * MIN);
  assert.equal((await gate(req("/api/x"))).status, 503);
  await settled();
  hub = "down";
  forgetUpgradeState();
  assert.equal((await gate(req("/api/x"))).status, 503);
});

test("days ahead: the time is told and nothing changes", async () => {
  hub = closed(-3 * 24 * 60 * MIN);
  const said = await (await gate(req("/api/system-upgrade"))).json();
  assert.equal(said.state, "open");
  assert.equal(said.planned.startsAt, hub.startsAt);
  assert.equal(await gate(post("/api/sales-orders")), null);
});

test("the tester code lets one person in, a wrong one does not", async () => {
  hub = closed(5 * MIN, { testerHash: await sha("apple") });
  assert.equal(await gate(post("/api/x", {}, { Cookie: "a=b; hz_tester=apple" })), null);
  assert.equal((await gate(post("/api/x", {}, { Cookie: "hz_tester=pear" }))).status, 503);
  assert.equal((await (await gate(req("/api/system-upgrade", { headers: { "X-Tester-Pass": "apple" } }))).json()).tester, true);
});

test("SYSTEM_UPGRADE_FORCE_OPEN_UNTIL opens by hand, at most 24 hours ahead", async () => {
  hub = closed(5 * MIN);
  env.SYSTEM_UPGRADE_FORCE_OPEN_UNTIL = iso(Date.now() + 60 * MIN);
  assert.equal(await gate(post("/api/x")), null);
  env.SYSTEM_UPGRADE_FORCE_OPEN_UNTIL = iso(Date.now() + 48 * 60 * MIN);
  assert.equal((await gate(post("/api/x"))).status, 503);
});

test("?detail=1 says ready, missing, held and failed", async () => {
  let said = await (await gate(req("/api/system-upgrade?detail=1"))).json();
  assert.deepEqual([said.ready, said.missing, said.held, said.failed, said.state], [true, [], 0, 0, "open"]);
  delete env.SYSTEM_UPGRADE_HOLD_KEYS;
  said = await (await gate(req("/api/system-upgrade?detail=1"))).json();
  assert.equal(said.ready, false);
  assert.match(said.missing[0], /SYSTEM_UPGRADE_HOLD_KEYS/);
});

test("mail, IT news and survey replies are kept unreadable, and put back in the order they came with their time", async () => {
  hub = closed(5 * MIN);
  const mail = await gate(post("/api/mail-center/inbound", { from: "a@example.com", subject: "First" }, { "x-mail-secret": MAIL }));
  assert.deepEqual(await mail.json(), { ok: true, held: true });
  await new Promise((go) => setTimeout(go, 5));
  assert.equal((await gate(post("/api/it-support/hub-events", { event_id: "e1" }, { "x-it-hub-secret": HUB }))).status, 200);
  await new Promise((go) => setTimeout(go, 5));
  assert.deepEqual(await (await gate(post(SURVEY, { answers: [5, 5, 4, 5, 5], comment: "Good" }))).json(), { success: true });
  for (const [key, { bytes, metadata }] of env.SESSION_CACHE.held) {
    assert.doesNotMatch(Buffer.from(bytes).toString("latin1") + JSON.stringify(metadata) + key, /First|Good|abababab/, "readable in the store");
  }
  assert.equal((await heldCounts(env, "HK")).held, 3);

  const got = [];
  const app = async (r) => { got.push([new URL(r.url).pathname, r.headers.get("x-came-at"), await r.json()]); return Response.json({ ok: true }); };
  await tick(undefined, app);
  assert.equal(got.length, 0, "put back while closed");
  hub = { ...OPEN, changedAt: 5000 };
  await later();
  await tick(undefined, app);
  assert.deepEqual(got.map((g) => g[0]), ["/api/mail-center/inbound", "/api/it-support/hub-events", SURVEY]);
  assert.equal(got[0][2].subject, "First");
  assert.ok(Date.parse(got[0][1]) <= Date.parse(got[1][1]));
  assert.equal((await heldCounts(env, "HK")).held, 0);
});

test("a wrong secret, a mail that comes again by itself and a broken survey reply are refused, not kept", async () => {
  hub = closed(5 * MIN);
  for (const r of [
    post("/api/mail-center/inbound", {}, { "x-mail-secret": "wrong-secret-of-the-test" }),
    post("/api/mail-center/inbound", {}, { "x-mail-secret": MAIL, "x-sent-again": "1" }),
    post("/api/it-support/hub-events", {}, {}),
    post(SURVEY, { answers: [9] }),
  ]) assert.equal((await gate(r)).status, 503);
  assert.equal((await heldCounts(env, "HK")).held, 0);
});

test("without a key nothing is promised: the sender is refused and can send again", async () => {
  hub = closed(5 * MIN);
  delete env.SYSTEM_UPGRADE_HOLD_KEYS;
  assert.equal((await gate(post("/api/mail-center/inbound", {}, { "x-mail-secret": MAIL }))).status, 503);
});

test("what cannot be put back goes to the list for a person, who can try again or settle it", async () => {
  hub = closed(5 * MIN);
  await gate(post("/api/mail-center/inbound", { from: "a@example.com" }, { "x-mail-secret": MAIL }));
  await gate(post(SURVEY, { answers: [5, 5, 4, 5, 5] }));
  hub = { ...OPEN, changedAt: 5000 };
  const app = async (r) => new URL(r.url).pathname === SURVEY
    ? Response.json({ error: "This link has expired.", state: "EXPIRED" }, { status: 410 })
    : Response.json({ error: "db" }, { status: 503 });
  for (let i = 0; i < 2; i++) { await later(); await tick(undefined, app); }
  assert.deepEqual((await failedItems(env, "HK")).map((f) => [f.kind, f.why]), [["survey", "This link has expired."]]);
  await later();
  await tick(undefined, app);
  const failed = await failedItems(env, "HK");
  assert.equal(failed.length, 2);
  const mail = failed.find((f) => f.kind === "mail");
  assert.equal(await settleFailed(env, "HK", mail.id, true), true);
  assert.equal(await settleFailed(env, "HK", failed.find((f) => f.kind === "survey").id, false), true);
  await later();
  await tick();
  assert.deepEqual(await failedItems(env, "HK"), []);
  await tick(undefined, async () => Response.json({ success: true }));
  assert.equal((await heldCounts(env, "HK")).held, 0);
});

test("a survey reply that is already in counts as put back", async () => {
  hub = closed(5 * MIN);
  await gate(post(SURVEY, { answers: [5, 5, 4, 5, 5] }));
  hub = { ...OPEN, changedAt: 5000 };
  await later();
  await tick(undefined, async () => Response.json({ state: "USED" }, { status: 410 }));
  assert.deepEqual(await heldCounts(env, "HK"), { held: 0, failed: 0 });
});

test("night jobs are written down once and run after the opening, earliest first", async () => {
  hub = closed(5 * MIN);
  const job = (path, body = {}) => gate(post(path, body, { "x-cron-secret": SECRET }));
  assert.deepEqual(await (await job("/api/internal/auto-clockout")).json(), { ok: true, held: true });
  await new Promise((go) => setTimeout(go, 5));
  await job("/api/internal/payroll-draft-refresh", { month: "previous" });
  await new Promise((go) => setTimeout(go, 5));
  await job("/api/internal/payroll-draft-refresh", { month: "current" });
  await job("/api/internal/auto-clockout");
  await new Promise((go) => setTimeout(go, 5));
  await job("/api/qc-pending/trigger");
  assert.deepEqual(await (await job("/api/internal/process-email-outbox")).json(), { ok: true, paused: true });
  assert.deepEqual(await (await gate(post("/api/push/clock-reminder", {}, { "x-push-secret": PUSH }))).json(), { ok: true, paused: true });
  assert.equal((await job("/api/internal/complete-partial-scans")).status, 503);
  assert.equal((await gate(post("/api/internal/auto-clockout", {}, { "x-cron-secret": "wrong-secret-wrong" }))).status, 503);

  hub = { ...OPEN, changedAt: 5000 };
  await later();
  await tick();
  assert.deepEqual(selfCalls.map((c) => c.path), [
    "/api/internal/auto-clockout", "/api/internal/payroll-draft-refresh", "/api/internal/payroll-draft-refresh", "/api/qc-pending/trigger",
  ]);
  assert.ok(selfCalls.every((c) => c.secret === SECRET));
  assert.match(JSON.parse(selfCalls[3].body).slot, /^\d{4}-\d\d-\d\dT\d\d:00:00/);
  await later();
  await tick();
  assert.equal(selfCalls.length, 4, "a job ran twice");
});

test("a job that fails is tried again, three times, then a person sees it", async () => {
  hub = closed(5 * MIN);
  await gate(post("/api/internal/auto-clockout", {}, { "x-cron-secret": SECRET }));
  hub = { ...OPEN, changedAt: 5000 };
  onSelf = async () => Response.json({ error: "busy" }, { status: 500 });
  for (let i = 0; i < 4; i++) { await later(); await tick(); }
  assert.equal(selfCalls.length, 3);
  assert.deepEqual((await failedItems(env, "HK")).map((f) => [f.kind, f.job, f.why]), [["job", "/api/internal/auto-clockout", "busy"]]);
});

test("a job put back just as the next maintenance starts is not taken for done", async () => {
  hub = closed(5 * MIN);
  await gate(post("/api/internal/auto-clockout", {}, { "x-cron-secret": SECRET }));
  hub = { ...OPEN, changedAt: 5000 };
  // The server that gets the call is closed again and answers as it does to the timer.
  onSelf = async () => Response.json({ ok: true, held: true });
  await later();
  await tick();
  assert.equal(selfCalls.length, 1);
  assert.deepEqual(await heldCounts(env, "HK"), { held: 1, failed: 0 });
  onSelf = async () => Response.json({ ok: true });
  await later();
  await tick();
  assert.equal(selfCalls.length, 2);
  assert.deepEqual(await heldCounts(env, "HK"), { held: 0, failed: 0 });
});

test("a key store that does not answer: not ready, and the counts are unknown", async () => {
  env.SESSION_CACHE.list = async () => { throw new Error("KV 500"); };
  await later(60 * MIN); // past the counts an earlier test left in memory
  const said = await (await gate(req("/api/system-upgrade?detail=1"))).json();
  assert.equal(said.ready, false);
  assert.match(said.missing.join(" "), /does not answer/);
  assert.deepEqual([said.held, said.failed], [null, null]);
});

test("jobs stop from the announced start, before the server refuses anybody", async () => {
  hub = closed(10_000);
  const res = await gate(post("/api/internal/auto-clockout", {}, { "x-cron-secret": SECRET }));
  assert.deepEqual(await res.json(), { ok: true, held: true });
  assert.equal(await gate(post("/api/sales-orders")), null);
});

test("the catch-up waits for the tick's own work and runs on that tick only", async () => {
  hub = closed(5 * MIN);
  await gate(post("/api/internal/auto-clockout", {}, { "x-cron-secret": SECRET }));
  hub = { ...OPEN, changedAt: 5000 };
  await later();
  await tick(Response.json({ error: "no" }, { status: 403 }));
  await afterTick(post("/api/sales-orders"), env, Response.json({}), async () => Response.json({}));
  assert.equal(selfCalls.length, 0);
});

test("a refused clock-in leaves one line for HR and is not a clock-in", async () => {
  hub = closed(5 * MIN);
  const res = await gate(post("/api/worker/clock", { action: "CLOCK_OUT", photo: "data:image/jpeg;base64,xx" }, { "x-worker-token": "token-of-a-worker" }));
  assert.equal(res.status, 503);
  const lines = await refusedClockIns(env, "HK");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].out, true);
  assert.equal(lines[0].who, await sessionRowKey("token-of-a-worker"));
  assert.ok(!JSON.stringify([...env.SESSION_CACHE.held]).includes("token-of-a-worker"), "the sign-in itself was stored");
});
