// activity-combos-products.test.mjs — BUG-2026-12-25-982.
// Sofa combo rules, products and master prices keep a history. Prices go under their
// own resource, so the product's history never shows one.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import combos from "../src/api/routes/sofa-combos.ts";
import products from "../src/api/routes/products.ts";
import { auditModuleOf } from "../src/api/lib/audit-modules.ts";

const PRICE_FIELDS = ["basePriceSen", "price1Sen", "seatHeightPrices", "costPriceSen"];

const rule = (over = {}) => ({
  id: "r1", baseModel: "M1", componentSizes: '[["1S"]]', fabricTier: "PRICE_1",
  pricesByHeight: '{"24":1000}', customerId: null, effectiveFrom: "2026-01-01", notes: null, ...over,
});
const product = (over = {}) => ({
  id: "p1", code: "P1", name: "Test Product", category: "ACCESSORY", status: "ACTIVE",
  basePriceSen: 1000, price1Sen: 900, costPriceSen: 500, seatHeightPrices: null, skuCode: null,
  fabricColor: null, pieces: null, ...over,
});
const priceRow = { id: "pr1", productId: "p1", basePriceSen: 1100, price1Sen: null, seatHeightPrices: null, effectiveFrom: "2030-01-01" };

// `next` is what the tables hold once the route has written.
function makeDB(now, next = {}) {
  const state = { ...now };
  const audits = [];
  const write = (sql) => { if (/^\s*(INSERT INTO|UPDATE|DELETE FROM)\b/i.test(sql)) Object.assign(state, next); };
  const answer = (sql, binds) => {
    if (/FROM sofa_combo_rules/i.test(sql)) {
      if (/componentSizes = \?/.test(sql)) return [];
      if (/customerId IS NULL/i.test(sql)) return state.master ?? [];
      if (/WHERE customerId = \?/i.test(sql)) return [];
      return state.rules ?? [];
    }
    if (/FROM customers/i.test(sql)) return [{ id: binds[0] }];
    if (/SELECT id FROM products WHERE code/i.test(sql)) return [];
    if (/FROM products WHERE id/i.test(sql)) return state.products ?? [];
    if (/SELECT \* FROM product_prices WHERE id/i.test(sql)) return state.priceRows ?? [];
    return [];
  };
  const stmt = (sql, binds = []) => ({
    sql,
    bind: (...b) => stmt(sql, b),
    all: async () => ({ results: answer(sql, binds), success: true }),
    first: async () => answer(sql, binds)[0] ?? null,
    run: async () => {
      if (/INSERT INTO audit_events/.test(sql)) audits.push(binds);
      else write(sql);
      return { success: true, results: [], meta: { changes: 1 } };
    },
  });
  return {
    audits,
    prepare: (sql) => stmt(sql),
    batch: async (list) => { for (const s of list) write(s.sql); return list.map(() => ({ success: true })); },
  };
}

async function call(app, db, method, path, body) {
  const parent = new Hono();
  parent.use("*", async (c, mw) => {
    c.set("DB", db);
    c.set("orgId", "o1");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    await mw();
  });
  parent.route("/x", app);
  const res = await parent.request(`/x${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.ok(res.status < 300, `${method} ${path} answered ${res.status}: ${await res.clone().text()}`);
}

// audit_events binds: ..., resource[4], resourceId[5], action[6], beforeJson[7], afterJson[8]
const records = (db) =>
  db.audits.map((b) => ({ resource: b[4], id: b[5], action: b[6], before: b[7] && JSON.parse(b[7]), after: b[8] && JSON.parse(b[8]) }));
const priceFree = (r) => {
  for (const side of [r.before, r.after])
    for (const f of PRICE_FIELDS) assert.ok(!(side && f in side), `"${f}" is in a products record`);
};

const comboBody = { baseModel: "M1", componentSizes: [["1S"]], fabricTier: "PRICE_1", effectiveFrom: "2026-01-01", pricesByHeight: { 24: 2000 } };

test("sofa combo: create, edit, delete and copy are each recorded", async () => {
  const created = makeDB({ rules: [rule()] });
  await call(combos, created, "POST", "", comboBody);
  assert.deepEqual(records(created).map((r) => [r.resource, r.action]), [["sofa-combos", "create"]]);

  const edited = makeDB({ rules: [rule()] }, { rules: [rule({ pricesByHeight: '{"24":2000}' })] });
  await call(combos, edited, "PUT", "/r1", comboBody);
  const [e] = records(edited);
  assert.equal(e.action, "update");
  assert.equal(e.before.pricesByHeight, '{"24":1000}');
  assert.equal(e.after.pricesByHeight, '{"24":2000}');

  const deleted = makeDB({ rules: [rule()] });
  await call(combos, deleted, "DELETE", "/r1");
  const [d] = records(deleted);
  assert.deepEqual([d.action, d.id, d.before.pricesByHeight], ["delete", "r1", '{"24":1000}']);

  const copied = makeDB({ master: [rule()] });
  await call(combos, copied, "POST", "/copy-from-master", { customerId: "c1" });
  assert.deepEqual(records(copied), [{ resource: "sofa-combos", id: "c1", action: "copy", before: null, after: { copied: 1, skipped: 0 } }]);
});

test("product edit with a price change gives two records, the product one without any price", async () => {
  const db = makeDB({ products: [product()] }, { products: [product({ name: "Renamed", basePriceSen: 1500 })] });
  await call(products, db, "PUT", "/p1", { name: "Renamed", basePriceSen: 1500 });
  const [own, price, ...rest] = records(db);
  assert.equal(rest.length, 0);
  assert.equal(own.resource, "products");
  assert.equal(own.after.name, "Renamed");
  priceFree(own);
  assert.equal(price.resource, "product-prices");
  assert.equal(price.before.basePriceSen, 1000);
  assert.equal(price.after.basePriceSen, 1500);
});

test("product edit without a price change gives one record", async () => {
  const db = makeDB({ products: [product()] }, { products: [product({ name: "Renamed" })] });
  await call(products, db, "PUT", "/p1", { name: "Renamed" });
  assert.deepEqual(records(db).map((r) => r.resource), ["products"]);
});

test("product create and delete are recorded without any price", async () => {
  const created = makeDB({}, { products: [product()] });
  await call(products, created, "POST", "", { code: "P1", name: "Test Product", category: "ACCESSORY" });
  const [c] = records(created);
  assert.deepEqual([c.resource, c.action, c.after.code], ["products", "create", "P1"]);
  priceFree(c);

  const deleted = makeDB({ products: [product()] });
  await call(products, deleted, "DELETE", "/p1");
  const [d] = records(deleted);
  assert.deepEqual([d.resource, d.action], ["products", "delete"]);
  priceFree(d);
});

test("adding and removing a master price is recorded under product-prices", async () => {
  const added = makeDB({ products: [product()], priceRows: [priceRow] });
  await call(products, added, "POST", "/p1/prices", { effectiveFrom: "2030-01-01", basePriceSen: 1100 });
  const [a] = records(added);
  assert.deepEqual([a.resource, a.id, a.action, a.after.basePriceSen], ["product-prices", "p1", "create", 1100]);

  const removed = makeDB({ priceRows: [priceRow] });
  await call(products, removed, "DELETE", "/price-row/pr1");
  const [r] = records(removed);
  assert.deepEqual([r.resource, r.id, r.action, r.before.effectiveFrom], ["product-prices", "p1", "delete", "2030-01-01"]);
});

test("the price history is read with the selling price right", () => {
  assert.equal(auditModuleOf("product-prices").perm, "product-pricing");
});
