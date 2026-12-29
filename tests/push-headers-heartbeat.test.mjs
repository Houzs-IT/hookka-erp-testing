// Browser headers on the app shell, the heartbeat worker's manual trigger,
// accepted push addresses and the timed-job secret compare. ZZTEST data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const read = (p) => readFileSync(p, "utf8");

function headersFor(path) {
  const out = [];
  let active = false;
  for (const raw of read("public/_headers").split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      const pat = raw.trim();
      active = pat === "/*" ? true : pat.endsWith("*") ? path.startsWith(pat.slice(0, -1)) : path === pat;
      continue;
    }
    if (active) out.push(raw.trim());
  }
  return out;
}

test("every SPA route gets frame, HSTS, nosniff and a report-only content policy", () => {
  for (const path of ["/", "/login", "/accounting", "/assets/index-zz.js"]) {
    const h = headersFor(path);
    assert.ok(h.includes("X-Frame-Options: DENY"), `${path}: X-Frame-Options`);
    assert.ok(h.includes("X-Content-Type-Options: nosniff"), `${path}: nosniff`);
    assert.ok(h.some((l) => /^Strict-Transport-Security: max-age=\d{8,}/.test(l)), `${path}: HSTS`);
    const csp = h.find((l) => l.startsWith("Content-Security-Policy-Report-Only: "));
    assert.match(csp ?? "", /frame-ancestors 'none'/);
    assert.ok(!h.some((l) => l.startsWith("Content-Security-Policy: ")), `${path}: nothing is enforced`);
  }
});

test("the worker sends the same report-only content policy as the static files", async () => {
  const { default: app } = await imp("src/api/worker.ts");
  const name = "Content-Security-Policy-Report-Only";
  const served = headersFor("/").find((l) => l.startsWith(`${name}: `)).slice(name.length + 2);
  const res = await app.request("/zz-not-an-api-route", {}, {});
  assert.equal(res.headers.get(name), served);
});

test("the heartbeat fetch trigger refuses callers without the cron secret and calls nothing", async () => {
  const { default: worker } = await imp("agent-heartbeat-worker/src/index.ts");
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response('{"zz":"erp body"}', { status: 200 });
  };
  try {
    const env = { CRON_SECRET: "zztest-cron-secret-0123456789", HEARTBEAT_URL: "https://zz.invalid/hb", WARM_LISTS_URL: "https://zz.invalid/w" };
    const none = await worker.fetch(new Request("https://zz.invalid/"), env, { waitUntil() {} });
    assert.equal(none.status, 404);
    const wrong = await worker.fetch(new Request("https://zz.invalid/", { headers: { "x-cron-secret": "zztest-wrong-secret-000000" } }), env, { waitUntil() {} });
    assert.equal(wrong.status, 404);
    assert.equal(calls.length, 0, "no beat without the secret");
    const ok = await worker.fetch(new Request("https://zz.invalid/", { headers: { "x-cron-secret": env.CRON_SECRET } }), env, { waitUntil() {} });
    assert.equal(ok.status, 200);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(await ok.text(), /erp body/, "the ERP reply is never echoed");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("push endpoints must be real push services", async () => {
  const { isAllowedPushEndpoint, sendPush } = await imp("src/api/lib/web-push.ts");
  for (const ok of [
    "https://fcm.googleapis.com/fcm/send/zz-abc",
    "https://updates.push.services.mozilla.com/wpush/v2/zz",
    "https://web.push.apple.com/zz-token",
    "https://wns2-sg2p.notify.windows.com/w/?token=zz",
  ]) {
    assert.equal(isAllowedPushEndpoint(ok), true, ok);
  }
  for (const bad of [
    "http://fcm.googleapis.com/fcm/send/zz",
    "https://fcm.googleapis.com:8443/zz",
    "https://169.254.169.254/latest/meta-data",
    "https://erp.hookka.com/api/internal/agents/heartbeat",
    "https://evil.example/fcm.googleapis.com",
    "https://fcm.googleapis.com.evil.example/zz",
    "https://push.apple.com.evil.example/zz",
    "https://user:pw@fcm.googleapis.com/zz",
    "not a url",
  ]) {
    assert.equal(isAllowedPushEndpoint(bad), false, bad);
  }
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response("", { status: 201 });
  };
  try {
    const r = await sendPush({ endpoint: "https://169.254.169.254/zz", p256dh: "x", auth: "y" }, { title: "zz" }, { publicKey: "x", privateKey: "y", subject: "mailto:zz@hookka.example" });
    assert.equal(r.ok, false);
    assert.equal(called, false, "an existing bad row is never fetched");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("/api/push/subscribe refuses a non-push endpoint before writing", async () => {
  const { default: push } = await imp("src/api/routes/push.ts");
  const writes = [];
  const db = {
    prepare(sql) {
      let b = [];
      const api = {
        bind(...a) {
          b = a;
          return api;
        },
        async first() {
          if (/worker_tokens/i.test(sql)) return { workerId: "zz-w", status: "ACTIVE", resignedAt: null };
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          if (/INSERT INTO push_subscriptions/i.test(sql)) writes.push(b);
          return { success: true };
        },
      };
      return api;
    },
  };
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  a.route("/api/push", push);
  const res = await a.request("/api/push/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json", "x-worker-token": "zz-worker-token" },
    body: JSON.stringify({ endpoint: "https://169.254.169.254/latest", keys: { p256dh: "x", auth: "y" } }),
  });
  assert.equal(res.status, 400);
  assert.equal(writes.length, 0);
});

test("every x-cron-secret check in worker.ts is constant-time", () => {
  const src = read("src/api/worker.ts");
  assert.doesNotMatch(src, /header\("x-cron-secret"\)[^\n;]*(!==|===)/, "a plain !== / === compare on x-cron-secret");
  assert.match(src, /constantTimeEqual\(c\.req\.header\("x-cron-secret"\) \|\| "", expected\)/);
});
