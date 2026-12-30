// A database that gave no answer is not "you have no access": the rights are
// unknown, so the reply is 503, nothing runs, and the saved rights stay.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { SupabaseAdapter, isTransientDbError } from "../src/api/lib/supabase-compat.ts";
import { hasPermission, requireAnyRead, requirePermission } from "../src/api/lib/rbac.ts";
import auth from "../src/api/routes/auth.ts";
import kvConfig from "../src/api/routes/kv-config.ts";
import costing from "../src/api/routes/product-costing.ts";

console.warn = () => {};
const BUSY = "The system is busy. Try again in a moment.";
const noAnswer = () => Object.assign(new Error("write CONNECTION_CLOSED host"), { code: "CONNECTION_CLOSED" });
const otherError = () => Object.assign(new Error('relation "role_permissions" does not exist'), { code: "42P01" });
// The driver under the real adapter. `state.fail` makes the matching statements throw.
function world(state) {
  const sql = {
    unsafe: async (q) => {
      if (state.fail && (!state.on || state.on.test(q))) throw state.fail();
      if (/FROM kv_config/i.test(q)) return Object.assign([{ key: "variants-config", value: state.options }], { count: 1 });
      if (/user_permissions/.test(q)) return Object.assign([], { count: 0 });
      if (/LEFT JOIN roles/.test(q)) return Object.assign([{ roleId: null, legacyRole: state.role, roleName: null }], { count: 1 });
      if (/role_permissions/.test(q)) return Object.assign([{ resource: "sales-orders", action: "read" }], { count: 1 });
      return Object.assign([{ role: state.role }], { count: 1 });
    },
  };
  sql.begin = async (f) => f(sql);
  const reached = [];
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", new SupabaseAdapter(sql));
    c.set("userId", state.userId);
    c.set("userRole", state.role);
    await next();
  });
  const gate = (fn) => async (c) => {
    const refused = await fn(c);
    if (refused) return refused;
    reached.push(c.req.method);
    return c.json({ success: true });
  };
  app.get("/list", gate((c) => requirePermission(c, "sales-orders", "read")));
  app.post("/save", gate((c) => requirePermission(c, "sales-orders", "create")));
  app.get("/any", gate((c) => requireAnyRead(c, ["sales-orders", "customers"])));
  app.route("/kv", kvConfig);
  app.onError((err, c) => c.json({ success: false }, isTransientDbError(err) ? 503 : 500)); // as worker.ts
  app.post("/field", async (c) => c.json({ allowed: await hasPermission(c, "sales-orders", "read") }));
  app.get("/field", async (c) => c.json({ allowed: await hasPermission(c, "sales-orders", "read") }));
  app.route("/api/auth", auth);
  app.route("/costing", costing);
  return { app, reached, ask: (path, init) => app.request(path, init, {}) };
}
// A role and a user per test: rights are memoised for 5 seconds.
let n = 0;
const someone = (role = `TEST_ROLE_${++n}`) => ({ role, userId: `u${++n}` });

test("no answer: reads and saves are 503, the handler is never reached", async () => {
  for (const role of [undefined, "READ_ONLY"]) {
    const state = { ...someone(role), fail: noAnswer };
    const w = world(state);
    for (const [path, init] of [["/list"], ["/save", { method: "POST" }], ["/any"], ["/costing/summary"]]) {
      const res = await w.ask(path, init);
      assert.equal(res.status, 503, `${path} ${state.role}`);
      assert.equal(res.headers.get("Retry-After"), "2");
      const body = await res.json();
      assert.equal(body.error, BUSY);
      assert.equal(body.success, false);
    }
    assert.deepEqual(w.reached, [], "nothing is granted");
    assert.equal((await w.ask("/field")).status, 503);
    // A save that is already done must not turn into an error: only the field is left out.
    assert.equal((await (await w.ask("/field", { method: "POST" })).json()).allowed, false);
  }
});

test("the options of a product are never answered with their prices at 0 because the database was busy", async () => {
  const options = JSON.stringify({ divanHeights: [{ value: "10", priceSen: 5000 }] });
  const busy = world({ ...someone(), options, fail: noAnswer, on: /permissions|LEFT JOIN roles/ });
  for (const key of ["variants-config", "variants-config:cust-1"]) {
    const res = await busy.ask(`/kv/${key}`);
    assert.equal(res.status, 503, key);
    assert.equal((await res.json()).data, undefined);
  }
  // Somebody who may not see prices still gets the options, at 0.
  const plain = await (await world({ ...someone(), options }).ask("/kv/variants-config")).json();
  assert.equal(plain.data.divanHeights[0].priceSen, 0);
});

test("any other failure and an ordinary refusal stay 403", async () => {
  const w = world({ ...someone(), fail: otherError, on: /role_permissions/ });
  assert.equal((await w.ask("/list")).status, 403);
  assert.equal((await w.ask("/any")).status, 403);
  // Product costs stay closed to a legacy role when its rights cannot be read.
  const legacy = world({ ...someone("READ_ONLY"), fail: otherError, on: /user_permissions/ });
  assert.equal((await legacy.ask("/costing/summary")).status, 403);
  const ok = world(someone());
  assert.equal((await ok.ask("/list")).status, 200);
  assert.equal((await ok.ask("/save", { method: "POST" })).status, 403);
});

test("/me/permissions: no answer is 503, not an empty list", async () => {
  for (const on of [undefined, /LEFT JOIN roles/]) {
    for (const role of ["TEST_ROLE_MENU", "SUPER_ADMIN"]) {
      const res = await world({ ...someone(role), fail: noAnswer, on }).ask("/api/auth/me/permissions");
      assert.equal(res.status, 503, `${role} ${on}`);
      assert.equal((await res.json()).error, BUSY);
    }
  }
  // The first read fails some other way and the fallback gets no answer.
  let asked = 0;
  const state = { ...someone(), on: /./ };
  state.fail = () => (asked++ === 0 ? otherError() : noAnswer());
  assert.equal((await world(state).ask("/api/auth/me/permissions")).status, 503);
});

test("/me/permissions: any other failure answers as before", async () => {
  const res = await world({ ...someone(), fail: otherError, on: /LEFT JOIN roles/ }).ask("/api/auth/me/permissions");
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).permissions, []);
});

test("the page keeps its saved rights while the database gives no answer", async () => {
  const noop = () => {};
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
  const kept = new Map();
  globalThis.BroadcastChannel = undefined;
  globalThis.document = doc;
  globalThis.window = {
    HTMLIFrameElement: class {},
    document: doc,
    addEventListener: noop,
    removeEventListener: noop,
    localStorage: {
      get length() { return kept.size; },
      getItem: (k) => kept.get(k) ?? null,
      setItem: (k, v) => void kept.set(k, v),
      removeItem: (k) => void kept.delete(k),
      key: (i) => [...kept.keys()][i] ?? null,
    },
  };
  const { cachedFetchJson, cachedFetchJsonResult, peekCache } = await import("../src/lib/cached-fetch.ts");
  const url = "/api/auth/me/permissions";
  const state = someone();
  const w = world(state);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => w.ask(u);
  try {
    await cachedFetchJson(url);
    const saved = peekCache(url).permissions;
    assert.ok(saved.includes("sales-orders:read"));
    state.fail = noAnswer;
    const result = await cachedFetchJsonResult(url);
    assert.equal(result.ok, false);
    assert.equal(result.status, 503);
    assert.deepEqual(peekCache(url).permissions, saved, "not overwritten by an empty list");
  } finally {
    globalThis.fetch = realFetch;
  }
});
