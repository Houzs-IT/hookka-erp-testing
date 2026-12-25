// Money, contact and hours lists answer only to people who may open a screen
// that shows them; a bank account only to the rights whose screens show it.
// ZZTEST data only, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // already registered by the runner
}

const { Hono } = await import("hono");

const supplier = { id: "zz-s", code: "ZZ1", name: "ZZTEST Supplier", bankAccount: "ZZ-BANK-1", orgId: "hookka" };
const customer = { id: "zz-c", code: "ZZ2", name: "ZZTEST Customer", bankAccount: "ZZ-BANK-2", orgId: "hookka" };

const order = { id: "zz-co", orgId: "hookka", customerId: "zz-c", status: "DRAFT", totalSen: 900, subtotalSen: 900 };
const orderLine = { id: "zz-l", consignmentOrderId: "zz-co", lineNo: 1, quantity: 2, unitPriceSen: 450, lineTotalSen: 900 };
const provider = { id: "zz-p", orgId: "hookka", name: "ZZTEST Haulier", ratePerTripSen: 700, ratePerExtraDropSen: 80 };

function fakeDb() {
  const rows = (sql) =>
    /FROM suppliers\b/i.test(sql) ? [supplier]
    : /FROM customers\b/i.test(sql) ? [customer]
    : /FROM consignment_orders\b/i.test(sql) ? [order]
    : /FROM consignment_order_items\b/i.test(sql) ? [orderLine]
    : /FROM (drivers|three_pl_vehicles)\b/i.test(sql) ? [provider]
    : [];
  return {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: rows(sql) }),
        first: async () => rows(sql)[0] ?? null,
        run: async () => ({ success: true, meta: {} }),
      };
      return stmt;
    },
    batch: async () => [],
  };
}

let seq = 0;
// A new role name per call: role permissions are memoised per role.
async function call(route, path, perms, role = `ZZ_ROLE_${++seq}`) {
  const { default: routes } = await import(`../src/api/routes/${route}.ts`);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("userRole", role);
    c.set("DB", fakeDb());
    c.set("orgId", "hookka");
    c.env = { SESSION_CACHE: { get: async () => perms, put: async () => {} } };
    await next();
  });
  app.route("/x", routes);
  const res = await app.request(`/x${path}`, {}, undefined, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const LISTS = [
  ["cash-flow", "", "accounting"],
  ["stock-value", "", "grn"],
  ["goods-in-transit", "", "purchase-orders"],
  ["price-history", "", "suppliers"],
  ["purchase-invoices", "", "accounting"],
  ["suppliers", "", "purchase-orders"],
  ["supplier-materials", "", "inventory"],
  ["customers", "", "sales-orders"],
  ["working-hour-entries", "", "scheduling"],
  ["working-hour-entries", "/summary", "workers"],
];

test("a signed-in account with none of the screens is refused", async () => {
  for (const [route, path] of LISTS) {
    const res = await call(route, path, ["announcements:read"]);
    assert.equal(res.status, 403, `${route}${path}`);
    assert.match(res.body.error, /do not have access/);
  }
});

test("a right that opens one of the screens gets an answer", async () => {
  for (const [route, path, resource] of LISTS) {
    const res = await call(route, path, [`${resource}:read`]);
    assert.ok(res.status !== 401 && res.status !== 403, `${route}${path} with ${resource}: ${res.status}`);
  }
});

test("dashboard tabs keep their purchasing and hours figures", async () => {
  for (const route of ["purchase-invoices", "working-hour-entries"]) {
    const res = await call(route, "", [], "PRODUCTION");
    assert.notEqual(res.status, 403, route);
  }
});

test("a bank account is left out, not the row", async () => {
  for (const [route, id, bank, allowed, other] of [
    ["suppliers", "zz-s", "ZZ-BANK-1", "payments", "inventory"],
    ["customers", "zz-c", "ZZ-BANK-2", "customers", "sales-orders"],
  ]) {
    for (const path of ["", `/${id}`]) {
      const without = await call(route, path, [`${other}:read`]);
      const rowWithout = [without.body.data].flat()[0];
      assert.equal(rowWithout.id, id, `${route}${path}`);
      assert.ok(!("bankAccount" in rowWithout), `${route}${path} sends no bank field`);

      const withRight = await call(route, path, [`${allowed}:read`]);
      assert.equal([withRight.body.data].flat()[0].bankAccount, bank, `${route}${path}`);
    }
  }
});

const PARTY_LISTS = [
  ["customer-products", "?customerId=zz-c", "customers"],
  ["customer-products", "/by-product/zz", "products"],
  ["customer-products", "/zz/price-history", "customer-products"],
  ["customer-products", "/price-for/zz/zz", "sales-orders"],
  ["consignments", "", "consignments"],
  ["consignments", "/zz", "consignments"],
  ["consignment-orders", "", "service-cases"],
  ["consignment-orders", "/zz-co", "service-orders"],
  ["consignment-orders", "/stats", "consignments"],
  ["consignment-orders", "/status-changes", "consignments"],
  ["consignment-orders", "/zz-co/edit-eligibility", "consignments"],
  ["consignment-notes", "", "consignment-notes"],
  ["consignment-notes", "/linked-po-ids", "consignment-notes"],
  ["consignment-notes", "/stats", "consignment-notes"],
  ["drivers", "", "delivery-orders"],
  ["drivers", "/zz-p", "service-cases"],
  ["three-pl-drivers", "", "consignment-notes"],
  ["three-pl-drivers", "/zz", "drivers"],
  ["three-pl-vehicles", "", "lorries"],
  ["three-pl-vehicles", "/zz", "delivery-orders"],
  ["three-pl-state-rates", "?providerId=zz-p", "delivery-orders"],
];

test("customer, consignment and transport lists follow their screens", async () => {
  for (const [route, path, resource] of PARTY_LISTS) {
    const refused = await call(route, path, ["announcements:read"]);
    assert.equal(refused.status, 403, `${route}${path}`);
    const allowed = await call(route, path, [`${resource}:read`]);
    assert.ok(allowed.status !== 401 && allowed.status !== 403, `${route}${path} with ${resource}: ${allowed.status}`);
    const sales = await call(route, path, null, "SALES"); // null: the role's own policy
    if (!route.startsWith("three-pl") || route === "three-pl-drivers") assert.notEqual(sales.status, 403, `${route}${path} SALES`);
    assert.equal((await call(route, path, null, "HR")).status, 403, `${route}${path} HR`);
  }
});

test("a consignment order picked from a service screen carries money only for those who may see it", async () => {
  for (const path of ["", "/zz-co"]) {
    for (const [role, perms, shown] of [
      ["R_AND_D", null, false],
      ["QA", null, true],
      ["SALES", null, true],
      [undefined, ["consignments:read"], true],
      [undefined, ["service-cases:read"], false],
    ]) {
      const res = await call("consignment-orders", path, perms, role);
      assert.equal(res.status, 200, `${path} ${role ?? perms}`);
      const row = [res.body.data].flat()[0];
      assert.equal(row.id, "zz-co");
      assert.equal(row.items[0].quantity, 2);
      assert.equal("totalSen" in row, shown, `${path} ${role ?? perms} total`);
      assert.equal("unitPriceSen" in row.items[0], shown, `${path} ${role ?? perms} line`);
    }
  }
});

test("a haulier's trip rates go to the transport screens, names to the service screens", async () => {
  for (const [route, path] of [["drivers", ""], ["drivers", "/zz-p"], ["three-pl-vehicles", ""], ["three-pl-vehicles", "/zz-p"]]) {
    for (const [resource, shown] of [["delivery-orders", true], ["consignment-notes", true], ["service-cases", false]]) {
      const res = await call(route, path, [`${resource}:read`]);
      const row = [res.body.data].flat()[0];
      assert.equal(row.id, "zz-p", `${route}${path} ${resource}`);
      assert.equal("ratePerTripSen" in row, shown, `${route}${path} ${resource}`);
    }
  }
});
