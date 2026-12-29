// ---------------------------------------------------------------------------
// production-list-own-write.test.mjs (HK: date/PIC "gone" after a reload)
//
// GET /api/production-orders serves the previous KV body after any write
// (X-Cache: STALE) and rebuilds behind the response. The person who just saved
// reloaded and got the body from before their save.
//
//   1. The writer's next read is built fresh; everyone else keeps the fast
//      stale serve: tests/kept-list.test.mjs, "whoever saved waits for the new list".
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
const { invalidateProductionListCaches } = await load("src/api/lib/po-list-cache.ts");
const { withSnapshot } = await load("src/api/lib/snapshot.ts");

test("a scan answers before the version stamp is stored, an office save after it", async () => {
  const stored = [];
  let store;
  const slow = new Promise((done) => (store = done));
  const kv = { get: async () => null, put: async (key, value) => { await slow; stored.push([key, value]); } };
  const write = (userId) => {
    const behind = [];
    const c = { env: { SESSION_CACHE: kv }, get: () => userId, executionCtx: { waitUntil: (p) => behind.push(p) } };
    return { behind, done: invalidateProductionListCaches(c, "hookka") };
  };

  const scan = write(undefined);
  await scan.done;
  assert.deepEqual([stored, scan.behind.length], [[], 1]);

  const office = write("editor");
  assert.equal(await Promise.race([office.done.then(() => "answered"), new Promise((r) => setTimeout(r, 30, "waits"))]), "waits");
  assert.equal(office.behind.length, 0);
  store();
  await Promise.all([office.done, ...scan.behind]);
  assert.deepEqual(stored.map(([key]) => key).sort(), ["pos:version:hookka", "pos:version:hookka", "pos:wrote:hookka:editor"]);
  const [version, wrote] = [stored.filter(([k]) => k === "pos:version:hookka").at(-1)[1], stored.find(([k]) => k.startsWith("pos:wrote"))[1]];
  assert.equal(version, wrote, "a list built from now on is new enough for the one who saved");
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
