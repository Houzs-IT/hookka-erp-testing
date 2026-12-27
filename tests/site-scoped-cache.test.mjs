// ---------------------------------------------------------------------------
// site-scoped-cache.test.mjs — the live site and the test site share one cache
// namespace, so each must only ever see what it stored itself.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { timingMiddleware } from "../src/api/lib/observability.ts";
import { siteScope, scopedKv, scopeEnv } from "../src/api/lib/site-scope.ts";
import { pickDbUrl } from "../src/api/lib/db-url.ts";

const LIVE = "https://erp.hookka.com/api/x";
const TEST = "https://staging.hookka-erp-testing.pages.dev/api/x";

/** One namespace, as Cloudflare hands it to both sites. Methods rely on `this`, like the real binding. */
class Namespace {
  store = new Map();
  touched = [];
  async get(key, type) {
    this.touched.push(key);
    const hit = this.store.get(key);
    if (hit === undefined) return null;
    const json = type === "json" || type?.type === "json";
    return json ? JSON.parse(hit.value) : hit.value;
  }
  async getWithMetadata(key) {
    this.touched.push(key);
    const hit = this.store.get(key);
    return { value: hit?.value ?? null, metadata: hit?.metadata ?? null };
  }
  async put(key, value, options) {
    this.touched.push(key);
    this.store.set(key, { value, metadata: options?.metadata ?? null, ttl: options?.expirationTtl });
  }
  async delete(key) {
    this.touched.push(key);
    this.store.delete(key);
  }
  async list({ prefix = "" } = {}) {
    return { list_complete: true, keys: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })) };
  }
}

test("each address belongs to the site whose database it reads", () => {
  for (const url of [LIVE, "https://hookka-erp-testing.pages.dev/api/x", "http://localhost:8788/api/x"]) {
    assert.equal(siteScope(url), "live", url);
  }
  // A PR canary reads the live database, so its writes must reach the live cache.
  assert.equal(siteScope("https://canary-490.hookka-erp-testing.pages.dev/api/x"), "live");
  for (const url of [TEST, "https://1a2b3c4d.hookka-erp-testing.pages.dev/api/x"]) {
    assert.equal(siteScope(url), "test", url);
  }
});

test("what one site stores, the other cannot read, overwrite or delete", async () => {
  const ns = new Namespace();
  const live = scopeEnv({ SESSION_CACHE: ns }, LIVE).SESSION_CACHE;
  const site = scopeEnv({ SESSION_CACHE: ns }, TEST).SESSION_CACHE;

  await site.put("mrp:stock-status:v3", JSON.stringify({ from: "test" }), { expirationTtl: 600 });
  assert.equal(await live.get("mrp:stock-status:v3", "json"), null, "the test site's figures must not show on live");

  await live.put("mrp:stock-status:v3", JSON.stringify({ from: "live" }));
  assert.deepEqual(await site.get("mrp:stock-status:v3", { type: "json" }), { from: "test" });
  assert.deepEqual(await live.get("mrp:stock-status:v3", { type: "json" }), { from: "live" });

  await site.delete("mrp:stock-status:v3");
  assert.deepEqual(await live.get("mrp:stock-status:v3", "json"), { from: "live" }, "a delete on test must not clear live");
});

test("a list body keeps its version stamp and lifetime through the wrapper", async () => {
  const ns = new Namespace();
  const live = scopedKv(ns, "live");
  await live.put("pos:body:hookka:a=1", "[]", { expirationTtl: 300, metadata: { v: "7" } });
  assert.deepEqual(await live.getWithMetadata("pos:body:hookka:a=1"), { value: "[]", metadata: { v: "7" } });
  assert.equal([...ns.store.values()][0].ttl, 300);
  assert.equal((await scopedKv(ns, "test").getWithMetadata("pos:body:hookka:a=1")).value, null);
});

test("an old preview build, still writing bare keys, cannot reach the live site", async () => {
  const ns = new Namespace();
  await ns.put("pos:version:hookka", "999");
  await ns.put("perm:ADMIN", JSON.stringify(["*:*"]));
  const live = scopedKv(ns, "live");
  assert.equal(await live.get("pos:version:hookka"), null);
  assert.equal(await live.get("perm:ADMIN", { type: "json" }), null);
});

test("list returns names the caller can use again, and only its own", async () => {
  const ns = new Namespace();
  const live = scopedKv(ns, "live");
  const site = scopedKv(ns, "test");
  await live.put("ratelimit:login:a", "1");
  await live.put("other", "1");
  await site.put("ratelimit:login:b", "1");
  const found = await live.list({ prefix: "ratelimit:login:" });
  assert.deepEqual(found.keys.map((k) => k.name), ["ratelimit:login:a"]);
  await Promise.all(found.keys.map((k) => live.delete(k.name)));
  assert.equal(await live.get("ratelimit:login:a"), null);
  assert.equal(await site.get("ratelimit:login:b"), "1");
});

test("a save retried across this deploy still finds its first try", async () => {
  const ns = new Namespace();
  await ns.put("idem:hookka:invoices:6f1c", JSON.stringify({ state: "complete" }));
  assert.deepEqual(await scopedKv(ns, "live").get("idem:hookka:invoices:6f1c", { type: "json" }), { state: "complete" });
  assert.equal(await scopedKv(ns, "test").get("idem:hookka:invoices:6f1c", { type: "json" }), null);
});

test("a request the app makes to itself keeps the first request's scope", async () => {
  const ns = new Namespace();
  const outer = scopeEnv({ SESSION_CACHE: ns, OTHER: 1 }, TEST);
  const inner = scopeEnv(outer, "http://localhost/api/y");
  assert.equal(inner, outer);
  await inner.SESSION_CACHE.put("k", "v");
  assert.deepEqual([...ns.store.keys()], ["test:k"]);
});

test("the object Cloudflare hands us is never changed, and a missing cache stays missing", () => {
  const env = { SESSION_CACHE: new Namespace(), OTHER: 1 };
  const scoped = scopeEnv(env, TEST);
  assert.ok(env.SESSION_CACHE instanceof Namespace);
  assert.equal(scoped.OTHER, 1);
  const bare = { OTHER: 1 };
  assert.equal(scopeEnv(bare, LIVE), bare);
  assert.equal(scopeEnv(undefined, LIVE), undefined);
});

test("the test site is handed nothing that reaches real people or shared systems", () => {
  const keys = {
    VAPID_PUBLIC_KEY: "k", VAPID_PRIVATE_KEY: "k", RESEND_API_KEY: "k", BREVO_API_KEY: "k", CONNECT_LOGIN_KEY: "k",
    IT_HUB_API_KEY: "k", HRMS_ATTENDANCE_KEY: "k", GOOGLE_SHEETS_SA_KEY: "k", ERP_METRICS: { writeDataPoint() {} },
  };
  const env = { ...keys, ANTHROPIC_API_KEY: "k", HYPERDRIVE_STAGING: { connectionString: "test-db" } };
  // With or without a cache binding: losing one must not open the other.
  for (const given of [env, { ...env, SESSION_CACHE: new Namespace() }]) {
    const site = scopeEnv(given, TEST);
    assert.deepEqual(Object.keys(keys).filter((k) => k in site), []);
    assert.equal(site.ANTHROPIC_API_KEY, "k", "scanning a document can still be tried");
    assert.equal(site.HYPERDRIVE_STAGING.connectionString, "test-db");
    assert.equal(given.RESEND_API_KEY, "k", "the object Cloudflare hands us keeps them for the live site");
    for (const url of [LIVE, "https://canary-490.hookka-erp-testing.pages.dev/api/x", "http://localhost:8788/api/x"]) {
      assert.deepEqual(Object.keys(keys).filter((k) => !(k in scopeEnv(given, url))), [], url);
    }
  }
});

test("a copy of live brings no phone and no sign-in to the test site", () => {
  const read = (name) => readFileSync(new URL(`../scripts/${name}`, import.meta.url), "utf8");
  for (const table of ["push_subscriptions", "mcp_tokens", "user_sessions", "worker_tokens"]) {
    for (const name of ["merge-prod-into-staging.mjs", "sanitize-staging.mjs"]) {
      assert.ok(read(name).includes(`"${table}"`), `${name} must leave out ${table}`);
    }
  }
});

test("a test address without its own database gets none, never the live one", () => {
  const live = { HYPERDRIVE: { connectionString: "live-db" } };
  assert.equal(pickDbUrl({ ...live, HYPERDRIVE_STAGING: { connectionString: "test-db" } }, TEST), "test-db");
  assert.equal(pickDbUrl({ ...live, DATABASE_URL: "local-db" }, TEST), undefined);
  assert.equal(pickDbUrl({ ...live, HYPERDRIVE_STAGING: { connectionString: "test-db" } }, LIVE), "live-db");
  assert.equal(pickDbUrl({ DATABASE_URL: "local-db" }, "http://localhost:8788/api/x"), "local-db");
});

test("the whole app: every cache key a request touches carries its own site", async () => {
  const { default: app } = await import("../src/api/worker.ts");
  const ask = async (origin) => {
    const ns = new Namespace();
    const refused = { connectionString: "postgres://u:p@127.0.0.1:1/none" };
    const env = { SESSION_CACHE: ns, HYPERDRIVE: refused, HYPERDRIVE_STAGING: refused, API_CORS_ORIGIN: "" };
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    await app.fetch(new Request(`${origin}/api/customers`, { headers: { authorization: "Bearer not-a-session" } }), env, ctx);
    return ns.touched;
  };
  const live = await ask("https://erp.hookka.com");
  const site = await ask("https://staging.hookka-erp-testing.pages.dev");
  assert.ok(live.some((k) => k.startsWith("live:sess:")), `live keys: ${live}`);
  assert.ok(site.some((k) => k.startsWith("test:sess:")), `test keys: ${site}`);
  assert.deepEqual(live.filter((k) => !k.startsWith("live:")), []);
  assert.deepEqual(site.filter((k) => !k.startsWith("test:")), []);
});

test("an answer says how long it waited for the key store", async () => {
  const slow = { get: () => new Promise((r) => setTimeout(r, 30, null)), put: async () => {} };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.env = scopeEnv(c.env, c.req.url);
    await next();
  });
  app.use("*", timingMiddleware);
  app.get("/api/asks", async (c) => {
    await c.env.SESSION_CACHE.get("a");
    await c.env.SESSION_CACHE.put("a", "1");
    return c.text("ok");
  });
  app.get("/api/asks-nothing", (c) => c.text("ok"));
  const timing = async (path) => (await app.request(LIVE.replace("/api/x", path), {}, { SESSION_CACHE: slow })).headers.get("Server-Timing");
  const [, ms, calls] = /kv;dur=(\d+);desc="(\d+) calls"/.exec(await timing("/api/asks"));
  assert.ok(Number(ms) >= 25, ms);
  assert.equal(calls, "2");
  assert.doesNotMatch(await timing("/api/asks-nothing"), /kv;/, "each request counts its own calls");
});
