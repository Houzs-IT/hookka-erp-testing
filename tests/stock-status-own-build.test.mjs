// GET /api/mrp/stock-status: nobody waits on another person's build, and an old
// copy is served while one request rebuilds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: mrp } = await import("../src/api/routes/mrp.ts");

const emptyDb = () => {
  const stmt = { bind: () => stmt, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) };
  return { prepare: () => stmt, batch: async (l) => l.map(() => ({ results: [] })) };
};
const deadDb = () => {
  const never = () => new Promise(() => {});
  const stmt = { bind: () => stmt, first: never, all: never, run: never };
  return { prepare: () => stmt, batch: never };
};
const stuck = (ms) => new Promise((r) => setTimeout(() => r("stuck"), ms));
const ask = (db, kv, bg) => {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("userRole", "ADMIN"); c.set("orgId", "hookka"); await next(); });
  app.route("/", mrp);
  const ctx = { waitUntil: (p) => bg.push(p), passThroughOnException() {} };
  return app.request("/stock-status", {}, { SESSION_CACHE: kv }, ctx);
};
const makeKv = (value) => {
  const kv = { value, puts: [], get: async () => kv.value, delete: async () => { kv.value = null; }, put: async (_k, v, o) => { kv.puts.push(o); kv.value = JSON.parse(v); } };
  return kv;
};

test("no copy: a request answers although another one never ends", async () => {
  const kv = makeKv(null);
  void ask(deadDb(), kv, []);
  await new Promise((r) => setTimeout(r, 20));
  const res = await Promise.race([ask(emptyDb(), kv, []), stuck(2000)]);
  assert.notEqual(res, "stuck");
  const body = await res.json();
  assert.equal(body.success, true, body.error);
  assert.equal(body.stale, undefined);
  assert.equal(kv.puts[0].expirationTtl, 3600);
});

test("an old copy is served, marked stale, while ONE request rebuilds it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 20 * 60_000 });
  const old = { calculatedAt: new Date(Date.now() - 15 * 60_000).toISOString(), data: { "po1|": "SHORT" } };
  const kv = makeKv(old);
  const bg = [];
  const first = await (await ask(emptyDb(), kv, bg)).json();
  const second = await (await ask(emptyDb(), kv, bg)).json();
  assert.deepEqual([first.stale, first.data], [true, old.data]);
  assert.equal(second.stale, true);
  assert.equal(bg.length, 1);
  await Promise.all(bg);
  const third = await (await ask(emptyDb(), kv, bg)).json();
  assert.deepEqual([third.stale, third.data], [undefined, {}]);
});
