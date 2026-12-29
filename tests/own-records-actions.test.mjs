// ---------------------------------------------------------------------------
// What a salesperson may not see they may not change either, whichever way the
// record is named: by its code, inside the request body, or by a job that runs
// over every customer (lib/customer-scope.ts).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";
import { readFileSync } from "node:fs";
import { customerScopeMiddleware, customerScopeWriteGuard } from "../src/api/lib/customer-scope.ts";
import salesOrders from "../src/api/routes/sales-orders.ts";
import deliveryOrders from "../src/api/routes/delivery-orders.ts";
import deliveryAgent from "../src/api/routes/delivery-agent.ts";
import invoices from "../src/api/routes/invoices.ts";
import customers from "../src/api/routes/customers.ts";
import consignments from "../src/api/routes/consignments.ts";
import consignmentNotes from "../src/api/routes/consignment-notes.ts";
import csAgent from "../src/api/routes/cs-agent.ts";
import partyAliases from "../src/api/routes/party-aliases.ts";
import { runAssistantTool } from "../src/api/lib/assistant-confirm.ts";
import { runTool } from "../src/api/lib/assistant-tools.ts";

const renames = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
const logical = Object.fromEntries(Object.entries(renames).map(([camel, snake]) => [snake, camel]));
const camel = (row) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [logical[k] ?? k, v]));

const TABLES = {
  customers: "id PRIMARY KEY, code, name, ssm_no, company_address, credit_terms, credit_limit_sen, outstanding_sen, is_active, contact_name, phone, email, default_company_code, group_org_code, oem_marking, customer_stage, currency, bank_account, salesperson_user_id, org_id",
  sales_orders: "id, company_so_id, customer_id, customer_name, customer_po_id, status, hub_id, hub_name, org_id",
  consignment_orders: "id, company_co_id, customer_id, org_id",
  production_orders: "id, po_no, sales_order_id, consignment_order_id, service_order_id, product_code, quantity, customer_name, customer_state, org_id",
  service_orders: "id, customer_id, org_id",
  consignment_notes: "id, customer_id, status, org_id",
  delivery_orders: "id, do_no, customer_id, status, invoice_date, org_id",
  packing_lists: "id, org_id",
  delivery_order_items: "id, delivery_order_id, production_order_id",
  sales_order_items: "id, sales_order_id, product_code, unit_price_sen, quantity",
  delivery_hubs: "id PRIMARY KEY, customer_id, code, short_name, state, address, contact_name, phone, email, is_default, org_id",
  invoices: "id, invoice_no, delivery_order_id, customer_id, status, invoice_date, total_sen, paid_amount, is_opening, org_id",
};
const ROWS = {
  customers: [
    { id: "c-mine", code: "M-1", name: "Mine Co", salesperson_user_id: "u-me", org_id: "hookka" },
    { id: "c-other", code: "X-1", name: "Other Co", salesperson_user_id: "u-other", org_id: "hookka" },
  ],
  sales_orders: ["mine", "other"].map((k) => ({ id: `so-${k}`, company_so_id: `SO-${k}`, customer_id: `c-${k}`, customer_name: `${k} Co`, customer_po_id: "PO-SAME", status: "CONFIRMED", org_id: "hookka" })),
  consignment_orders: ["mine", "other"].map((k) => ({ id: `co-${k}`, company_co_id: `CO-${k}`, customer_id: `c-${k}`, org_id: "hookka" })),
  delivery_hubs: ["mine", "other"].map((k) => ({ id: `h-${k}`, customer_id: `c-${k}`, short_name: `${k} hub`, address: `${k} street`, org_id: "hookka" })),
  production_orders: [
    ...["mine", "other"].map((k) => ({ id: `po-${k}`, po_no: `P-${k}`, sales_order_id: `so-${k}`, quantity: 1, org_id: "hookka" })),
    { id: "po-service", po_no: "P-service", service_order_id: "sv-other", quantity: 1, org_id: "hookka" },
  ],
  service_orders: [{ id: "sv-other", customer_id: "c-other", org_id: "hookka" }],
  delivery_orders: [{ id: "do-mine", do_no: "DO-mine", customer_id: "c-mine", status: "DRAFT", org_id: "hookka" }],
  consignment_notes: [{ id: "cn-mine", customer_id: "c-mine", status: "ACTIVE", org_id: "hookka" }],
};

const fresh = () => sqliteD1(Object.entries(TABLES).map(([t, cols]) => `CREATE TABLE ${t} (${cols});`).join(""), ROWS);

function database(seed) {
  const db = seed ?? fresh();
  return {
    ...db.DB,
    // What the live adapter does: camelCase names in, camelCase keys out.
    prepare(sql) {
      const s = db.DB.prepare(sql.replace(/\b[a-z][a-z0-9]*[A-Z]\w*\b/g, (w) => renames[w] ?? w).replace(/\bILIKE\b/g, "LIKE"));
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
}

const GRANTS = ["customers", "sales-orders", "invoices", "delivery-orders", "consignments"].map((r) => `${r}:*`);

function call(role, mount, routes, path, { method = "POST", body, db } = {}) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", database(db));
    c.set("userRole", role);
    c.set("userId", "u-me");
    c.set("orgId", "hookka");
    await next();
  });
  app.use("*", customerScopeMiddleware);
  app.use("*", customerScopeWriteGuard);
  app.route(mount, routes);
  const env = {
    SUPABASE_PROJECT_REF: "x",
    SUPABASE_SERVICE_KEY: "x",
    SESSION_CACHE: { get: async () => JSON.stringify(GRANTS), put: async () => {}, delete: async () => {} },
  };
  return app.request(path, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }, env);
}
const status = async (res) => (await res).status;

test("a consignment order named by its number is still its customer's", needsSqlite, async () => {
  const stub = new Hono().all("*", (c) => c.text("handled"));
  const hub = (role, key) => status(call(role, "/api/consignment-orders", stub, `/api/consignment-orders/${key}/hub`, { method: "PATCH" }));
  assert.equal(await hub("SALES", "CO-other"), 404);
  assert.equal(await hub("SALES", "co-other"), 404);
  assert.equal(await hub("SALES", "CO-mine"), 200);
  assert.equal(await hub("OFFICE", "CO-other"), 200);
});

test("the customer PO check answers only with orders the reader may see", needsSqlite, async () => {
  const found = async (role) => {
    const res = await call(role, "/api/sales-orders", salesOrders, "/api/sales-orders/check-customer-pos", { body: { pos: [{ customerPO: "PO-SAME" }] } });
    return (await res.json()).data[0].existing.map((r) => r.id).sort();
  };
  assert.deepEqual(await found("SALES"), ["so-mine"]);
  assert.deepEqual(await found("OFFICE"), ["so-mine", "so-other"]);
});

test("a packing list is not started from another salesperson's production orders", needsSqlite, async () => {
  const res = await call("SALES", "/api/delivery-orders", deliveryOrders, "/api/delivery-orders/packing-list-first", { body: { productionOrderIds: ["po-mine", "po-other"], preview: true } });
  assert.equal(res.status, 404);
  for (const [role, id] of [["SALES", "po-mine"], ["OFFICE", "po-other"]]) {
    const ok = await call(role, "/api/delivery-orders", deliveryOrders, "/api/delivery-orders/packing-list-first", { body: { productionOrderIds: [id], preview: true } });
    assert.equal(ok.status, 200, role);
  }
});

test("jobs that change every customer's records are the office's to run", needsSqlite, async () => {
  const jobs = ["po-links", "so-item-links", "cancel-reversals", "customer-fields", "date-from-delivery"];
  for (const job of jobs) {
    assert.equal(await status(call("SALES", "/api/invoices", invoices, `/api/invoices/backfill-${job}?execute=1`)), 403, job);
  }
  const names = (body) => status(call("SALES", "/api/customers", customers, "/api/customers/_backfill-snapshot-names", { body }));
  assert.equal(await names({}), 403);
  assert.equal(await names({ customerId: "c-other" }), 404);
  assert.notEqual(await names({ customerId: "c-mine" }), 403);
  assert.notEqual(await names({ customerId: "c-mine" }), 404);
  assert.notEqual(await status(call("ADMIN", "/api/invoices", invoices, "/api/invoices/backfill-customer-fields?dry=1")), 403);
});

test("the delivery assistant, which works on every customer, is not a salesperson's", needsSqlite, async () => {
  const agent = (role, path, method = "POST") =>
    status(call(role, "/api/delivery-agent", deliveryAgent, `/api/delivery-agent/${path}`, { method, ...(method === "POST" ? { body: { ids: ["x"] } } : {}) }));
  for (const path of ["run", "proposals/generate", "proposals/approve", "proposals/reject"]) assert.equal(await agent("SALES", path), 403, path);
  for (const path of ["brief.json", "proposals"]) assert.equal(await agent("SALES", path, "GET"), 403, path);
  assert.notEqual(await agent("OFFICE", "proposals/reject"), 403);
});

test("saving a customer does not rewrite another customer's branch", needsSqlite, async () => {
  const db = fresh();
  const hubs = [
    { id: "h-mine", shortName: "moved", address: "new street" },
    { id: "h-other", shortName: "taken", address: "new street" },
  ];
  await call("SALES", "/api/customers", customers, "/api/customers/c-mine", { method: "PUT", body: { deliveryHubs: hubs }, db });
  const rows = Object.fromEntries(db.all("SELECT id, short_name FROM delivery_hubs").map((r) => [r.id, r.short_name]));
  assert.deepEqual(rows, { "h-mine": "moved", "h-other": "other hub" });
});

test("a delivery or consignment document is not built from another salesperson's order", needsSqlite, async () => {
  const routes = [
    ["/api/delivery-orders", deliveryOrders, "", "POST"],
    ["/api/delivery-orders", deliveryOrders, "/do-mine", "PUT"],
    ["/api/consignments", consignments, "", "POST"],
    ["/api/consignments", consignments, "/cn-mine", "PUT"],
    ["/api/consignment-notes", consignmentNotes, "", "POST"],
    ["/api/consignment-notes", consignmentNotes, "/cn-mine", "PUT"],
    ["/api/consignment-notes", consignmentNotes, "", "PATCH"],
  ];
  const send = async (role, [mount, r, tail, method], links) => {
    const res = await call(role, mount, r, `${mount}${tail}`, { method, body: { id: "cn-mine", customerId: "c-mine", ...links } });
    return `${res.status} ${(await res.json()).error}`;
  };
  for (const route of routes) {
    for (const links of [
      { productionOrderIds: ["po-mine", "po-other"] },
      { items: [{ productionOrderId: "po-other", quantity: 1 }] },
      { productionOrderIds: ["po-service"] },
      { salesOrderId: "so-other" },
      { consignmentOrderId: "co-other" },
    ]) {
      assert.equal(await send("SALES", route, links), "404 Not found", `${route[3]} ${route[0]} ${JSON.stringify(links)}`);
    }
    // Neither an own order nor the office is stopped here; the small tables end the save further on.
    for (const [role, k] of [["SALES", "mine"], ["OFFICE", "other"]]) {
      const links = { productionOrderIds: [`po-${k}`], salesOrderId: `so-${k}`, consignmentOrderId: `co-${k}` };
      assert.notEqual(await send(role, route, links), "404 Not found", `${role} ${route[3]} ${route[0]}`);
    }
  }
});

test("a scanned name is not taught, moved or forgotten on another salesperson's customer", needsSqlite, async () => {
  const db = fresh();
  const teach = (role, partyId, rawName, method = "POST") =>
    status(call(role, "/api/party-aliases", partyAliases, "/api/party-aliases", { method, body: { partyType: "CUSTOMER", partyId, rawName }, db }));
  assert.equal(await teach("OFFICE", "c-other", "Their shop"), 200);
  assert.equal(await teach("SALES", "c-other", "New shop"), 404);
  assert.equal(await teach("SALES", "c-mine", "Their shop"), 404);
  assert.equal(await teach("SALES", undefined, "Their shop", "DELETE"), 404);
  assert.equal(await teach("SALES", "c-mine", "My shop"), 200);
  assert.deepEqual(db.all("SELECT party_id FROM party_name_aliases ORDER BY party_id").map((r) => r.party_id), ["c-mine", "c-other"]);
  assert.equal(await teach("SALES", undefined, "My shop", "DELETE"), 200);
});

test("the chat does not run or set the delivery agent for a salesperson", async () => {
  const c = (role) => ({ var: { DB: null }, get: (k) => ({ userRole: role, userId: "u-me" })[k] });
  for (const args of [{ action: "run_now", task: "delivery" }, { action: "auto_on", agent: "delivery" }]) {
    assert.match((await runAssistantTool(c("SALES"), "agent_control", args)).error, /every customer/);
    assert.match((await runTool(c("SALES"), "agent_control", args)).result.error, /every customer/);
  }
});

test("a promise date is not given for another salesperson's order", needsSqlite, async () => {
  const ask = (role, so) => status(call(role, "/api/cs-agent", csAgent, `/api/cs-agent/promise?soId=${so}`, { method: "GET" }));
  assert.equal(await ask("SALES", "SO-other"), 404);
  assert.notEqual(await ask("SALES", "SO-mine"), 404);
  assert.notEqual(await ask("OFFICE", "SO-other"), 404);
});
