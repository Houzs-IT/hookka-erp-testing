// ---------------------------------------------------------------------------
// The write half of the salesperson scope, plus two read holes.
//
// Owner 2026-08-04: "他只是不能操作其他人的顾客" — a salesperson may not
// operate on another salesperson's customer. The read filter hid those rows,
// but every SO / DO write went straight through, the paginated DO list skipped
// the SQL scope, and the dashboard feed listed every customer's orders.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { customerScopeWriteGuard, filterPayload } from "../src/api/lib/customer-scope.ts";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");

// cust-OTHER belongs to another salesperson. so-1 is on cust-OTHER, so-2 on cust-MINE.
const DOCS = { "so-1": "cust-OTHER", "SO-2611-001": "cust-OTHER", "so-2": "cust-MINE", "do-1": "cust-OTHER" };

function ctx(role, method, path) {
  let queries = 0;
  const c = {
    req: { method, url: `https://x.test${path}` },
    get: (k) => (k === "userRole" ? role : k === "userId" ? "u-me" : undefined),
    json: (body, status) => new Response(JSON.stringify(body), { status }),
    var: {
      DB: {
        prepare: () => ({
          bind: (key) => ({
            all: async () => {
              // The guard's document lookup binds the path key; the owner
              // lookup (foreignCustomerIds) binds the user id.
              if (key === "u-me") return { results: [{ id: "cust-OTHER", name: "Other Co" }] };
              queries++;
              if (key === "SO-%") return { results: [{ customerId: "cust-MINE" }, { customerId: "cust-OTHER" }] };
              return { results: DOCS[key] ? [{ customerId: DOCS[key] }] : [] };
            },
          }),
        }),
      },
    },
  };
  return { c, queries: () => queries };
}

async function run(role, method, path) {
  const { c, queries } = ctx(role, method, path);
  let passed = false;
  const res = await customerScopeWriteGuard(c, async () => {
    passed = true;
  });
  return { passed, status: res?.status, queries: queries() };
}

test("a SALES user is refused a write on another salesperson's SO", async () => {
  for (const [method, path] of [
    ["PUT", "/api/sales-orders/so-1"],
    ["DELETE", "/api/sales-orders/so-1"],
    ["POST", "/api/sales-orders/so-1/confirm"],
    ["PATCH", "/api/sales-orders/SO-2611-001/prices"],
    ["PUT", "/api/delivery-orders/do-1"],
    ["POST", "/api/delivery-orders/do-1/pod-photos"],
  ]) {
    const r = await run("SALES", method, path);
    assert.equal(r.passed, false, `${method} ${path} must not reach the handler`);
    assert.equal(r.status, 404, `${method} ${path} must answer 404`);
  }
});

test("a wildcard key matching several SOs is refused if any is foreign", async () => {
  const r = await run("SALES", "PATCH", "/api/sales-orders/SO-%25/hub");
  assert.equal(r.passed, false);
  assert.equal(r.status, 404);
});

test("a malformed URL escape does not crash the guard", async () => {
  assert.equal((await run("SALES", "PUT", "/api/sales-orders/so-2%E0")).passed, true);
});

test("a SALES user may still write their own (or an unassigned) customer's SO", async () => {
  assert.equal((await run("SALES", "PUT", "/api/sales-orders/so-2")).passed, true);
  // A segment that is not a document finds no row and passes to the handler.
  assert.equal((await run("SALES", "POST", "/api/sales-orders/batch-company")).passed, true);
});

test("admin and other unscoped roles keep full access, with no lookup", async () => {
  for (const role of ["SUPER_ADMIN", "ADMIN", "OFFICE", "FINANCE"]) {
    const r = await run(role, "PUT", "/api/sales-orders/so-1");
    assert.equal(r.passed, true, `${role} must pass`);
    assert.equal(r.queries, 0, `${role} must not cost a query`);
  }
});

test("reads are left to the read filter", async () => {
  assert.equal((await run("SALES", "GET", "/api/sales-orders/so-1")).passed, true);
});

test("creates check the body's customer, and the guard is registered", () => {
  const so = read("src/api/routes/sales-orders.ts");
  const create = so.slice(so.indexOf('app.post("/", async'));
  assert.match(create.slice(0, 6000), /denyForeignCustomerWrite\(c, customer\.id\)/, "SO create is unchecked");
  const helpers = read("src/api/routes/delivery-orders/_helpers.ts");
  const doCreate = helpers.slice(helpers.indexOf("export async function createDeliveryOrderForPOs"));
  assert.match(doCreate.slice(0, 15000), /denyForeignCustomerWrite\(c, customerRow\.id\)/, "DO create is unchecked");
  // The delivery agent's cron shim has no c.get; the check must not crash it.
  assert.match(doCreate.slice(0, 15000), /typeof c\.get === "function" && \(await denyForeignCustomerWrite/);
  const worker = read("src/api/worker.ts");
  assert.ok(
    worker.indexOf('app.use("/api/*", customerScopeWriteGuard)') > worker.indexOf('app.use("/api/*", authMiddleware)'),
    "the write guard must run after auth (it needs userRole)",
  );
});

test("the paginated DO list narrows in SQL too", () => {
  const src = read("src/api/routes/delivery-orders.ts");
  const list = src.slice(src.indexOf('app.get("/", async'), src.indexOf('app.get("/stats"'));
  const paged = list.slice(list.indexOf("const rawLimit"));
  assert.match(paged, /dWhere \+= doClause;/, "paginated list skips the customer scope");
  assert.match(paged, /dBinds\.push\(\.\.\.doScope\.binds\)/);
});

test("the dashboard feed drops another salesperson's orders", () => {
  const scope = { forbidden: new Set(["cust-OTHER"]), forbiddenNames: new Set(["OTHER CO"]), denyAll: false };
  const orders = [
    { id: "a", customerId: "cust-OTHER", customer: "Other Co" },
    { id: "b", customerId: "cust-MINE", customer: "Mine" },
    // A consignment-origin production order has no SO id: decided by name.
    { id: "c", customerId: null, customer: "Other Co" },
  ];
  assert.deepEqual(filterPayload(orders, scope, false).value.map((r) => r.id), ["b"]);

  const src = read("src/api/routes/dashboard-prototype.ts");
  for (const list of ["sales.orders", "sales.excludedServiceOrders", "production.orders", "production.dueSoon3Days"]) {
    assert.ok(src.includes(`mine(rawPayload.${list})`), `dashboard ${list} is not narrowed`);
  }
  // Unscoped roles get the lists untouched.
  // HK-0225: asked before the feed read, awaited after it.
  assert.match(src, /const scopeRead = customerScoped \? foreignCustomerIds\(c\) : null;/);
  assert.match(src, /const scope = await scopeRead;/);
});
