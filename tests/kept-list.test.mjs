// The stored production lists (routes/production-orders/kept-list.ts): who gets the
// stored copy, who waits for a new one, and that no copy is shown for longer than five
// minutes without a look at the database. SQLite has no xmin, so here every renewal
// builds the whole list; renewing order by order is tested on Postgres in
// tests/pg/kept-list.test.mjs. All names are made up.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { confirmOrder, hasSqlite } from "./_spare-wip-db.mjs";
import { openWorkOrderDb } from "./_work-order-db.mjs";
import { mapKv } from "./_map-kv.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { Hono } = await import("hono");
const { default: routes } = await import("../src/api/routes/production-orders.ts");
const { invalidateProductionListCaches } = await import("../src/api/lib/po-list-cache.ts");

const SHEET = "/po?fields=minimal&excludeCompleted=true&dept=WEBBING";

async function world() {
  const db = openWorkOrderDb();
  if (!process.env.PG_TEST_URL) {
    for (const col of ["piece_pics ADD org_id TEXT DEFAULT 'hookka'", "consignment_orders ADD customer_co_id TEXT", "consignment_orders ADD customer_id TEXT", "consignment_orders ADD hold_reason TEXT",
      "consignment_orders ADD held_by TEXT", "consignment_orders ADD held_at TEXT", "customers ADD salesperson_user_id TEXT"]) db.raw.exec(`ALTER TABLE ${col}`);
  }
  await confirmOrder(db, "T1", [{ code: "1003-(K)", divan: 8, gap: 10, leg: 2 }]);
  const kv = mapKv();
  const asked = [];
  let duringRead = null;
  const { prepare } = db;
  db.prepare = (sql) => {
    asked.push(sql);
    if (/FROM job_cards/.test(sql)) { const act = duringRead; duringRead = null; act?.(); }
    return prepare.call(db, sql);
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", c.req.header("x-org") ?? "hookka");
    c.set("userId", c.req.header("x-user") ?? "reader");
    c.set("userRole", c.req.header("x-role") ?? "SUPER_ADMIN");
    await next();
  });
  app.post("/saved", async (c) => {
    await invalidateProductionListCaches(c, "hookka");
    return c.text("ok");
  });
  app.route("/po", routes);
  const call = async (path, user, { behind = true, ...init } = {}) => {
    asked.length = 0;
    const later = [];
    const res = await app.request(path, { ...init, headers: { ...(user && { "x-user": user }), ...init.headers } }, { SESSION_CACHE: kv }, { waitUntil: (p) => later.push(p), passThroughOnException() {} });
    const text = await res.text();
    if (path !== "/saved") assert.equal(res.status, 200, text.slice(0, 300));
    const rowsRead = asked.filter((sql) => /FROM (production_orders|job_cards)/.test(sql)).length;
    if (behind) for (let i = 0; i < later.length; i++) await later[i];
    return { text, rowsRead, xCache: res.headers.get("X-Cache"), tag: res.headers.get("ETag")?.replaceAll('"', "") };
  };
  return {
    db, kv, call,
    list: (user, init) => call(SHEET, user, init),
    /** The office gives the order's cards another person; `user` null = nobody was told. */
    save: async (name, user = "office") => {
      db.raw.prepare("UPDATE job_cards SET pic1_name = ?").run(name);
      if (user) await call("/saved", user, { method: "POST" });
    },
    whileReading: (act) => { duringRead = act; },
  };
}
const t = (name, run) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const { error } = console;
  if (!process.env.SHOW) console.error = () => {}; // SQLite cannot read the marks, and some tests break the store on purpose
  const { now } = Date;
  let ahead = 0;
  Date.now = () => now() + ahead;
  try { await run((ms) => (ahead += ms)); } finally { console.error = error; Date.now = now; }
});

t("an open sheet is answered from the stored copy without reading an order", async () => {
  const w = await world();
  const first = await w.list();
  assert.equal(first.xCache, "MISS");
  assert.match(first.text, /"departmentCode":"WEBBING"/);
  const again = await w.list();
  assert.deepEqual([again.xCache, again.rowsRead, again.text], ["HIT", 0, first.text]);
  const poll = await w.call(`${SHEET}&ifVersion=${first.tag}`);
  assert.deepEqual([poll.rowsRead, JSON.parse(poll.text).unchanged], [0, true]);
  assert.equal([...w.kv.held.keys()].filter((k) => k.startsWith("pos:kept:")).length, 1, "what the caller holds must not split the copy");
});

t("after a save the others get the last copy at once, and the new one next", async (later) => {
  const w = await world();
  const before = await w.list();
  later(1000);
  await w.save("New Person");
  const poll = await w.list("reader");
  assert.deepEqual([poll.xCache, poll.rowsRead, poll.text], ["STALE", 0, before.text]);
  const next = await w.list("reader");
  assert.equal(next.xCache, "HIT");
  assert.match(next.text, /"pic1Name":"New Person"/);
});

t("Hold and Resume show on the sheet at once", async (later) => {
  const w = await world();
  const statuses = async (user) => JSON.parse((await w.list(user)).text).data.map((o) => o.status);
  const [id] = JSON.parse((await w.list("office")).text).data.map((o) => o.id);
  for (const [action, status] of [["hold", "ON_HOLD"], ["resume", "PENDING"]]) {
    later(1000);
    await w.call(`/po/${id}/${action}`, "office", { method: "POST" });
    assert.ok((await statuses("office")).includes(status), `${action}: whoever pressed it`);
    await w.list("reader");
    assert.ok((await statuses("reader")).includes(status), `${action}: the others`);
  }
});

t("whoever saved waits for the new list and is never shown the one from before", async (later) => {
  const w = await world();
  await w.list("office");
  later(1000);
  await w.save("New Person", "office");
  const mine = await w.list("office", { behind: false });
  assert.equal(mine.xCache, "MISS");
  assert.match(mine.text, /"pic1Name":"New Person"/);
});

// 24 June 2026: the refresh behind the answer failed silently, and a sheet showed
// yesterday's cards for a day.
t("when the renewals fail, the old list is shown for five minutes at most", async (later) => {
  const w = await world();
  await w.list();
  const { put } = w.kv;
  w.kv.put = async (key, ...rest) => { if (key.startsWith("pos:kept:")) throw new Error("the store is down"); return put(key, ...rest); };
  later(1000);
  await w.save("New Person");
  later(200_000);
  assert.doesNotMatch((await w.list("reader")).text, /New Person/);
  later(100_000);
  const after = await w.list("reader");
  assert.equal(after.xCache, "MISS");
  assert.match(after.text, /"pic1Name":"New Person"/);
});

t("a change nobody announced is on the sheet after five minutes at most", async (later) => {
  const w = await world();
  await w.list();
  await w.save("Straight Into The Table", null);
  later(299_000);
  assert.equal((await w.list()).xCache, "HIT");
  later(2_000);
  assert.match((await w.list()).text, /"pic1Name":"Straight Into The Table"/);
});

// BUG-2026-09-23-196: a fix added a field to the lines, and the pages went on getting
// lists stored by the release before it.
t("a copy whose lines have other fields is not used, not even once", async () => {
  const w = await world();
  const first = await w.list();
  const [key] = [...w.kv.held.keys()].filter((k) => k.startsWith("pos:kept:"));
  const { metadata } = w.kv.held.get(key);
  assert.equal(JSON.stringify(metadata).length < 1024, true, "the store takes 1024 bytes of metadata");
  metadata.f = "the fields of the last release";
  const next = await w.list();
  assert.deepEqual([next.xCache, next.text], ["MISS", first.text]);
  assert.ok(next.rowsRead > 0);
  assert.equal((await w.list()).xCache, "HIT");
});

t("another company gets its own list", async (later) => {
  const w = await world();
  await w.list();
  const theirs = await w.list("reader", { headers: { "x-org": "other" } });
  assert.deepEqual([theirs.xCache, JSON.parse(theirs.text).total], ["MISS", 0]);
  later(1000);
  await w.save("New Person", "office");
  assert.equal((await w.list("reader", { headers: { "x-org": "other" } })).xCache, "HIT", "a save here is none of their business");
  assert.equal(JSON.parse((await w.list()).text).total, 1);
});

// BUG-2026-10-16-295: the copy was stamped with the version read after the build.
t("a save while the list is being read does not pass for shown", async (later) => {
  const w = await world();
  w.whileReading(() => w.kv.held.set("pos:version:hookka", { bytes: new TextEncoder().encode(String(Date.now() + 5)), metadata: null }));
  await w.list();
  later(1000);
  assert.equal((await w.list()).xCache, "STALE", "the copy says it is as new as the save that came after it was read");
  assert.equal((await w.list()).xCache, "HIT");
});

// BUG-2026-10-16-296: the key names no user, so a list narrowed to one salesperson's
// customers must neither be stored nor be answered from the store.
t("a salesperson's own list never meets the stored one", async () => {
  const w = await world();
  await w.db.raw.exec("DELETE FROM customers; INSERT INTO customers (id, name, salesperson_user_id) VALUES ('c1', 'C', 'somebody else'); UPDATE sales_orders SET customer_id = 'c1'");
  const sales = { headers: { "x-role": "SALES" } };
  const own = await w.list("sales", sales);
  assert.equal(JSON.parse(own.text).data.length, 0);
  assert.deepEqual([...w.kv.held.keys()].filter((k) => k.startsWith("pos:")), []);
  assert.equal(JSON.parse((await w.list("office")).text).data.length, 1);
  const page = await w.call(`${SHEET}&page=1&limit=50`, "sales", sales);
  assert.equal(JSON.parse(page.text).data.length, 0);
  assert.equal(JSON.parse((await w.list("sales", sales)).text).data.length, 0);
});
