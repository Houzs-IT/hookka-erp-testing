// The nine reference lists are cached under a version per table. Each one must
// read fresh straight after an edit: a missed bump would serve a day-old list to
// every form. Real routes, real SupabaseAdapter, fake postgres and KV.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { SupabaseAdapter } from "../src/api/lib/supabase-compat.ts";
import { refWriteTracker, writtenTables } from "../src/api/lib/ref-cache.ts";

function fakeKv() {
  const m = new Map();
  return {
    m,
    store: true, // false: a test looks at the answer before what runs behind it
    async get(key, opts) {
      const v = m.get(key);
      if (v === undefined) return null;
      return opts?.type === "json" ? JSON.parse(v) : v;
    },
    async put(key, value) {
      m.set(key, value);
    },
    async delete(key) {
      m.delete(key);
    },
  };
}

// Rows per table. An UPDATE of a table renames its first row.
function fakePg(state) {
  const log = [];
  const versions = new Map();
  const inTx = []; // what went through BEGIN, so past Hyperdrive's read cache
  const unsafe = async (q, params = []) => {
    log.push(q);
    let rows = [];
    if (/INSERT INTO ref_versions/.test(q)) {
      for (let i = 0; i < params.length; i += 2) versions.set(params[i], params[i + 1]);
      return Object.assign([], { count: params.length / 2 });
    }
    if (/FROM ref_versions/.test(q)) {
      rows = params.filter((t) => versions.has(t)).map((t) => ({ tableName: t, version: versions.get(t) }));
      return Object.assign(rows, { count: rows.length });
    }
    const upd = /^\s*UPDATE\s+(\w+)/i.exec(q);
    const sel = /^\s*SELECT[\s\S]*?\bFROM\s+(\w+)/i.exec(q);
    let count = 0;
    if (upd && params[0] === "edit" && state[upd[1]]?.[0]) {
      state[upd[1]][0].name = state[upd[1]][0].displayName = params[1];
      count = 1;
    } else if (upd && params[0] === "edit") {
      count = 1;
    } else if (sel) {
      rows = structuredClone(state[sel[1]] ?? []);
      count = rows.length;
    }
    return Object.assign(rows, { count });
  };
  const txUnsafe = (q, params) => {
    inTx.push(q);
    return unsafe(q, params);
  };
  const tx = { unsafe: txUnsafe, savepoint: (f) => f({ unsafe: txUnsafe }) };
  const sql = { unsafe, begin: async (fn) => fn(tx) };
  return { sql, log, inTx, versions };
}

async function harness(state) {
  const kv = fakeKv();
  const pg = fakePg(state);
  const app = new Hono();
  app.use("*", async (c, next) => {
    const db = new SupabaseAdapter(pg.sql);
    const writes = refWriteTracker(db);
    db.onWrite = writes.onWrite;
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    c.set("orgId", "hookka");
    try {
      await next();
    } finally {
      await writes.flush();
    }
  });
  for (const name of ["users", "organisations", "departments", "workers", "fabrics", "suppliers", "customers", "products", "kpi"]) {
    app.route(`/api/${name}`, (await import(`../src/api/routes/${name}.ts`)).default);
  }
  app.post("/edit/:table", async (c) => {
    await c.var.DB.prepare(`UPDATE ${c.req.param("table")} SET name = ? WHERE id = ?`)
      .bind("edit", c.req.query("name") ?? "x")
      .run();
    return c.json({ ok: true });
  });
  const env = { SESSION_CACHE: kv };
  const later = [];
  const ctx = { waitUntil: (p) => later.push(p), passThroughOnException() {} };
  const get = async (path) => {
    const res = await app.request(path, {}, env, ctx);
    if (kv.store) while (later.length) await later.shift();
    assert.equal(res.status, 200, `${path} -> ${res.status}`);
    return res.json();
  };
  const edit = (table, name) => app.request(`/edit/${table}?name=${name}`, { method: "POST" }, env);
  const reads = (table) => pg.log.filter((q) => new RegExp(`^\\s*SELECT[\\s\\S]*?\\bFROM\\s+${table}\\b`, "i").test(q)).length;
  return { get, edit, reads, pg, kv };
}

const row = { id: "r1", code: "C1", name: "Before", displayName: "Before", email: "a@example.test", status: "ACTIVE" };
const LISTS = [
  { route: "users", table: "users", also: [], first: (b) => b.data[0].displayName },
  { route: "organisations", table: "organisations", also: ["inter_company_config"], first: (b) => b.organisations[0].name },
  { route: "departments", table: "departments", also: [], first: (b) => b.data[0].name },
  { route: "workers", table: "workers", also: [], first: (b) => b.data[0].name },
  { route: "fabrics", table: "fabrics", also: [], first: (b) => b.data[0].name },
  { route: "suppliers", table: "suppliers", also: ["supplier_materials"], first: (b) => b.data[0].name },
  { route: "customers", table: "customers", also: ["delivery_hubs"], first: (b) => b.data[0].name },
  { route: "products", table: "products", also: ["bom_components", "dept_working_times", "bom_templates", "product_prices"], first: (b) => b.data[0].name },
];

for (const l of LISTS) {
  test(`/api/${l.route}: stored, and fresh on the read after an edit`, async () => {
    const h = await harness({ [l.table]: [{ ...row }] });
    const path = `/api/${l.route}`;
    assert.equal(l.first(await h.get(path)), "Before");
    const afterFirst = h.reads(l.table);
    assert.equal(l.first(await h.get(path)), "Before");
    assert.equal(h.reads(l.table), afterFirst, "second read comes from the store");
    await h.edit(l.table, "After");
    assert.equal(l.first(await h.get(path)), "After");
    for (const t of l.also) {
      const before = h.reads(l.table);
      await h.edit(t, "x");
      await h.get(path);
      assert.ok(h.reads(l.table) > before, `a write to ${t} must empty the ${l.route} list`);
    }
  });
}

test("a repair made past the app is read once the table's row in ref_versions changes", async () => {
  const state = { departments: [{ ...row }] };
  const h = await harness(state);
  const name = async () => (await h.get("/api/departments")).data[0].name;
  assert.equal(await name(), "Before");
  state.departments[0].name = "Repaired";
  assert.equal(await name(), "Before", "the stored list knows nothing of it");
  h.pg.versions.set("departments", "manual-1");
  assert.equal(await name(), "Repaired");
  for (const doc of ["docs/PLAYBOOKS.md", "docs/context-packs/HOOKKA-GOTCHAS.md"]) {
    assert.match(readFileSync(doc, "utf8"), /INSERT INTO ref_versions/, doc);
  }
});

test("/api/kpi/catalog: stored, and read again after the rules change", async () => {
  const h = await harness({});
  await h.get("/api/kpi/catalog");
  await h.get("/api/kpi/catalog");
  assert.equal(h.reads("kpi_rule_settings"), 1);
  await h.edit("kpi_rule_settings", "x");
  await h.get("/api/kpi/catalog");
  assert.equal(h.reads("kpi_rule_settings"), 2);
});

test("/api/kpi/catalog: the rules it stores are read past Hyperdrive's cache", async () => {
  const h = await harness({});
  await h.get("/api/kpi/catalog");
  assert.ok(h.pg.inTx.some((q) => /FROM\s+kpi_rule_settings/i.test(q)));
});

test("/api/users: the role self-apply runs once per deploy, not once per isolate", async () => {
  const { _resetDerivedPermsMemoForTests } = await import("../src/api/lib/ensure-derived-permissions.ts");
  const { _resetOrgRolesMemoForTests } = await import("../src/api/lib/ensure-org-roles.ts");
  _resetDerivedPermsMemoForTests();
  _resetOrgRolesMemoForTests();
  const h = await harness({ users: [{ ...row }] });
  const seeds = () => h.pg.log.filter((q) => /INSERT INTO (roles|permissions|role_permissions)\b/i.test(q)).length;
  await h.get("/api/users");
  const first = seeds();
  assert.ok(first > 0);
  _resetDerivedPermsMemoForTests(); // a new isolate
  _resetOrgRolesMemoForTests();
  await h.get("/api/users");
  assert.equal(seeds(), first);
});

test("/api/products?view=list keeps every field but the three nested ones", async () => {
  const h = await harness({
    products: [{ ...row, seatHeightPrices: '[{"height":"24","priceSen":1}]', basePriceSen: 1, price1Sen: 2, unitM3: 3, sizeLabel: "Q" }],
    dept_working_times: [{ productId: "r1", departmentCode: "FOAM", minutes: 5 }],
  });
  const full = (await h.get("/api/products")).data[0];
  const list = (await h.get("/api/products?view=list")).data[0];
  const omitted = ["deptWorkingTimes", "seatHeightPrices", "bomComponents"];
  for (const f of omitted) assert.ok(f in full, `full view keeps ${f}`);
  assert.deepEqual(list, Object.fromEntries(Object.entries(full).filter(([k]) => !omitted.includes(k))));
});

test("a write counts once it has changed something", () => {
  assert.deepEqual(writtenTables("UPDATE departments SET shortName = 'x' WHERE code = 'FOAM'", 0), []);
  assert.deepEqual(writtenTables("INSERT INTO public.customers (id) VALUES ($1)", 1), ["customers"]);
  assert.deepEqual(writtenTables("DELETE FROM delivery_hubs WHERE id = $1", 2), ["delivery_hubs"]);
  assert.deepEqual(writtenTables("WITH u AS (UPDATE users SET a = 1 RETURNING id) SELECT id FROM u", 0), ["users"]);
  assert.deepEqual(writtenTables("SELECT * FROM users"), []);
  assert.deepEqual(writtenTables("UPDATE job_cards SET a = 1", 3), []);
});

test("transaction and batch writes are reported after they commit; a rollback is not", async () => {
  const pg = fakePg({});
  const db = new SupabaseAdapter(pg.sql);
  const seen = [];
  db.onWrite = (q) => seen.push(q);
  await db.transaction(async (tx) => {
    await tx.prepare("UPDATE workers SET name = ?").bind("a").run();
    assert.equal(seen.length, 0, "not before the commit");
  });
  assert.equal(seen.length, 1);
  await db.batch([db.prepare("UPDATE suppliers SET name = ?").bind("a")]);
  assert.equal(seen.length, 2);
  await assert.rejects(
    db.allOrNothing(async (tx) => {
      await tx.prepare("UPDATE workers SET name = ?").bind("a").run();
      throw new Error("undo");
    }),
  );
  assert.equal(seen.length, 2);
});

test("a write after the response bumps at once, and a refused bump is tried again", async () => {
  const pg = fakePg({});
  const ask = pg.sql.unsafe;
  let refused = 0;
  pg.sql.unsafe = async (q, p) => {
    if (/INSERT INTO ref_versions/.test(q) && !refused++) throw new Error("connection reset");
    return ask(q, p);
  };
  const writes = refWriteTracker(new SupabaseAdapter(pg.sql));
  await writes.flush();
  await writes.onWrite("UPDATE users SET a = 1", 1);
  assert.ok(pg.versions.has("users"));
  assert.equal(refused, 2);
});

test("one save, however many tables: one statement for the versions, nothing for the key store", async () => {
  const pg = fakePg({});
  const writes = refWriteTracker(new SupabaseAdapter(pg.sql));
  for (const t of ["products", "bom_templates", "fabrics", "products"]) await writes.onWrite(`UPDATE ${t} SET a = 1`, 1);
  assert.equal(pg.versions.size, 0, "not before the end of the request");
  await writes.flush();
  assert.deepEqual([...pg.versions.keys()], ["bom_templates", "fabrics", "products"]);
  assert.equal(pg.log.filter((q) => /INSERT INTO ref_versions/.test(q)).length, 1);
  await refWriteTracker(new SupabaseAdapter(pg.sql)).flush();
  assert.equal(pg.log.filter((q) => /INSERT INTO ref_versions/.test(q)).length, 1, "a request that wrote nothing writes no version");
});

test("a key store that never finishes a write holds up neither the save nor the list", async () => {
  const h = await harness({ customers: [{ ...row }] });
  h.kv.store = false;
  h.kv.put = () => new Promise(() => {});
  assert.equal((await h.get("/api/customers")).data[0].name, "Before");
  await h.edit("customers", "After");
  assert.equal((await h.get("/api/customers")).data[0].name, "After");
});

test("the versions are read past Hyperdrive's cache; unreadable versions mean the database answers", async () => {
  const h = await harness({ customers: [{ ...row }] });
  await h.get("/api/customers");
  const asked = h.pg.log.filter((q) => /FROM ref_versions/.test(q));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /NOW\(\)/);
  const ask = h.pg.sql.unsafe;
  h.pg.sql.unsafe = async (q, p) => {
    if (/ref_versions/.test(q)) throw new Error("down");
    return ask(q, p);
  };
  const before = h.reads("customers");
  await h.get("/api/customers");
  assert.ok(h.reads("customers") > before);
});

test("the Worker hands every request's writes to the tracker", () => {
  const src = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  assert.match(src, /base\.onWrite = refWrites\.onWrite;/);
  assert.match(src, /finally \{\s+await refWrites\.flush\(\);/);
});
