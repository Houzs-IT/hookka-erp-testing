// activity-consignment-returns.test.mjs — BUG-2026-12-25-983.
// Consignment orders, delivery returns and purchase returns keep a history of each
// action that succeeded; a refused one leaves none.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: orders } = await import("../src/api/routes/consignment-orders.ts");
const { default: deliveryReturns } = await import("../src/api/routes/delivery-returns.ts");
const { default: purchaseReturns } = await import("../src/api/routes/purchase-returns.ts");

// `rules` answer SELECTs by the first pattern that matches; `next` replaces them once a write happens.
function makeDB(rules, next = []) {
  let now = rules;
  const audits = [];
  const write = (sql) => { if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) && next.length) now = [...next, ...rules]; };
  const answer = (sql) => now.find(([re]) => re.test(sql))?.[1] ?? [];
  const stmt = (sql, binds = []) => ({
    sql,
    bind: (...b) => stmt(sql, b),
    all: async () => ({ results: answer(sql), success: true }),
    first: async () => answer(sql)[0] ?? null,
    run: async () => {
      if (/INSERT INTO audit_events/.test(sql)) audits.push(binds);
      else write(sql);
      return { success: true, results: [], meta: { changes: 1 } };
    },
  });
  return {
    audits,
    prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()),
    batch: async (list) => { for (const s of list) write(s.sql); return list.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

async function call(app, db, method, path, body) {
  const parent = new Hono();
  parent.use("*", async (c, mw) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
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
  return { status: res.status, text: await res.text() };
}
const ok = async (...args) => {
  const res = await call(...args);
  assert.ok(res.status < 300, `${args[2]} ${args[3]} answered ${res.status}: ${res.text}`);
};

// audit_events binds: ..., resource[4], resourceId[5], action[6], beforeJson[7], afterJson[8]
const records = (db) =>
  db.audits.map((b) => ({ resource: b[4], id: b[5], action: b[6], before: b[7] && JSON.parse(b[7]), after: b[8] && JSON.parse(b[8]) }));
const only = (db) => {
  const all = records(db);
  assert.equal(all.length, 1, JSON.stringify(all));
  return all[0];
};

const order = (over = {}) => ({ id: "co1", orgId: "hookka", status: "DRAFT", customerId: "c1", customerName: "Test", totalSen: 1000, ...over });
const orderLine = (over = {}) => ({ id: "l1", consignmentOrderId: "co1", lineNo: 1, productCode: "BED", itemCategory: "ACCESSORY", quantity: 1, unitPriceSen: 1000, lineTotalSen: 1000, ...over });
const orderRules = (o = {}, lines = [orderLine()]) => [
  [/FROM consignment_orders WHERE id/i, [order(o)]],
  [/FROM consignment_order_items/i, lines],
  [/FROM customers WHERE id/i, [{ id: "c1", name: "Test" }]],
];

test("consignment order: create", async () => {
  const db = makeDB(orderRules());
  await ok(orders, db, "POST", "", { customerId: "c1", items: [{ productCode: "BED", quantity: 1, unitPriceSen: 1000 }] });
  const r = only(db);
  assert.deepEqual([r.resource, r.action], ["consignment-orders", "create"]);
});

test("consignment order: an edited line price is named per line", async () => {
  const db = makeDB(orderRules(), orderRules({}, [orderLine({ unitPriceSen: 1200, lineTotalSen: 1200 })]));
  await ok(orders, db, "PUT", "/co1", { items: [{ id: "l1", productCode: "BED", quantity: 1, unitPriceSen: 1200 }] });
  const r = only(db);
  assert.equal(r.action, "update");
  assert.equal(r.before["Line 1 BED.unitPriceSen"], 1000);
  assert.equal(r.after["Line 1 BED.unitPriceSen"], 1200);
});

test("consignment order: confirm once; confirming again records nothing", async () => {
  const db = makeDB(orderRules());
  await ok(orders, db, "POST", "/co1/confirm");
  const r = only(db);
  assert.deepEqual([r.action, r.before, r.after], ["confirm", { status: "DRAFT" }, { status: "CONFIRMED" }]);

  const again = makeDB([[/FROM production_orders/i, [{ id: "po1" }]], ...orderRules({ status: "CONFIRMED" })]);
  await ok(orders, again, "POST", "/co1/confirm");
  assert.deepEqual(records(again), []);
});

test("consignment order: cancel, and a refused cancel records nothing", async () => {
  const db = makeDB(orderRules(), orderRules({ status: "CANCELLED" }));
  await ok(orders, db, "POST", "/co1/cancel");
  const r = only(db);
  assert.deepEqual([r.action, r.before, r.after], ["cancel", { status: "DRAFT" }, { status: "CANCELLED" }]);

  const refused = makeDB(orderRules({ status: "IN_PRODUCTION" }));
  assert.equal((await call(orders, refused, "POST", "/co1/cancel")).status, 400);
  assert.deepEqual(records(refused), []);
});

test("consignment order: delete", async () => {
  const db = makeDB(orderRules());
  await ok(orders, db, "DELETE", "/co1");
  const r = only(db);
  assert.deepEqual([r.action, r.id, r.before.totalSen], ["delete", "co1", 1000]);
});

const ret = (status) => [[/FROM delivery_returns WHERE id/i, [{ id: "dr1", status, doId: "do1", returnNo: "DR-1" }]]];

for (const [path, from, to, action, body] of [
  ["return-to-stock", "OPEN", "RETURNED_TO_STOCK", "return-to-stock"],
  ["set-outcome", "OPEN", "SERVICE_SPAWNED", "set-outcome", { returnType: "REPAIR_REDELIVER" }],
  ["mark-redelivered", "SERVICE_SPAWNED", "REDELIVERED", "mark-redelivered"],
  ["cancel", "OPEN", "CANCELLED", "cancel"],
  ["cancel", "RETURNED_TO_STOCK", "CANCELLED", "cancel"],
]) {
  test(`delivery return: ${action} from ${from}`, async () => {
    const db = makeDB(ret(from));
    await ok(deliveryReturns, db, "POST", `/dr1/${path}`, body ?? {});
    const r = only(db);
    assert.deepEqual([r.resource, r.id, r.action, r.before.status, r.after.status], ["delivery-returns", "dr1", action, from, to]);
  });
}

test("delivery return: create", async () => {
  const db = makeDB([
    [/SELECT COUNT\(\*\) AS n FROM delivery_order_items/i, [{ n: 1 }]],
    [/FROM delivery_order_items WHERE deliveryOrderId = \? AND productionOrderId IN/i, [{ poId: "po-1", quantity: 1 }]],
    ...ret("OPEN"),
  ]);
  await ok(deliveryReturns, db, "POST", "", { deliveryOrderId: "do1", items: [{ productionOrderId: "po-1", productCode: "BED", quantity: 1 }] });
  const r = only(db);
  assert.deepEqual([r.resource, r.action, r.after.returnNo], ["delivery-returns", "create", "DR-1"]);
});

test("delivery return: a refused cancel records nothing", async () => {
  const db = makeDB(ret("CN_ISSUED"));
  assert.equal((await call(deliveryReturns, db, "POST", "/dr1/cancel", {})).status, 409);
  assert.deepEqual(records(db), []);
});

const pr = (status) => [
  [/FROM purchase_returns WHERE id/i, [{ id: "pr1", status, returnNo: "PR-1", purchase_invoice_id: "pi1", supplier_id: "s1" }]],
  // A confirmed, posted invoice that charged for the goods: what a debit note works against.
  [/FROM suppliers WHERE id/i, [{ id: "s1", name: "Sup" }]],
  [/FROM purchase_return_items WHERE purchase_return_id = /i, [{ materialCode: "CLOTH", materialName: "Cloth", grnItemId: "7", quantity: 5, lineTotalSen: 500 }]],
  [/FROM purchase_invoices WHERE id IN/i, [{ id: "pi1", piNo: "PI-1", status: "CONFIRMED", supplierId: "s1" }]],
  [/FROM purchase_invoice_items WHERE pi_id = /i, [{ materialCode: "CLOTH", materialName: "Cloth", grnItemId: "7", qty: 5, lineTotalSen: 500 }]],
  [/SELECT accountCode, debitSen, creditSen, orgId FROM ledger/i, [
    { accountCode: "704-0010", debitSen: 500, creditSen: 0, orgId: "hookka" },
    { accountCode: "400-0000", debitSen: 0, creditSen: 500, orgId: "hookka" },
  ]],
];

test("purchase return: create, confirm, debit note, delete", async () => {
  const created = makeDB([
    [/FROM suppliers WHERE id/i, [{ id: "s1", name: "Sup" }]],
    [/FROM raw_materials WHERE itemCode/i, [{ itemCode: "CLOTH", description: "Cloth" }]],
  ]);
  await ok(purchaseReturns, created, "POST", "", { manual: true, supplierId: "s1", items: [{ materialCode: "CLOTH", quantity: 2, unitCostSen: 100 }] });
  assert.deepEqual([only(created).action, only(created).after.lines], ["create", 1]);

  for (const [method, path, status, action] of [
    ["POST", "/pr1/confirm", "OPEN", "confirm"],
    ["POST", "/pr1/issue-dn", "STOCK_OUT", "issue-dn"],
    ["DELETE", "/pr1", "OPEN", "delete"],
  ]) {
    const db = makeDB(pr(status));
    await ok(purchaseReturns, db, method, path);
    const r = only(db);
    assert.deepEqual([r.resource, r.id, r.action], ["purchase-returns", "pr1", action]);
  }
});

test("purchase return: a refused confirm records nothing", async () => {
  const db = makeDB(pr("STOCK_OUT"));
  assert.equal((await call(purchaseReturns, db, "POST", "/pr1/confirm")).status, 409);
  assert.deepEqual(records(db), []);
});
