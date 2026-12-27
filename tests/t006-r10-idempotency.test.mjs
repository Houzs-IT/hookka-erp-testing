// T-006 R10 — idempotency on the six create/convert routes (DO, GRN, PI,
// CN convert, purchase return, delivery return), plus the two gaps the
// staging port had: keys were not scoped per org (BUG-2026-10-20-370) and
// the same key with a different body replayed the old response
// (BUG-2026-10-20-371).
//
// The behaviour tests run the REAL `idempotent()` middleware in a real Hono
// app over SQLite, and over real Postgres with `npm run test:pg`. The wiring tests are source-static.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type-strip on newer Node */
}

const { Hono } = await import("hono");
const { idempotent, pruneIdempotencyKeys } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/idempotency.ts")).href
);

// One database for the whole file, emptied for each test: a new one takes seconds on Postgres.
let shared;
const makeDb = () => {
  shared ??= sqliteD1(
    `CREATE TABLE idempotency_keys (k TEXT PRIMARY KEY, body_hash TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, body TEXT, started_at TEXT NOT NULL, finished_at TEXT)`,
  );
  shared.sqlite.exec("DELETE FROM idempotency_keys");
  return shared;
};
const keys = (db) => db.all("SELECT * FROM idempotency_keys");

// One app per test. `status` lets a test make the handler answer 403/500.
function makeApp({ status = 201 } = {}) {
  const db = makeDb();
  let runs = 0;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("orgId", c.req.header("x-org") ?? "org-a");
    await next();
  });
  app.post("/api/grn", idempotent(), async (c) => {
    const body = await c.req.json();
    runs += 1;
    return c.json({ success: true, data: { id: `GRN-${runs}`, poId: body.poId } }, status);
  });
  app.post("/api/consignment-notes/:id/convert-to-invoice", idempotent(), async (c) => {
    runs += 1;
    return c.json({ success: true, data: { id: `INV-${runs}`, cn: c.req.param("id") } }, 201);
  });
  const send = (path, body, headers = {}) =>
    app.request(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      {},
    );
  return { send, db, runs: () => runs };
}

test("R10: a retry with the same key and body replays, the handler runs once", needsSqlite, async () => {
  const { send, runs } = makeApp();
  const h = { "idempotency-key": "k1" };
  const a = await send("/api/grn", { poId: "PO-1" }, h);
  const b = await send("/api/grn", { poId: "PO-1" }, h);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(b.headers.get("idempotency-replay"), "true");
  assert.deepEqual(await b.json(), await a.json());
  assert.equal(runs(), 1);
});

test("R10: no Idempotency-Key header is a no-op", needsSqlite, async () => {
  const { send, runs } = makeApp();
  await send("/api/grn", { poId: "PO-1" });
  await send("/api/grn", { poId: "PO-1" });
  assert.equal(runs(), 2);
});

test("BUG-370: two orgs sending the same key do not collide", needsSqlite, async () => {
  const { send, runs } = makeApp();
  const a = await send("/api/grn", { poId: "PO-1" }, { "idempotency-key": "k1", "x-org": "org-a" });
  const b = await send("/api/grn", { poId: "PO-1" }, { "idempotency-key": "k1", "x-org": "org-b" });
  assert.equal(runs(), 2);
  assert.equal(b.headers.get("idempotency-replay"), null);
  assert.notEqual((await a.json()).data.id, (await b.json()).data.id);
});

test("BUG-371: the same key with a different body is 422, not the old response", needsSqlite, async () => {
  const { send, runs } = makeApp();
  const h = { "idempotency-key": "k1" };
  await send("/api/grn", { poId: "PO-1" }, h);
  const b = await send("/api/grn", { poId: "PO-2" }, h);
  assert.equal(b.status, 422);
  assert.equal((await b.json()).success, false);
  assert.equal(runs(), 1);
});

test("R10: the path id is part of the key (same key, different CN)", needsSqlite, async () => {
  const { send, runs } = makeApp();
  const h = { "idempotency-key": "k1" };
  const a = await send("/api/consignment-notes/CN-1/convert-to-invoice", {}, h);
  const b = await send("/api/consignment-notes/CN-2/convert-to-invoice", {}, h);
  assert.equal(runs(), 2);
  assert.equal((await a.json()).data.cn, "CN-1");
  assert.equal((await b.json()).data.cn, "CN-2");
});

test("R10: 403 and 5xx are not cached, so a retry runs again", needsSqlite, async () => {
  for (const status of [403, 500]) {
    const { send, runs, db } = makeApp({ status });
    const h = { "idempotency-key": "k1" };
    await send("/api/grn", { poId: "PO-1" }, h);
    await send("/api/grn", { poId: "PO-1" }, h);
    assert.equal(runs(), 2, `status ${status}`);
    assert.equal(keys(db).length, 0, `status ${status}`);
  }
});

const TARGETS = [
  ["src/api/routes/delivery-orders.ts", 'app.post("/", idempotent(), async (c) => {'],
  ["src/api/routes/grn.ts", 'app.post("/", idempotent(), async (c) => {'],
  ["src/api/routes/purchase-invoices.ts", 'app.post("/", idempotent(), async (c) => {'],
  ["src/api/routes/consignment-notes.ts", 'app.post("/:id/convert-to-invoice", idempotent(), async (c) => {'],
  ["src/api/routes/purchase-returns.ts", 'app.post("/", idempotent(), async (c) => {'],
  ["src/api/routes/delivery-returns.ts", 'app.post("/", idempotent(), async (c) => {'],
];

for (const [file, route] of TARGETS) {
  test(`R10 wiring: ${file} create route carries idempotent()`, () => {
    const src = readFileSync(file, "utf8");
    assert.ok(src.includes(route), `expected: ${route}`);
    assert.match(src, /import \{ idempotent \} from "\.\.\/lib\/idempotency";/);
  });
}

test("R10: a retry while the first attempt runs gets the in-flight 409", needsSqlite, async () => {
  const db = makeDb();
  let release;
  const gate = new Promise((r) => (release = r));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("orgId", "org-a");
    await next();
  });
  app.post("/api/grn", idempotent(), async (c) => {
    await gate;
    return c.json({ success: true }, 201);
  });
  const send = () =>
    app.request(
      "/api/grn",
      { method: "POST", headers: { "idempotency-key": "k1" }, body: "{}" },
      {},
    );
  const first = send();
  await new Promise((r) => setTimeout(r, 10));
  const second = await send();
  assert.equal(second.status, 409);
  assert.equal(second.headers.get("idempotency-in-flight"), "true");
  assert.equal((await second.json()).inFlight, true);
  release();
  assert.equal((await first).status, 201);
});

test("R10: a thrown handler (app.onError → 500) clears the marker", needsSqlite, async () => {
  const db = makeDb();
  let runs = 0;
  const app = new Hono();
  app.onError((_e, c) => c.json({ success: false }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    await next();
  });
  app.post("/api/grn", idempotent(), async () => {
    runs += 1;
    throw new Error("boom");
  });
  const send = () =>
    app.request(
      "/api/grn",
      { method: "POST", headers: { "idempotency-key": "k1" }, body: "{}" },
      {},
    );
  assert.equal((await send()).status, 500);
  assert.equal((await send()).status, 500);
  assert.equal(runs, 2);
  assert.equal(keys(db).length, 0);
});

// --- the key lives in the database (2026-12-27) ---------------------------

/** One route over `db`, with a handler of the test's own. */
function route(db, handler, env = {}) {
  const app = new Hono();
  app.onError((_e, c) => c.json({ success: false }, 500));
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "org-a");
    await next();
  });
  app.post("/api/grn", idempotent(), handler);
  return (body = {}) =>
    app.request("/api/grn", { method: "POST", headers: { "idempotency-key": "k1" }, body: JSON.stringify(body) }, env);
}

test("twenty equal requests at the same moment: the handler runs once", needsSqlite, async () => {
  const db = makeDb();
  let runs = 0;
  // On Postgres each request has a connection of its own, as on live.
  const handles = Array.from({ length: 20 }, (_, i) => (db.postgres && i < 5 ? db.postgres.another() : db.DB));
  const answers = await Promise.all(
    handles.map((h) =>
      route(h, async (c) => {
        runs += 1;
        await new Promise((r) => setTimeout(r, 50));
        return c.json({ success: true, data: { id: "GRN-1" } }, 201);
      })({ poId: "PO-1" }),
    ),
  );
  assert.equal(runs, 1);
  assert.equal(answers.filter((a) => a.status === 201 && !a.headers.get("idempotency-replay")).length, 1);
  for (const a of answers) {
    if (a.status === 201) assert.equal((await a.json()).data.id, "GRN-1");
    else assert.equal((await a.json()).inFlight, true);
  }
  assert.equal(keys(db).length, 1);
});

test("a save does not wait for the key store: no write, no delete", needsSqlite, async () => {
  const never = () => new Promise(() => {});
  const db = makeDb();
  let asked = 0;
  const kv = { get: async () => (asked++, null), put: never, delete: never };
  for (const status of [500, 201]) assert.equal((await route(db.DB, (c) => c.json({}, status), { SESSION_CACHE: kv })()).status, status);
  assert.ok(asked <= 2);
});

test("a claim nobody finished is free again after five minutes, an answer after a day", needsSqlite, async (t) => {
  const at = Date.parse("2027-02-01T01:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const db = makeDb();
  let runs = 0;
  const send = route(db.DB, (c) => c.json({ run: ++runs }, 201));
  await send();
  const [{ k, body_hash }] = keys(db).map((r) => ({ k: r.k, body_hash: r.body_hash ?? r.bodyHash }));
  db.sqlite.prepare("UPDATE idempotency_keys SET state = 'pending', status = NULL, body = NULL, finished_at = NULL WHERE k = ?").run(k);
  t.mock.timers.setTime(at + 4 * 60_000);
  assert.equal((await send()).status, 409);
  t.mock.timers.setTime(at + 6 * 60_000);
  assert.deepEqual(await (await send()).json(), { run: 2 });
  t.mock.timers.setTime(at + 23 * 3600_000);
  assert.equal((await send()).headers.get("idempotency-replay"), "true");
  t.mock.timers.setTime(at + 25 * 3600_000);
  assert.deepEqual(await (await send({ other: "body" })).json(), { run: 3 });
  assert.notEqual(keys(db)[0].body_hash ?? keys(db)[0].bodyHash, body_hash);

  assert.equal(await pruneIdempotencyKeys(db.DB), 0, "what can still be asked for stays");
  t.mock.timers.setTime(at + 50 * 3600_000);
  assert.equal(await pruneIdempotencyKeys(db.DB), 1);
});

test("a slow handler whose claim was taken over does not touch the new one", needsSqlite, async () => {
  const db = makeDb();
  let runs = 0;
  const send = route(db.DB, async (c) => {
    runs += 1;
    if (runs > 1) return c.json({ second: true }, 201);
    db.sqlite.exec("UPDATE idempotency_keys SET started_at = '2020-01-01T00:00:00.000Z'");
    assert.equal((await send()).status, 201);
    return c.json({ success: false }, 500);
  });
  assert.equal((await send()).status, 500);
  assert.deepEqual(await (await send()).json(), { second: true });
  assert.equal(runs, 2);
});

test("a table that cannot be used does not stop the save", async () => {
  const broken = { bind: () => broken, first: async () => { throw new Error("down"); }, all: async () => { throw new Error("down"); }, run: async () => { throw new Error("down"); } };
  const send = route({ prepare: () => broken }, (c) => c.json({ success: true }, 201));
  assert.equal((await send()).status, 201);
});

test("the key is taken but its holder cannot be read: wait, never a second run", needsSqlite, async () => {
  const db = makeDb();
  let runs = 0;
  const handler = (c) => c.json({ run: ++runs }, 201);
  await route(db.DB, handler)();
  const fails = { bind: () => fails, first: async () => { throw new Error("blip"); } };
  const DB = { ...db.DB, prepare: (sql) => (/^SELECT state/.test(sql) ? fails : db.DB.prepare(sql)) };
  const res = await route(DB, handler)();
  assert.deepEqual([res.status, (await res.json()).inFlight, runs], [409, true, 1]);
});

test("an answer too long to keep: the retry hears it was saved; a long refusal is asked again", needsSqlite, async () => {
  const long = "x".repeat(250_000);
  for (const status of [201, 400]) {
    const db = makeDb();
    let runs = 0;
    const send = route(db.DB, (c) => c.json({ success: status < 300, long, run: ++runs }, status));
    assert.equal((await (await send()).json()).long.length, long.length, "the first answer arrives whole");
    const retry = await send();
    if (status === 201) {
      assert.equal(retry.status, 409);
      const body = await retry.json();
      assert.deepEqual([body.alreadySaved, body.inFlight, runs], [true, undefined, 1]);
    } else assert.deepEqual([retry.status, runs], [400, 2]);
  }
});

test("a retry across the release finds the first answer in the old store, until 30 December", needsSqlite, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-28T10:00:00+08:00") });
  const db = makeDb();
  let runs = 0;
  const handler = (c) => c.json({ run: ++runs }, 201);
  await route(db.DB, handler)();
  const bodyHash = keys(db)[0].body_hash ?? keys(db)[0].bodyHash;
  db.sqlite.exec("DELETE FROM idempotency_keys");
  const asked = [];
  const kv = { get: async (k) => (asked.push(k), { state: "complete", bodyHash, status: 201, body: { run: "before the release" } }) };
  const send = route(db.DB, handler, { SESSION_CACHE: kv });
  assert.deepEqual(await (await send()).json(), { run: "before the release" });
  assert.deepEqual([runs, asked, keys(db).length], [1, ["idem:org-a:POST /api/grn:k1"], 0]);
  t.mock.timers.setTime(Date.parse("2026-12-30T00:00:00+08:00"));
  assert.deepEqual(await (await send()).json(), { run: 2 });
  assert.equal(asked.length, 1, "nobody waits for it any more");
});

// Client half: when the key must survive (the attempt is unresolved).
const { serverAnswered, resultAnswered } = await import(
  pathToFileURL(resolve(process.cwd(), "src/lib/idempotency-key.ts")).href
);
const { FetchJsonError } = await import(
  pathToFileURL(resolve(process.cwd(), "src/lib/fetch-json.ts")).href
);

test("R10 client: no answer, 5xx and the in-flight 409 keep the key", () => {
  assert.equal(serverAnswered(new FetchJsonError("t", 0, "/api/grn")), false);
  assert.equal(serverAnswered(new FetchJsonError("t", 502, "/api/grn")), false);
  assert.equal(serverAnswered(new FetchJsonError("t", 409, "/api/grn", { inFlight: true })), false);
  assert.equal(serverAnswered(new TypeError("Failed to fetch")), false);
  assert.equal(resultAnswered({ ok: false, status: 0, body: null }), false);
  assert.equal(resultAnswered({ ok: false, status: 409, body: { inFlight: true } }), false);
  assert.equal(
    resultAnswered(new Response("{}", { status: 409, headers: { "idempotency-in-flight": "true" } })),
    false,
  );
  assert.equal(resultAnswered(new Response("{}", { status: 524 })), false);
});

test("R10 client: success and real 4xx answers drop the key", () => {
  assert.equal(serverAnswered(new FetchJsonError("v", 400, "/api/grn")), true);
  assert.equal(serverAnswered(new FetchJsonError("cap", 409, "/api/grn", { error: "over-return" })), true);
  assert.equal(serverAnswered(new FetchJsonError("m", 422, "/api/grn")), true);
  assert.equal(resultAnswered(new Response("{}", { status: 201 })), true);
  assert.equal(resultAnswered(new Response("{}", { status: 409 })), true);
  assert.equal(resultAnswered({ ok: true, status: 201, body: {} }), true);
  assert.equal(resultAnswered({ success: true, data: { id: "DO-1" } }), true);
});

test("R10 client: the PI scan uploads its source PDF once per card", () => {
  const src = readFileSync("src/components/scan-supplier-modal.tsx", "utf8");
  assert.match(src, /let fileId = piSourceFileIds\.current\.get\(card\.id\);/);
});
