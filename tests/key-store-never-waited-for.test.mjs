// The sign-in checks of every request (session, own permissions, the role's) keep a
// copy in the key store. A key that is missing there takes ~185 ms, so the request
// waits KV_PATIENCE_MS for the copy and then asks the database as well. None of it
// may let anybody in who would have been refused. Real middleware and gate.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { authMiddleware, invalidateSessionCache } from "../src/api/lib/auth-middleware.ts";
import { requirePermission } from "../src/api/lib/rbac.ts";
import { copyOrAsk, KV_PATIENCE_MS } from "../src/api/lib/behind-reply.ts";
import { _resetUserPermissionsForTests } from "../src/api/lib/user-permissions.ts";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const context = () => {
  const behind = [];
  return { behind, c: { executionCtx: { waitUntil: (p) => behind.push(p) } } };
};
const nothing = { put: async () => {}, drop: async () => {} };

test("a quick copy is used and the database is not asked", async () => {
  const { c } = context();
  assert.equal(await copyOrAsk(c, async () => "copy", () => assert.fail("asked"), nothing), "copy");
});

test("a slow store: the database answers, the late older copy is ignored and stays as it is", async () => {
  const { c, behind } = context();
  let put = 0;
  const t0 = Date.now();
  const got = await copyOrAsk(c, () => wait(3000).then(() => "older"), async () => "now", { ...nothing, put: async () => put++ });
  const ms = Date.now() - t0;
  assert.equal(got, "now");
  assert.ok(ms >= KV_PATIENCE_MS - 5 && ms < 2500, `${ms} ms`);
  await Promise.all(behind);
  assert.equal(put, 0);
});

test("a slow store and a slower database: the copy counts when it comes first", async () => {
  const { c } = context();
  assert.equal(await copyOrAsk(c, () => wait(80).then(() => "copy"), () => wait(400).then(() => "now"), nothing), "copy");
});

test("a store that fails, at once or late or by throwing: the database answers", async () => {
  for (const copy of [async () => { throw new Error("down"); }, () => wait(80).then(() => { throw new Error("down"); }), () => { throw new Error("down"); }]) {
    assert.equal(await copyOrAsk(context().c, copy, async () => "now", nothing), "now");
  }
});

test("the database fails: a late copy still counts, without one its error comes out", async () => {
  const down = async () => { throw new Error("database down"); };
  assert.equal(await copyOrAsk(context().c, () => wait(80).then(() => "copy"), down, nothing), "copy");
  for (const copy of [async () => null, () => wait(80).then(() => null), async () => { throw new Error("store down"); }]) {
    await assert.rejects(copyOrAsk(context().c, copy, down, nothing), /database down/);
  }
});

test("no copy: one is kept behind the answer, and taken away again when the answer changed meanwhile", async () => {
  for (const [second, dropped] of [["now", 0], ["blocked", 1], [null, 1]]) {
    const { c, behind } = context();
    const answers = ["now", second];
    const kept = [];
    let drops = 0;
    assert.equal(await copyOrAsk(c, async () => null, async () => answers.shift(), { put: async (v) => kept.push(v), drop: async () => drops++ }), "now");
    await Promise.all(behind);
    assert.deepEqual([kept, drops], [["now"], dropped]);
  }
  const { c, behind } = context();
  assert.equal(await copyOrAsk(c, async () => null, async () => null, { ...nothing, put: () => assert.fail("nobody to keep") }), null);
  await Promise.all(behind);
});

test("a store that keeps the copy and then reports an error: it is still taken away when the answer changed", async () => {
  const { c, behind } = context();
  const answers = ["now", null];
  let drops = 0;
  const keep = { put: async () => { throw new Error("timed out"); }, drop: async () => drops++ };
  assert.equal(await copyOrAsk(c, async () => null, async () => answers.shift(), keep), "now");
  await Promise.all(behind);
  assert.equal(drops, 1);
});

// ---- the real checks -------------------------------------------------------

const user = { userId: "u1", role: "TEST_ROLE", isActive: 1, orgId: "hookka", expiresAt: "2099-01-01T00:00:00.000Z" };
let nr = 0;

/** An office request by `state.session`, to a page that needs customers:read. */
function office({ get, session = user, own = null, role = ["customers:read"], down = false }) {
  _resetUserPermissionsForTests();
  const state = { session, own, role, down, asked: [] };
  const answer = (sql) => {
    if (state.down) throw new Error("connection reset");
    if (/FROM user_sessions/.test(sql)) return [state.asked.push("session"), state.session][1];
    if (/FROM user_permissions/.test(sql)) return [state.asked.push("own"), state.own && { permissions: JSON.stringify(state.own) }][1];
    if (/FROM role_permissions/.test(sql)) return [state.asked.push("role"), state.role][1];
    return null;
  };
  const DB = {
    prepare(sql) {
      const st = {
        bind: () => st,
        first: async () => answer(sql),
        all: async () => ({ results: (answer(sql) ?? []).map((r) => ({ resource: r.split(":")[0], action: r.split(":")[1] })) }),
        run: async () => ({ meta: { changes: 0 } }),
      };
      return st;
    },
  };
  const store = new Map();
  const kv = {
    store,
    get: (k) => get(k, store),
    put: async (k, v) => void store.set(k, JSON.parse(v)),
    delete: async (k) => void store.delete(k),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.get("/api/customers", async (c) => (await requirePermission(c, "customers", "read")) ?? c.json({ ok: true }));
  const behind = [];
  const token = `t${++nr}`;
  // A role name of its own per test: the gate remembers a role for five seconds.
  if (state.session) state.session = { ...state.session, userId: `u${nr}`, role: `TEST_ROLE_${nr}` };
  const open = async () => {
    const t0 = Date.now();
    const res = await app.request("/api/customers", { headers: { cookie: `hookka_session=${token}` } }, { SESSION_CACHE: kv }, { waitUntil: (p) => behind.push(p), passThroughOnException() {} });
    return { status: res.status, ms: Date.now() - t0 };
  };
  return { open, state, kv, token, settled: async () => { while (behind.length) await behind.shift(); } };
}
const missing = () => wait(185).then(() => null);
const fromStore = async (k, store) => store.get(k) ?? null;
const broken = async () => { throw new Error("store down"); };

test("all three copies missing in a store that takes seconds: nobody waits for it, own and role are asked together", async () => {
  const o = office({ get: () => wait(3000).then(() => null) });
  const { status, ms } = await o.open();
  assert.equal(status, 200);
  assert.ok(ms < 2500, `${ms} ms`);
  assert.deepEqual(o.state.asked.slice(0, 3).sort(), ["own", "role", "session"]);
  await o.settled();
  assert.equal(o.kv.store.size, 3, "kept for the next requests");
});

test("nobody gets in through a slow or broken store", async () => {
  for (const get of [missing, broken]) {
    assert.equal((await office({ get, session: null }).open()).status, 401, "signed out");
    assert.equal((await office({ get, session: { ...user, isActive: 0 } }).open()).status, 401, "blocked");
    assert.equal((await office({ get, role: [] }).open()).status, 403, "role without the right");
    assert.equal((await office({ get, own: ["products:read"] }).open()).status, 403, "own list without the right");
    assert.equal((await office({ get, down: true }).open()).status, 503, "nothing can be checked");
  }
});

test("a late copy from before the block, or with the old permissions, is ignored", async () => {
  const late = (k) => wait(185).then(() =>
    k.startsWith("sess:") ? { ...user } : k.startsWith("rbac:uperms:") ? { p: ["*:*"] } : ["*:*"]);
  assert.equal((await office({ get: late, session: null }).open()).status, 401);
  assert.equal((await office({ get: late, own: [] }).open()).status, 403);
  assert.equal((await office({ get: late, role: [] }).open()).status, 403);
});

test("blocked while the copy was being kept: the copy does not outlive the block", async () => {
  const o = office({ get: fromStore });
  const put = o.kv.put;
  o.kv.put = async (k, v) => {
    if (k.startsWith("sess:")) {
      // The block lands in between: row gone, copy deleted, and only then our put.
      o.state.session = null;
      await invalidateSessionCache(o.kv, o.token);
    }
    await put(k, v);
  };
  assert.equal((await o.open()).status, 200, "asked before the block");
  await o.settled();
  assert.equal((await o.open()).status, 401);
});

test("the account lookup fails: refused, even though the role alone would allow it", async () => {
  const o = office({ get: async (k) => (k.startsWith("sess:") ? { ...user, userId: "ux", role: "TEST_ROLE_X" } : k.startsWith("rbac:perms:") ? ["customers:read"] : null), down: true });
  assert.equal((await o.open()).status, 403);
});
