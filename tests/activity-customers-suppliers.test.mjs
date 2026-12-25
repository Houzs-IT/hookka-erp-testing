// activity-customers-suppliers.test.mjs — BUG-2026-12-25-981.
// Creating, changing and deleting a customer or a supplier is kept in the history,
// old and new value, and never with the bank account itself.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import customers from "../src/api/routes/customers.ts";
import suppliers from "../src/api/routes/suppliers.ts";

const BANK_OLD = "5141-0000-1111";
const BANK_NEW = "5141-0000-2222";

const customer = (over = {}) => ({
  id: "c1", orgId: "o1", code: "C1", name: "Test Customer", creditLimitSen: 100000,
  phone: "010", isActive: 1, bank_account: BANK_OLD, ...over,
});
const hub = (over = {}) => ({ id: "h1", customerId: "c1", code: "H1", shortName: "Hub X", address: "Lot 1", isDefault: 1, ...over });
const supplier = (over = {}) => ({ id: "s1", orgId: "o1", code: "S1", name: "Test Supplier", bank_account: BANK_OLD, ...over });
const material = (over = {}) => ({
  supplierId: "s1", materialCategory: "FABRIC", supplierSKU: "SKU1",
  unitPriceSen: 1000, leadTimeDays: 7, minOrderQty: 1, priority: "A", ...over,
});

// `next` is what the tables hold once the route has written.
function makeDB(now, next, { auditFails = false } = {}) {
  const state = { ...now };
  const audits = [];
  const write = (sql) => {
    if (/^\s*(INSERT INTO|UPDATE|DELETE FROM) (customers|delivery_hubs|suppliers|supplier_materials)\b/i.test(sql)) Object.assign(state, next);
  };
  const answer = (sql) => {
    const table = sql.match(/^\s*SELECT \* FROM (customers|delivery_hubs|suppliers|supplier_materials) WHERE/i)?.[1];
    if (/FROM chart_of_accounts/i.test(sql)) return [{ code: "300-0000" }];
    return table ? (state[table] ?? []) : [];
  };
  const stmt = (sql, binds = []) => ({
    sql,
    bind: (...b) => stmt(sql, b),
    all: async () => ({ results: answer(sql), success: true }),
    first: async () => answer(sql)[0] ?? null,
    run: async () => {
      if (/INSERT INTO audit_events/.test(sql)) {
        if (auditFails) throw new Error("audit down");
        audits.push(binds);
      }
      write(sql);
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
  return { status: res.status, body: await res.json() };
}

// audit_events binds: ..., resource[4], resourceId[5], action[6], beforeJson[7], afterJson[8]
const record = (db) => {
  assert.equal(db.audits.length, 1);
  const b = db.audits[0];
  return { resource: b[4], id: b[5], action: b[6], before: b[7] && JSON.parse(b[7]), after: b[8] && JSON.parse(b[8]) };
};
const noBankNumber = (db) => {
  const all = JSON.stringify(db.audits);
  assert.ok(!all.includes(BANK_OLD) && !all.includes(BANK_NEW) && !/bankAccount|bank_account/.test(all), "the bank account was stored");
};

const custState = (c = {}, hubs = [hub()]) => ({ customers: [customer(c)], delivery_hubs: hubs });

test("customer: a changed credit limit is one record with only that field", async () => {
  const db = makeDB(custState(), custState({ creditLimitSen: 200000 }));
  assert.equal((await call(customers, db, "PUT", "/c1", { creditLimitSen: 200000 })).status, 200);
  const r = record(db);
  assert.deepEqual([r.resource, r.id, r.action], ["customers", "c1", "update"]);
  assert.deepEqual(r.before, { creditLimitSen: 100000 });
  assert.deepEqual(r.after, { creditLimitSen: 200000 });
});

test("customer: a changed hub address and a removed hub are named per hub", async () => {
  const changed = makeDB(custState(), custState({}, [hub({ address: "Lot 2" })]));
  await call(customers, changed, "PUT", "/c1", { deliveryHubs: [hub({ address: "Lot 2" })] });
  assert.deepEqual(record(changed).after, { "Hub Hub X.address": "Lot 2" });

  const removed = makeDB(custState(), custState({}, []));
  await call(customers, removed, "PUT", "/c1", { deliveryHubs: [], deletedHubIds: ["h1"] });
  const r = record(removed);
  assert.equal(r.before["Hub Hub X.address"], "Lot 1");
  assert.equal(r.after["Hub Hub X.address"], null);
});

test("customer: a changed bank account says only that it changed", async () => {
  const db = makeDB(custState(), custState({ bank_account: BANK_NEW }));
  await call(customers, db, "PUT", "/c1", { bankAccount: BANK_NEW });
  assert.deepEqual(record(db).after, { paymentDetails: "changed" });
  noBankNumber(db);
});

test("customer: create and delete are recorded without the bank account", async () => {
  const created = makeDB({}, custState({}, []));
  assert.equal((await call(customers, created, "POST", "", { code: "300-T001", name: "Test Customer", bankAccount: BANK_OLD })).status, 201);
  assert.equal(record(created).action, "create");
  assert.equal(record(created).after.name, "Test Customer");
  noBankNumber(created);

  const deleted = makeDB(custState(), { customers: [], delivery_hubs: [] });
  assert.equal((await call(customers, deleted, "DELETE", "/c1")).status, 200);
  const r = record(deleted);
  assert.equal(r.action, "delete");
  assert.equal(r.before["Hub Hub X.code"], "H1");
  noBankNumber(deleted);
});

const supState = (s = {}, mats = [material()]) => ({ suppliers: [supplier(s)], supplier_materials: mats });

test("supplier: a changed material price is recorded per material", async () => {
  const db = makeDB(supState(), supState({}, [material({ unitPriceSen: 1200 })]));
  assert.equal((await call(suppliers, db, "PUT", "/s1", { materials: [material({ unitPriceSen: 1200 })] })).status, 200);
  const r = record(db);
  assert.deepEqual([r.resource, r.id, r.action], ["suppliers", "s1", "update"]);
  assert.deepEqual(r.before, { "Material FABRIC SKU1.unitPriceSen": 1000 });
  assert.deepEqual(r.after, { "Material FABRIC SKU1.unitPriceSen": 1200 });
});

test("supplier: create, bank change and delete never store the bank account", async () => {
  const created = makeDB({}, supState());
  assert.equal((await call(suppliers, created, "POST", "", { code: "S1", name: "Test Supplier", bankAccount: BANK_OLD })).status, 201);
  assert.equal(record(created).action, "create");
  noBankNumber(created);

  const bank = makeDB(supState(), supState({ bank_account: BANK_NEW }));
  await call(suppliers, bank, "PUT", "/s1", { bankAccount: BANK_NEW });
  assert.deepEqual(record(bank).after, { paymentDetails: "changed" });
  noBankNumber(bank);

  const deleted = makeDB(supState(), { suppliers: [], supplier_materials: [] });
  assert.equal((await call(suppliers, deleted, "DELETE", "/s1")).status, 200);
  assert.equal(record(deleted).action, "delete");
  noBankNumber(deleted);
});

test("a failing history insert does not fail the save", async () => {
  const c = makeDB(custState(), custState({ phone: "011" }), { auditFails: true });
  assert.equal((await call(customers, c, "PUT", "/c1", { phone: "011" })).status, 200);
  const s = makeDB(supState(), supState({ phone: "011" }), { auditFails: true });
  assert.equal((await call(suppliers, s, "PUT", "/s1", { phone: "011" })).status, 200);
});
