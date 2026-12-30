// ---------------------------------------------------------------------------
// A salesperson's files, price lists, CRM notes, history, search and lists
// follow the same rule as the order list: their own customers and unassigned
// ones (lib/customer-scope.ts). The Daily Report and the cost report follow the
// permission of the page they belong to.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";
import { customerScopeMiddleware, customerScopeWriteGuard } from "../src/api/lib/customer-scope.ts";
import customerHubs from "../src/api/routes/customer-hubs.ts";
import salesLeads from "../src/api/routes/sales-leads.ts";
import kvConfig from "../src/api/routes/kv-config.ts";
import maintenanceConfig from "../src/api/routes/maintenance-config.ts";
import stockAllocations from "../src/api/routes/stock-allocations.ts";
import scanPo from "../src/api/routes/scan-po.ts";
import files from "../src/api/routes/files.ts";
import customerProducts from "../src/api/routes/customer-products.ts";
import customerCrm from "../src/api/routes/customer-crm.ts";
import quotation from "../src/api/routes/customer-quotation.ts";
import historicalSales from "../src/api/routes/historical-sales.ts";
import salesOrders from "../src/api/routes/sales-orders.ts";
import auditEvents from "../src/api/routes/audit-events.ts";
import search from "../src/api/routes/search.ts";
import reports, { withoutCostCheck } from "../src/api/routes/reports.ts";

const renames = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
const physical = (w) => renames[w] ?? w;
const logical = Object.fromEntries(Object.entries(renames).map(([camel, snake]) => [snake, camel]));
const camel = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [logical[k] ?? k, v]));

const TABLES = {
  customers: "id PRIMARY KEY, code, name, is_active, credit_limit_sen, outstanding_sen, company_address, phone, email, salesperson_user_id, org_id",
  sales_orders: "id, company_so_id, customer_id, customer_name, customer_po_id, reference, status, created_at, is_service_order, sales_org_code, org_id",
  invoices: "id, invoice_no, customer_id, customer_name, customer_phone, status, invoice_date, org_id",
  invoice_items: "id, invoice_id, product_code, product_name, quantity, total_sen",
  products: "id, code, name",
  file_assets: "id, resource_type, resource_id, filename, content_type, size_bytes, r2_key, uploaded_by, uploaded_at, org_id",
  customer_products: "id, customer_id, product_id, base_price_sen, price1_sen, seat_height_prices, notes",
  customer_product_prices: "id, customer_product_id, base_price_sen, price1_sen, seat_height_prices, effective_from, created_at",
  customer_activities: "id, customer_id, next_follow_up, org_id",
  customer_hubs: "id, parent_id, creditor_code, name, short_name, state, pic, pic_contact, pic_email, delivery_address, is_parent, children",
  sales_leads: "id, name, company, phone, email, stage, customer_id, won_customer_id, lost_reason, last_contacted_at, industry, import_batch, org_id, created_at, updated_at",
  lead_products: "id, lead_id, org_id, created_at",
  production_orders: "id, po_no, sales_order_id, consignment_order_id, service_order_id, org_id",
  service_orders: "id, customer_id, org_id",
  consignment_orders: "id, customer_id, org_id",
  audit_events: "id, actor_user_id, actor_user_name, actor_role, resource, resource_id, action, before_json, after_json, source, ip_address, user_agent, ts, org_id",
  role_permissions: "role_id, permission_id",
};

const who = (id) => ({ customer_id: id, org_id: "hookka" });
const ROWS = {
  customers: [
    { id: "c-mine", name: "Mine Co", salesperson_user_id: "u-me", org_id: "hookka" },
    { id: "c-other", name: "Other Co", salesperson_user_id: "u-other", org_id: "hookka" },
    { id: "c-free", name: "Free Co", org_id: "hookka" },
  ],
  // "other2" has no original attached, so it belongs on the missing list.
  sales_orders: ["mine", "other", "other2", "free"].map((k) => ({ id: `so-${k}`, company_so_id: `SO-${k}`, ...who(`c-${k.replace("2", "")}`), customer_name: `${k} Co`, created_at: "2026-01-01" })),
  invoices: ["mine", "other"].map((k) => ({ id: `inv-${k}`, invoice_no: `INV-${k}`, ...who(`c-${k}`), customer_name: `${k} Co`, status: "SENT", invoice_date: "2026-01-05" })),
  invoice_items: ["mine", "other"].map((k) => ({ id: `ii-${k}`, invoice_id: `inv-${k}`, product_code: "P1", quantity: 2, total_sen: 100 })),
  products: [{ id: "p1", code: "P1", name: "Product" }],
  file_assets: [
    ["f-mine", "CUSTOMER_CONSENT", "c-mine"],
    ["f-other", "CUSTOMER_CONSENT", "c-other"],
    ["f-free", "CUSTOMER_CONSENT", "c-free"],
    ["f-so", "SO", "so-other"],
    ["f-inv", "INVOICE", "inv-other"],
  ].map(([id, resource_type, resource_id]) => ({ id, resource_type, resource_id, filename: `${id}.pdf`, content_type: "application/pdf", size_bytes: 1, r2_key: id, uploaded_at: "2026-01-01", org_id: "hookka" })),
  customer_products: [{ id: "cp-other", customer_id: "c-other", product_id: "p1" }],
  customer_activities: ["mine", "other"].map((k) => ({ id: `a-${k}`, customer_id: `c-${k}`, next_follow_up: "2026-01-02", org_id: "hookka" })),
  customer_hubs: [
    { id: "h-other", creditor_code: "X-1", name: "Other Co", short_name: "Other", is_parent: 1 },
    { id: "h-other-kl", parent_id: "h-other", creditor_code: "X-2", name: "KL branch", short_name: "KL" },
    { id: "h-mine", creditor_code: "M-1", name: "Mine Co", short_name: "Mine", is_parent: 1 },
  ],
  sales_leads: [
    { id: "l-other", company: "Other Co", customer_id: "c-other", import_batch: "b1", org_id: "hookka" },
    { id: "l-won", company: "Old win", won_customer_id: "c-other", org_id: "hookka" },
    { id: "l-mine", company: "Mine Co", customer_id: "c-mine", org_id: "hookka" },
    { id: "l-new", company: "New Co", import_batch: "b2", stage: "NEW", org_id: "hookka" },
  ],
  lead_products: [{ id: "lp-other", lead_id: "l-other", org_id: "hookka" }],
  production_orders: ["mine", "other"].map((k) => ({ id: `po-${k}`, sales_order_id: `so-${k}`, org_id: "hookka" })),
  audit_events: ["mine", "other"].map((k) => ({ id: `e-${k}`, resource: "customers", resource_id: `c-${k}`, action: "update", after_json: "{}", ts: new Date().toISOString(), org_id: "hookka" })),
};

function database() {
  const ddl = Object.entries(TABLES).map(([t, cols]) => `CREATE TABLE ${t} (${cols});`).join("");
  const db = sqliteD1(ddl, ROWS);
  db.sqlite.function("regexp_replace", { varargs: true }, (s, from, to) => String(s ?? "").replace(new RegExp(from, "g"), to));
  const DB = {
    ...db.DB,
    prepare(sql) {
      if (sql.includes("information_schema.columns")) {
        const rows = Object.entries(TABLES).flatMap(([table_name, cols]) => cols.split(", ").map((col) => ({ table_name, column_name: col.split(" ")[0] })));
        return { bind: () => ({ all: async () => ({ results: rows }) }) };
      }
      // What the live adapter does: camelCase names in, camelCase keys out.
      const s = db.DB.prepare(sql.replace(/\b[a-z][a-z0-9]*[A-Z]\w*\b/g, physical).replace(/\bILIKE\b/g, "LIKE").replace(/::\w+/g, ""));
      const api = {
        sql,
        bind: (...a) => (s.bind(...a), api),
        first: async () => camel(await s.first()),
        all: async () => ({ results: (await s.all()).results.map(camel) }),
        run: () => s.run(),
      };
      return api;
    },
  };
  return DB;
}

const GRANTS = ["customers", "sales-orders", "invoices", "files", "customer-products", "quotations", "historical-sales"].map((r) => `${r}:*`);

function call(role, mount, routes, path, { method = "GET", body, grants = GRANTS, userId = "u-me" } = {}) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", database());
    c.set("userRole", role);
    c.set("userId", userId);
    c.set("orgId", "hookka");
    await next();
  });
  app.use("*", customerScopeMiddleware);
  app.use("*", customerScopeWriteGuard);
  app.route(mount, routes);
  const env = {
    SUPABASE_PROJECT_REF: "x",
    SUPABASE_SERVICE_KEY: "x",
    SESSION_CACHE: { get: async () => JSON.stringify(grants), put: async () => {}, delete: async () => {} },
  };
  return app.request(path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }, env);
}
const json = async (res) => (await res).json();
const status = async (res) => (await res).status;

test("a customer's or document's files follow the salesperson", needsSqlite, async () => {
  const f = (path, o) => call("SALES", "/api/files", files, `/api/files${path}`, o);
  const list = await json(f("?resourceType=CUSTOMER_CONSENT"));
  assert.deepEqual(list.data.map((r) => r.id).sort(), ["f-free", "f-mine"]);
  assert.deepEqual((await json(f(""))).data.map((r) => r.id).sort(), ["f-free", "f-mine"]);
  for (const id of ["f-other", "f-so", "f-inv"]) {
    for (const tail of ["", "/download", "/stream"]) assert.equal(await status(f(`/${id}${tail}`)), 404, `${id}${tail}`);
    // Deleting a file is an administrator's right, so it is refused before the record is looked at.
    assert.equal(await status(f(`/${id}`, { method: "DELETE" })), 403, `delete ${id}`);
  }
  assert.equal(await status(f("?resourceType=SO&resourceId=so-other")), 404);
  assert.equal(await status(f("?resourceType=CUSTOMER_CONSENT&resourceId=c-mine")), 200);
  assert.equal(await status(f("/f-mine")), 200);
  assert.equal(await status(call("ADMIN", "/api/files", files, "/api/files/f-other")), 200);
  assert.equal((await json(call("ADMIN", "/api/files", files, "/api/files?resourceType=CUSTOMER_CONSENT"))).data.length, 3);
});

test("prices, quotation and CRM of another salesperson's customer are refused", needsSqlite, async () => {
  const cases = [
    ["/api/customer-products", customerProducts, "?customerId=c-other"],
    ["/api/customer-products", customerProducts, "/price-for/p1/c-other"],
    ["/api/customer-products", customerProducts, "/cp-other/price-history"],
    ["/api/customer-products", customerProducts, "/cp-other"],
    ["/api/customer-quotation", quotation, "?customerId=c-other"],
    ["/api/customer-crm", customerCrm, "/contacts?customerId=c-other"],
    ["/api/customer-crm", customerCrm, "/activities?customerId=c-other"],
    ["/api/customer-crm", customerCrm, "/onboarding?customerId=c-other"],
  ];
  for (const [mount, routes, tail] of cases) {
    assert.equal(await status(call("SALES", mount, routes, mount + tail)), 404, mount + tail);
  }
  const writes = [
    ["/api/customer-products", customerProducts, "", "POST", { customerId: "c-other", productId: "p1" }],
    ["/api/customer-products", customerProducts, "/bulk-assign", "POST", { customerId: "c-other", productIds: ["p1"] }],
    ["/api/customer-products", customerProducts, "/cp-other/prices", "POST", { effectiveFrom: "2026-01-01" }],
    ["/api/customer-products", customerProducts, "/cp-other", "DELETE"],
    ["/api/customer-crm", customerCrm, "/contacts", "POST", { customerId: "c-other" }],
    ["/api/customer-crm", customerCrm, "/activities/a-other", "DELETE"],
    ["/api/customer-crm", customerCrm, "/onboarding", "PUT", { customerId: "c-other" }],
  ];
  for (const [mount, routes, tail, method, body] of writes) {
    assert.equal(await status(call("SALES", mount, routes, mount + tail, { method, body })), 404, `${method} ${mount}${tail}`);
  }
  assert.equal(await status(call("SALES", "/api/customer-products", customerProducts, "/api/customer-products/cp-other", { userId: "u-other" })), 200);
});

test("follow-ups and history keep other salespeople's customers unnamed or out", needsSqlite, async () => {
  const follow = await json(call("SALES", "/api/customer-crm", customerCrm, "/api/customer-crm/follow-ups?through=2026-12-31"));
  assert.deepEqual(follow.data.map((r) => r.id), ["a-mine"]);

  const sales = (role) => json(call(role, "/api/historical-sales", historicalSales, "/api/historical-sales"));
  const mine = await sales("SALES");
  assert.equal(mine.reduce((n, r) => n + r.quantity, 0), 4, "the company total is unchanged");
  assert.deepEqual(mine.map((r) => r.customerName).sort(), ["", "mine Co"]);
  assert.deepEqual((await sales("ADMIN")).map((r) => r.customerName).sort(), ["mine Co", "other Co"]);
});

test("the missing-original list is narrowed", needsSqlite, async () => {
  const ids = async (role) =>
    (await json(call(role, "/api/sales-orders", salesOrders, "/api/sales-orders/missing-original"))).data.orders.map((r) => r.id).sort();
  assert.deepEqual(await ids("SALES"), ["so-free", "so-mine"]);
  assert.deepEqual(await ids("ADMIN"), ["so-free", "so-mine", "so-other2"]);
});

test("change history follows the record", needsSqlite, async () => {
  const get = (tail, role = "SALES") => call(role, "/api/audit-events", auditEvents, `/api/audit-events${tail}`);
  assert.equal(await status(get("?resource=customers&resourceId=c-other")), 404);
  assert.equal(await status(get("?resource=customers&resourceId=c-gone")), 404);
  assert.equal((await json(get("?resource=customers&resourceId=c-mine"))).total, 1);
  assert.equal((await json(get("?resource=customers&resourceId=c-other", "ADMIN"))).total, 1);
  const feed = await json(get("/feed?mode=feed"));
  assert.deepEqual(feed.data, []);
  assert.equal(feed.scope.changesNotShown, 2);
  assert.equal((await json(get("/feed?mode=feed", "SUPER_ADMIN"))).data.length, 2);
});

test("search returns a salesperson's own and unassigned customers", needsSqlite, async () => {
  const found = async (role) => {
    const res = await json(call(role, "/api/search", search, "/api/search?q=Co"));
    assert.deepEqual(res.data.sourcesFailed, []);
    return Object.fromEntries(res.data.groups.map((g) => [g.kind, g.items.map((i) => i.id).sort()]));
  };
  const mine = await found("SALES");
  assert.deepEqual(mine.customer, ["c-free", "c-mine"]);
  assert.deepEqual(mine.invoice, ["inv-mine"]);
  assert.deepEqual((await found("ADMIN")).invoice, ["inv-mine", "inv-other"]);
});

test("writes on another salesperson's customer and documents are refused", needsSqlite, async () => {
  const stub = new Hono().all("*", (c) => c.text("handled"));
  for (const [mount, id, mineId] of [
    ["/api/customers", "c-other", "c-mine"],
    ["/api/invoices", "inv-other", "inv-mine"],
  ]) {
    assert.equal(await status(call("SALES", mount, stub, `${mount}/${id}`, { method: "DELETE" })), 404, mount);
    assert.equal(await status(call("SALES", mount, stub, `${mount}/${mineId}`, { method: "PUT" })), 200, mount);
    assert.equal(await status(call("ADMIN", mount, stub, `${mount}/${id}`, { method: "DELETE" })), 200, mount);
  }
});

test("creates that name a customer in the body check it", () => {
  for (const file of ["invoices", "service-cases", "service-orders", "delivery-returns", "consignments", "consignment-notes", "consignment-orders"]) {
    const src = readFileSync(new URL(`../src/api/routes/${file}.ts`, import.meta.url), "utf8");
    const at = src.indexOf('app.post("/",');
    const handler = src.slice(at, src.indexOf("\napp.", at + 1));
    assert.match(handler, /denyForeign(CustomerWrite|Record)\(c,/, file);
  }
});

test("the Daily Report and cost report follow their page's permission", needsSqlite, async () => {
  const get = (path, grants) => status(call("SALES", "/api/reports", reports, `/api/reports/${path}`, { grants }));
  assert.equal(await get("compliance.json", GRANTS), 403);
  assert.equal(await get("cogs-integrity.json", GRANTS), 403);

  const data = {
    counts: { total: 5, cogsIssues: 2, checksTotal: 15, checksRun: 15 },
    unavailable: [],
    groups: { cogsIssues: [1, 2], overdueOrders: [1] },
  };
  const out = withoutCostCheck(data);
  assert.deepEqual(out.counts, { total: 3, cogsIssues: null, checksTotal: 14, checksRun: 14 });
  assert.deepEqual(out.groups, { cogsIssues: [], overdueOrders: [1] });
});

test("signing out of the worker app drops the phone's alerts, and leavers are left out", () => {
  const me = readFileSync(new URL("../src/pages/worker/me.tsx", import.meta.url), "utf8");
  const logout = me.slice(me.indexOf("async function handleLogout"));
  assert.ok(logout.indexOf("dropPushSubscription()") < logout.indexOf("/api/worker-auth/logout"));
  const push = readFileSync(new URL("../src/api/routes/push.ts", import.meta.url), "utf8");
  // Named people and "everyone" alike: each read of the devices asks who is still employed.
  const reads = push.match(/SELECT id, worker_id, endpoint[^`]*/g);
  assert.equal(reads.length, 2);
  for (const sql of reads) assert.match(sql, /worker_id IN \(SELECT id FROM workers WHERE \$\{employedOnSql\(""\)\}\)/);
  const workers = readFileSync(new URL("../src/api/routes/workers.ts", import.meta.url), "utf8");
  assert.equal(workers.match(/await forgetWorkerPhones\(c\.var\.DB, id\)/g).length, 1);
  // Editing a worker stays possible through the AI connector, which may delete nothing new.
  const catalog = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));
  assert.equal(catalog.routes.find((r) => r.method === "PUT" && r.path === "/api/workers/:id").tier, "high");
});

test("a read under another salesperson's document is refused like the document", needsSqlite, async () => {
  const stub = new Hono().all("*", (c) => c.json({ success: true, data: { token: "t" } }));
  const get = (path, role = "SALES") => status(call(role, path.split("/").slice(0, 3).join("/"), stub, path));
  assert.equal(await get("/api/sales-orders/so-other/footprint"), 404);
  assert.equal(await get("/api/invoices/inv-other/print-extras"), 404);
  assert.equal(await get("/api/sales-orders/so-mine/footprint"), 200);
  assert.equal(await get("/api/sales-orders/so-free/footprint"), 200);
  assert.equal(await get("/api/sales-orders/so-other/footprint", "OFFICE"), 200);
  const patch = (id) => status(call("SALES", "/api/production-orders", stub, `/api/production-orders/${id}`, { method: "PATCH" }));
  assert.equal(await patch("po-other"), 404);
  assert.equal(await patch("po-mine"), 200);
});

test("lists held inside an object are narrowed too", needsSqlite, async () => {
  const rows = [{ id: 1, customerName: "Other Co" }, { id: 2, customerName: "Mine Co" }, { id: 3 }];
  const stub = new Hono().get("/ready-planning", (c) => c.json({ success: true, ready: rows, data: { orders: rows, total: 3 } }));
  const get = (role) => json(call(role, "/api/consignment-notes", stub, "/api/consignment-notes/ready-planning"));
  const mine = await get("SALES");
  assert.deepEqual(mine.ready.map((r) => r.id), [2, 3]);
  assert.deepEqual(mine.data, { orders: [rows[1], rows[2]], total: 3 });
  assert.equal((await get("OFFICE")).ready.length, 3);
});

test("the branch directory and the pipeline leave out other salespeople's customers", needsSqlite, async () => {
  const hubs = async (role, q = "") => (await json(call(role, "/api/customer-hubs", customerHubs, `/api/customer-hubs${q}`))).data.map((r) => r.id).sort();
  assert.deepEqual(await hubs("SALES"), ["h-mine"]);
  assert.deepEqual(await hubs("SALES", "?parentId=h-other"), []);
  assert.deepEqual(await hubs("OFFICE"), ["h-mine", "h-other", "h-other-kl"]);

  const leads = (role, tail = "", o) => call(role, "/api/sales-leads", salesLeads, `/api/sales-leads${tail}`, o);
  const list = await json(leads("SALES"));
  assert.deepEqual(list.data.map((r) => r.id).sort(), ["l-mine", "l-new"]);
  assert.equal(list.total, 2);
  assert.equal((await json(leads("OFFICE"))).total, 4);
  assert.equal(await status(leads("SALES", "/l-other")), 404);
  assert.equal(await status(leads("SALES", "/l-new")), 200);
  assert.equal(await status(leads("SALES", "/l-won", { method: "DELETE" })), 404);
  assert.equal(await status(leads("SALES", "/l-new/convert", { method: "POST", body: { customerId: "c-other" } })), 404);
  assert.equal(await status(leads("SALES", "/import/b1?force=true", { method: "DELETE" })), 409);
  assert.equal(await status(leads("SALES", "/import/b2?force=true", { method: "DELETE" })), 200);
  assert.equal(await status(leads("SALES", "/lead-products/lp-other", { method: "DELETE" })), 404);
  assert.equal(await status(leads("SALES", "/l-mine/stage", { method: "PUT", body: { stage: "CONTACTED" } })), 200);
});

test("a customer's own settings and stock follow the customer", needsSqlite, async () => {
  assert.equal(await status(call("SALES", "/api/kv-config", kvConfig, "/api/kv-config/variants-config:c-other")), 404);
  assert.equal(await status(call("SALES", "/api/maintenance-config", maintenanceConfig, "/api/maintenance-config/history?scope=customer:c-other")), 404);
  assert.equal(await status(call("SALES", "/api/maintenance-config", maintenanceConfig, "/api/maintenance-config/resolved?scope=customer:c-other")), 404);
  assert.equal(await status(call("SALES", "/api/scan-po", scanPo, "/api/scan-po/customer-rules/c-other")), 404);
  const body = { productCode: "P1", salesOrderId: "so-other", quantity: 1 };
  assert.equal(await status(call("SALES", "/api/stock-allocations", stockAllocations, "/api/stock-allocations?salesOrderId=so-other")), 404);
  assert.equal(await status(call("SALES", "/api/stock-allocations", stockAllocations, "/api/stock-allocations/release", { method: "POST", body })), 404);
  assert.equal(await status(call("SALES", "/api/sales-orders", salesOrders, "/api/sales-orders/batch-company", { method: "POST", body: { ids: ["so-mine", "so-other"], salesOrgCode: "HOOKKA" } })), 404);
});
