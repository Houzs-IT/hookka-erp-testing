// ---------------------------------------------------------------------------
// production-list-own-write.test.mjs (HK: date/PIC "gone" after a reload)
//
// GET /api/production-orders serves the previous KV body after any write
// (X-Cache: STALE) and rebuilds behind the response. The person who just saved
// reloaded and got the body from before their save.
//
//   1. The writer's next read is built fresh; everyone else keeps the fast
//      stale serve.
//   2. A read that sees newer data never joins a rebuild started before the
//      write (that result was then stored as current for 5 minutes).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { Hono } = await import("hono");
const routes = (await load("src/api/routes/production-orders.ts")).default;
const { invalidateProductionListCaches } = await load("src/api/lib/po-list-cache.ts");
const { withSnapshot } = await load("src/api/lib/snapshot.ts");

function fakeKv() {
  const m = new Map();
  return {
    async get(k) {
      return m.get(k)?.value ?? null;
    },
    async getWithMetadata(k) {
      return { value: m.get(k)?.value ?? null, metadata: m.get(k)?.metadata ?? null };
    },
    async put(k, value, opts) {
      m.set(k, { value, metadata: opts?.metadata ?? null });
    },
  };
}

// An empty database: a rebuilt list is `data: []`, the cached one is not.
function emptyDb() {
  const stmt = () => ({
    bind() {
      return this;
    },
    all: async () => ({ results: [] }),
    first: async () => null,
    run: async () => ({ success: true }),
  });
  return { prepare: stmt, batch: async (s) => s.map(() => ({ results: [] })) };
}

test("after my own write the list is rebuilt, not served from before the write", async () => {
  const kv = fakeKv();
  const db = emptyDb();
  const env = { SESSION_CACHE: kv };
  const ctx = { waitUntil: () => {}, passThroughOnException() {} };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userId", c.req.header("x-user"));
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.post("/write", async (c) => {
    await invalidateProductionListCaches(c, "hookka");
    return c.text("ok");
  });
  app.route("/po", routes);
  const get = (user) => app.request("/po?excludeCompleted=true&fields=minimal", { headers: { "x-user": user } }, env, ctx);

  const old = JSON.stringify({ success: true, data: ["before-save"], total: 1 });
  await kv.put("pos:body:hookka:excludeCompleted=true&fields=minimal", old, { metadata: { v: "0", h: "x" } });
  await app.request("/write", { method: "POST", headers: { "x-user": "editor" } }, env, ctx);

  const other = await get("someone-else");
  assert.equal(other.headers.get("X-Cache"), "STALE");

  const mine = await get("editor");
  assert.deepEqual((await mine.json()).data, [], "editor was served the pre-save list");
});

test("a caller that sees newer data does not join the older rebuild", async () => {
  let max = "2030-01-01T00:00:00.000Z";
  const db = {
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        first: async () => null,
        all: async () => ({
          results: sql.includes("information_schema")
            ? [{ tableName: "job_cards", columnName: "updated_at" }]
            : sql.includes("MAX(")
              ? [{ t: max, n: 1 }]
              : [],
        }),
        run: async () => ({ success: true }),
      };
    },
  };
  const config = { tableName: "production_orders_list_snapshot", sourceTables: ["job_cards"] };

  let release;
  const before = withSnapshot(db, config, "hookka", () => new Promise((r) => (release = () => r({ v: "old" }))));
  while (!release) await new Promise((r) => setImmediate(r));
  max = "2030-01-01T00:00:05.000Z"; // the save lands while that rebuild runs
  const after = withSnapshot(db, config, "hookka", async () => ({ v: "new" }));
  setTimeout(() => release(), 20);

  assert.equal((await after).v, "new");
  assert.equal((await before).v, "old");
});
