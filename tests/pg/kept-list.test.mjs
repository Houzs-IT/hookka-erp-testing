// The stored production lists (routes/production-orders/kept-list.ts) on real Postgres:
// a copy renewed order by order has to be, byte for byte, what a build from scratch
// gives, whatever was written in between and by whom.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { confirmOrder, openDb, seed } from "../_spare-wip-db.mjs";
import { mapKv, unzip, zip } from "../_map-kv.mjs";
import { pick, rnd, sheetEdits } from "./_sheet-edits.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { Hono } = await import("hono");
const { default: routes } = await import("../../src/api/routes/production-orders.ts");
const { invalidateProductionListCaches } = await import("../../src/api/lib/po-list-cache.ts");
const { keptMarksSql } = await import("../../src/api/routes/production-orders/kept-list.ts");

const OPEN = "fields=minimal&excludeCompleted=true";
const LISTS = {
  "Fab Cut": `${OPEN}&dept=FAB_CUT`,
  "Fab Sew": `${OPEN}&dept=FAB_SEW`,
  Upholstery: `${OPEN}&dept=UPHOLSTERY`,
  "one day of Packing": `${OPEN}&dept=PACKING&dueFrom=2026-12-01&dueTo=2026-12-31&cat=SOFA`,
  Overview: OPEN,
  Planning: `${OPEN}&include=jobCards-lite`,
  "Planning's minutes": `${OPEN}&include=jobCards-lite&planning=load`,
  "Planning's people": `${OPEN}&include=jobCards-lite&planning=people&dept=FAB_SEW`,
  "Planning's tracker": `${OPEN}&include=jobCards-lite&planning=tracker`,
  "every order without cards": "fields=minimal&include=",
};

async function factory() {
  const db = openDb();
  seed(db);
  // Fabric on every cut, so that the metres on the Fab Cut cards are not all empty.
  db.raw.exec(`UPDATE bom_templates SET wip_components = replace(wip_components, '"processes":[{"deptCode":"FAB_CUT"', '"materials":[{"autoDetect":"FABRIC","qty":1.37}],"processes":[{"deptCode":"FAB_CUT"')`);
  const orders = [];
  const add = async (kind = rnd(3)) => {
    const id = `T${orders.length}`;
    const sofa = ["1A(LHF)", "1NA", "2A(RHF)"].slice(0, 1 + rnd(3)).map((m) => ({ code: `5530-${m}`, size: "28", fabric: `PC${rnd(3)}`, special: pick(["", 'Extend Down 5"']) }));
    const beds = Array.from({ length: 1 + rnd(2) }, () => ({ code: pick(["1003-(K)", "1007-(Q)", "2008-(SS)"]), divan: 8, gap: 10, leg: 2, fabric: `BF${rnd(3)}`, qty: 1 + rnd(2) }));
    orders.push(id);
    await confirmOrder(db, id, kind === 0 ? beds : kind === 1 ? sofa : [...sofa, ...beds], { source: kind === 2 && rnd(2) ? "CO" : "SO" });
  };
  for (let i = 0; i < 9; i++) await add(i % 3);
  // Two sales orders under one company number: their sofas are cut together.
  db.raw.exec(`
    UPDATE production_orders SET company_so_id = 'SO-T1', fabric_code = 'PC0' WHERE sales_order_id IN ('T1', 'T4');
    INSERT INTO consignment_orders (id, customer_co_id, customer_id, customer_name, status) SELECT DISTINCT consignment_order_id, 'their ' || consignment_order_id, 'c1', 'C', 'CONFIRMED' FROM production_orders WHERE consignment_order_id <> '';
    INSERT INTO production_lead_times_history (id, category, dept_code, days, effective_from, created_at) VALUES ('l1', 'SOFA', 'WOOD_CUT', 9, '2026-01-01', '2026-01-01')`);
  return { db, add };
}

function appOver(db) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", c.req.header("x-org") ?? "hookka");
    c.set("userId", c.req.header("x-user") ?? "reader");
    c.set("userRole", c.req.header("x-role") ?? "SUPER_ADMIN");
    await next();
  });
  app.post("/write", async (c) => {
    await invalidateProductionListCaches(c, "hookka");
    return c.text("ok");
  });
  app.route("/po", routes);
  const call = async (path, kv, init = {}) => {
    const later = [];
    const res = await app.request(path, init, { SESSION_CACHE: kv }, { waitUntil: (p) => later.push(p), passThroughOnException() {} });
    const text = await res.text();
    for (let n = 0; n < later.length; n++) await later[n];
    return { status: res.status, text, xCache: res.headers.get("X-Cache"), tag: res.headers.get("ETag")?.replaceAll('"', "") };
  };
  return {
    list: (query, kv, init) => call(`/po?${query}`, kv, init),
    wrote: (kv, user = "somebody") => call("/write", kv, { method: "POST", headers: { "x-user": user } }),
  };
}

/** Console errors while `run` runs. */
async function errorsOf(run) {
  const said = [];
  const { error } = console;
  console.error = (...a) => said.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(" "));
  try { await run(); } finally { console.error = error; }
  return said;
}

const EDITS = sheetEdits();

test("a renewed copy is the same, byte for byte, as a list built from scratch", { timeout: 600_000 }, async (t) => {
  const { db, add } = await factory();
  const app = appOver(db);
  const kv = mapKv();
  const last = {};
  for (const [name, query] of Object.entries(LISTS)) last[name] = await app.list(query, kv);
  assert.ok(JSON.parse(last.Overview.text).total > 10);
  assert.match(last["Fab Cut"].text, /"fabricUsageMeters":[1-9]/);

  const names = Object.keys(EDITS);
  let partly = 0;
  const errors = await errorsOf(async () => {
    for (let round = 0; round < names.length + 12; round++) {
      // Every edit once by itself, then some together.
      const now = round < names.length ? [names[round]] : [pick(names), pick(names), pick(names)];
      for (const e of now) db.raw.exec(EDITS[e]());
      if (round % 9 === 8) await add();
      await app.wrote(kv);
      for (const [name, query] of Object.entries(LISTS)) {
        const at = `${name}, after: ${now.join(" + ")}`;
        const before = last[name];
        const shown = await app.list(query, kv);
        assert.equal(shown.xCache, "STALE", at);
        assert.equal(shown.text, before.text, `${at}: the copy at hand comes at once`);
        const renewed = await app.list(query, kv);
        assert.equal(renewed.xCache, "HIT", at);
        const scratch = await app.list(query, mapKv());
        assert.equal(scratch.xCache, "MISS", at);
        // The lists nobody keeps are read by the code from before the stored copies.
        const plain = await app.list(query, mapKv(), { headers: { "x-role": "SALES" } });
        if (plain.text !== scratch.text) assert.fail(`${at}, read without the store: ${firstDifference(scratch.text, plain.text)}`);
        if (renewed.text !== scratch.text) assert.fail(`${at}: ${firstDifference(renewed.text, scratch.text)}`);
        assert.equal(renewed.tag, scratch.tag, at);
        const poll = await app.list(`${query}&ifVersion=${renewed.tag}`, kv);
        assert.equal(JSON.parse(poll.text).unchanged, true, at);
        if (renewed.text !== before.text) partly++;
        last[name] = renewed;
      }
    }
  });
  assert.deepEqual(errors, []);
  assert.ok(partly > 60, `only ${partly} of the renewals had something to change`);
  t.diagnostic(`${partly} renewals changed something`);
});

function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `…${a.slice(Math.max(0, i - 80), i + 60)} | …${b.slice(Math.max(0, i - 80), i + 60)}`;
}

// The marks cover these rows; what is shared by many orders is compared as a whole.
const COVERED = new Set([
  "production_orders", "job_cards", "piece_pics", "sales_orders", "consignment_orders",
  "bom_templates", "production_lead_times_history",
  "spare_wip_use_cards", "spare_wip_uses", "spare_wip_moves", "spare_wip", "work_order_cards", "dead_stock_orders", "stock_allocations",
]);

test("a line is made of nothing the marks do not cover", { timeout: 120_000 }, async () => {
  const { db } = await factory();
  for (const e of ["a piece of dead stock finishes a card", "the maker of a dead stock piece becomes known", "a finished order becomes dead stock", "dead stock is given out"]) db.raw.exec(EDITS[e]());
  const app = appOver(db);
  const prepare = db.prepare;
  const read = new Set();
  db.prepare = (sql) => {
    const own = new Set([...sql.matchAll(/(?:\bWITH|,)\s+(\w+) AS (?:MATERIALIZED )?\(/gi)].map((m) => m[1]));
    for (const [, name] of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)) if (!own.has(name)) read.add(name.toLowerCase());
    return prepare(sql);
  };
  for (const query of Object.values(LISTS)) await app.list(query, mapKv());
  const permissions = new Set(["information_schema", "pg_indexes", "role_permissions", "permissions", "users", "user_permissions", "roles", "user_roles", "user_customer_scope"]);
  assert.deepEqual([...read].filter((x) => !COVERED.has(x) && !permissions.has(x)), [], "add the table to the marks in kept-list.ts, then here");
  for (const needed of ["production_orders", "job_cards", "piece_pics", "stock_allocations", "work_order_cards"]) assert.ok(read.has(needed), needed);
});

test("a release and an hour each bring a whole build, which finds what the marks missed", { timeout: 120_000 }, async () => {
  const { db } = await factory();
  const app = appOver(db);
  const kv = mapKv();
  const query = LISTS["Fab Sew"];
  const good = await app.list(query, kv);
  const key = [...kv.held.keys()].find((k) => k.startsWith("pos:kept:"));
  const spoil = async (metadata = {}) => {
    const held = kv.held.get(key);
    const [body, index] = (await unzip(held.bytes)).split("\n");
    kv.held.set(key, { bytes: await zip(`${body.replace('"customerName":"C"', '"customerName":"X"')}\n${index}`), metadata: { ...held.metadata, ...metadata } });
  };
  // A line that is wrong although its mark is right: by difference it stays.
  await spoil();
  await app.wrote(kv);
  assert.deepEqual(await errorsOf(() => app.list(query, kv)), []);
  assert.notEqual((await app.list(query, kv)).text, good.text);
  // The next release builds it whole behind the first answer, and says so.
  kv.held.get(key).metadata.c = "another release";
  const said = await errorsOf(async () => assert.equal((await app.list(query, kv)).xCache, "STALE"));
  assert.match(said.join(), /1 orders changed without their mark moving/);
  assert.equal((await app.list(query, kv)).text, good.text);
  // So does a copy whose lines were carried over for more than an hour.
  await spoil();
  const { now } = Date;
  Date.now = () => now() + 3_700_000;
  try {
    const late = await errorsOf(async () => assert.equal((await app.list(query, kv)).xCache, "MISS", "an hour old: renewed while the reader waits"));
    assert.match(late.join(), /1 orders changed without their mark moving/);
    assert.equal((await app.list(query, kv)).text, good.text);
  } finally {
    Date.now = now;
  }
});

test("a save while the list is being read ends in the next copy, not lost", { timeout: 120_000 }, async () => {
  const { db } = await factory();
  const app = appOver(db);
  const kv = mapKv();
  const query = LISTS["Fab Sew"];
  await app.list(query, kv);
  db.raw.exec(EDITS["an order gets another date"]());
  await app.wrote(kv);
  // The scan lands between the marks and the orders of the renewal.
  const batch = db.batch;
  let reads = 0;
  db.batch = async (list) => {
    const out = await batch(list);
    if (++reads === 1) {
      db.raw.exec("UPDATE job_cards SET pic1_name = 'Late'");
      await app.wrote(kv);
    }
    return out;
  };
  await app.list(query, kv);
  db.batch = batch;
  assert.ok(reads > 1);
  await app.list(query, kv); // sees another version: renews once more
  const settled = await app.list(query, kv);
  assert.equal(settled.xCache, "HIT");
  assert.equal(settled.text, (await app.list(query, mapKv())).text);
  assert.match(settled.text, /"pic1Name":"Late"/);
});

// Several sheets ask while scans are being saved: nobody may be left with a list that
// misses a scan once everybody has stopped.
test("sheets that ask while scans are saved all end with every scan", { timeout: 300_000 }, async () => {
  const { db } = await factory();
  const app = appOver(db);
  const kv = mapKv();
  const lists = [LISTS["Fab Cut"], LISTS["Fab Sew"], LISTS.Overview];
  for (const query of lists) await app.list(query, kv);
  const cards = db.raw.prepare("SELECT id FROM job_cards ORDER BY id").all().map((r) => r.id);
  for (let round = 0; round < 12; round++) {
    const scan = async (k) => {
      const id = cards[(round * 7 + k * 13) % cards.length];
      await db.prepare("UPDATE job_cards SET pic1Name = ?, status = 'COMPLETED' WHERE id = ?").bind(`Round ${round}.${k}`, id).run();
      await app.wrote(kv, `scanner ${k}`);
      // Whoever saved sees it in the next answer, whatever the others are doing.
      const mine = await app.list(LISTS.Overview, kv, { headers: { "x-user": `scanner ${k}` } });
      assert.ok(mine.text.includes(`"pic1Name":"Round ${round}.${k}"`), `round ${round}: scanner ${k} does not see the own scan`);
    };
    await Promise.all([scan(1), ...lists.map((q) => app.list(q, kv)), scan(2), ...lists.map((q) => app.list(q, kv))]);
    for (const query of lists) {
      await app.list(query, kv);
      const settled = await app.list(query, kv);
      assert.equal(settled.xCache, "HIT");
      const scratch = await app.list(query, mapKv());
      if (settled.text !== scratch.text) assert.fail(`round ${round}, ${query}: ${firstDifference(settled.text, scratch.text)}`);
    }
  }
});

test("another company's orders are on no list but its own", { timeout: 120_000 }, async () => {
  const { db } = await factory();
  const app = appOver(db);
  const kv = mapKv();
  db.raw.exec(`UPDATE production_orders SET org_id = 'other' WHERE sales_order_id = 'T0'; UPDATE job_cards SET org_id = 'other' WHERE production_order_id IN (SELECT id FROM production_orders WHERE org_id = 'other')`);
  const own = db.raw.prepare("SELECT id FROM production_orders WHERE org_id = 'other' ORDER BY id").all().map((r) => r.id);
  assert.ok(own.length > 0);
  const theirs = { headers: { "x-org": "other" } };
  const ids = (reply) => JSON.parse(reply.text).data.map((o) => o.id).sort();
  for (const query of [LISTS.Overview, LISTS["Fab Cut"]]) {
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(ids(await app.list(query, kv, theirs)), own);
      assert.equal(ids(await app.list(query, kv)).some((id) => own.includes(id)), false);
    }
  }
});

test("the marks are one statement over the list's own orders", () => {
  const { sql, binds } = keptMarksSql("hookka", { filter: { deptFilter: "WOOD_CUT", excludeCompleted: true }, cards: true, lite: false });
  assert.equal((sql.match(/\?/g) ?? []).length, binds.length);
});
