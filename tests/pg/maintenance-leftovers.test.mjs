// What a maintenance leaves for a person: "Pressed during maintenance" on Attendance and
// "Arrived during maintenance, not saved yet" in Mail Center. Through the entry Cloudflare
// calls, because the gate writes outside the app what the app's pages read. Real Postgres,
// made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";
import { listKv } from "../_upgrade-kv.mjs";

const { onRequest } = await import("../../functions/api/[[route]].ts");
const { forgetUpgradeState } = await import("../../src/api/lib/system-upgrade.ts");
const { sessionRowKey } = await import("../../src/api/lib/session-token-hash.ts");

const CRON = "cron-secret-of-the-test";
const OFFICE = { authorization: "Bearer office-test-session" };
const minutes = (n) => new Date(Date.now() + n * 60_000).toISOString();
const CLOSED = { changedAt: 1, on: true, windowId: "w1", startsAt: minutes(-10), serverClosesAt: minutes(-8), expectedEndAt: minutes(60), note: null, testerHash: null };

test("the office sees who pressed and what could not be saved, by way of the real entry", async () => {
  const { db } = wholeApp();
  db.raw.exec("INSERT INTO workers (id, emp_no, name) VALUES ('w1', 'T001', 'Test Worker')");
  db.raw.prepare("INSERT INTO worker_tokens (token, worker_id, issued_at, expires_at) VALUES (?, 'w1', 0, 9999999999999)").run(await sessionRowKey("phone-test-token"));
  const env = {
    HYPERDRIVE: { connectionString: pgTestUrl(db.database) }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "",
    SESSION_CACHE: listKv(), SYSTEM_UPGRADE_CODE: "HK", CRON_SECRET: CRON,
    SYSTEM_UPGRADE_HOLD_KEYS: `1:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}`,
  };
  let hub = CLOSED;
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname === "support.houzscentury.com") return Response.json({ v: 1, systems: { "HK-TEST": hub, HK: hub } });
    return Response.json({ error: "busy" }, { status: 500 }); // the job, every time it is tried again
  };
  const call = async (method, path, body, headers = OFFICE) => {
    forgetUpgradeState();
    const later = [];
    const request = new Request(`http://localhost${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) });
    const res = await onRequest({ request, env, waitUntil: (p) => later.push(p), passThroughOnException() {} });
    const out = { status: res.status, body: await res.json() };
    await Promise.allSettled(later);
    return out;
  };

  assert.equal((await call("POST", "/api/worker/clock", { action: "CLOCK_OUT" }, { "x-worker-token": "phone-test-token" })).status, 503);
  assert.deepEqual((await call("POST", "/api/internal/auto-clockout", {}, { "x-cron-secret": CRON })).body, { ok: true, held: true });

  hub = { changedAt: 2, on: false };
  for (let i = 0; i < 3; i++) assert.equal((await call("POST", "/api/internal/process-email-outbox", {}, { "x-cron-secret": CRON })).status, 200);

  const pressed = await call("GET", "/api/attendance/refused-clock-ins");
  assert.deepEqual(pressed.body.data?.map(({ empNo, name, out }) => ({ empNo, name, out })), [{ empNo: "T001", name: "Test Worker", out: true }], JSON.stringify(pressed));
  assert.equal((await call("POST", "/api/attendance/refused-clock-ins/clear", { ids: [pressed.body.data[0].id] })).status, 200);
  assert.deepEqual((await call("GET", "/api/attendance/refused-clock-ins")).body.data, []);

  const kept = await call("GET", "/api/kept-items");
  assert.deepEqual(kept.body.data?.map(({ kind, why }) => ({ kind, why })), [{ kind: "job", why: "busy" }], JSON.stringify(kept));
  assert.equal((await call("POST", `/api/kept-items/${kept.body.data[0].id}/settled`, {})).status, 200);
  assert.deepEqual((await call("GET", "/api/kept-items")).body.data, []);
});
