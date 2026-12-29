// HK-0228: a customer PO that prints Penang was saved on the KL hub. When no hub
// could be read, the server guessed one: from the state on the CUSTOMER'S OWN
// letterhead (scan), or from the customer's default hub (AI connector). A
// customer with several hubs must end up with NO hub, so a person picks it.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
try { register("tsx/esm", pathToFileURL("./")); } catch {}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: soApp } = await load("src/api/routes/sales-orders.ts");
const { buildSalesOrder } = await load("src/api/lib/mcp-change-wrappers.ts");

const KL = { id: "hub-kl", code: "KL", state: "KL", shortName: "HQ KL", isDefault: true };
const PG = { id: "hub-pg", code: "PG", state: "PG", shortName: "HQ PG", isDefault: false };

/** POST the real create route; answers the hub id the order was saved with. */
async function savedHub(hubs, body) {
  let saved;
  const db = {
    prepare(sql) {
      let args = [];
      const rows = () => {
        if (/FROM customers\b/i.test(sql)) return [{ id: "c1", code: "C1", name: "Customer One" }];
        if (!/FROM delivery_hubs\b/i.test(sql)) return [];
        if (/WHERE id = \?/i.test(sql)) return hubs.filter((h) => h.id === args[0]);
        if (/LOWER\(state\)/i.test(sql)) return hubs.filter((h) => h.state.toLowerCase() === args[1].toLowerCase());
        return hubs;
      };
      const st = {
        bind: (...a) => ((args = a), st),
        first: async () => rows()[0] ?? null,
        all: async () => ({ results: rows() }),
        run: async () => (note(), { success: true, meta: { changes: 1 } }),
        note: () => note(),
      };
      const note = () => {
        const m = /INSERT INTO sales_orders\s*\(([^)]*)\)/i.exec(sql);
        if (m) saved = args[m[1].split(",").map((x) => x.trim()).indexOf("hubId")];
      };
      return st;
    },
    batch: async (sts) => sts.map((s) => (s.note(), { success: true, meta: { changes: 1 } })),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "ADMIN"); c.set("userId", "u1");
    await next();
  });
  app.route("/", soApp);
  const res = await app.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      customerId: "c1",
      items: [{ productCode: "ACC-1", productName: "Accessory", itemCategory: "ACCESSORY", quantity: 1 }],
      ...body,
    }),
  }, {});
  assert.notEqual(saved, undefined, `no order was inserted: ${res.status} ${await res.text()}`);
  return saved;
}

test("scan with no readable hub: the letterhead state does not pick a hub", async () => {
  assert.equal(await savedHub([KL, PG], { source: "PO_SCAN_CLAUDE", deliveryHubId: null, customerState: "KL" }), null);
});

test("scan with a hub: that hub is saved, whatever the letterhead says", async () => {
  assert.equal(await savedHub([KL, PG], { source: "PO_SCAN_CLAUDE", deliveryHubId: "hub-pg", customerState: "KL" }), "hub-pg");
});

test("scan for a customer with one hub: nothing to guess, the hub is saved", async () => {
  assert.equal(await savedHub([PG], { source: "PO_SCAN_CLAUDE", deliveryHubId: null, customerState: "KL" }), "hub-pg");
});

test("any other caller with a state: no guess either, also when its hub is not one of the customer's", async () => {
  assert.equal(await savedHub([KL, PG], { customerState: "KL" }), null);
  assert.equal(await savedHub([KL, PG], { hubId: "nope", customerState: "KL" }), null);
});

test("template scan: a state read from the delivery place still finds the hub", async () => {
  assert.equal(await savedHub([KL, PG], { source: "PO_SCAN", deliveryHubId: null, customerState: "PG" }), "hub-pg");
});

const readFor = (hubs) => async (path) => {
  if (path === "/api/customers") return { status: 200, body: { data: [{ id: "c1", code: "C1", name: "Customer One", deliveryHubs: hubs }] } };
  if (path === "/api/products") return { status: 200, body: { data: [{ id: "p1", code: "ACC-1", name: "Accessory", category: "ACCESSORY" }] } };
  return { status: 404, body: {} };
};

/** The order the AI connector would create for a customer with these hubs. */
async function proposed(hubs, args = {}) {
  const built = await buildSalesOrder({ read: readFor(hubs) }, { customer: "C1", items: [{ product_code: "ACC-1", quantity: 1 }], ...args });
  assert.equal(built.ok, true, built.error);
  return { hubId: built.payload.requests[0].body.hubId, warnings: built.warnings.join(" ") };
}

test("AI connector, several hubs and none named: no default hub, and it says so", async () => {
  const o = await proposed([KL, PG]);
  assert.equal(o.hubId, undefined);
  assert.match(o.warnings, /No delivery hub picked/);
});

test("AI connector: a named hub, or the only hub, is used", async () => {
  assert.equal((await proposed([KL, PG], { hub: "HQ PG" })).hubId, "hub-pg");
  assert.equal((await proposed([PG])).hubId, "hub-pg");
});

test("AI connector, customer PO document: the hub printed on it reaches the order", async () => {
  const { buildFromDocument, PROPOSE_FROM_DOCUMENT_TOOL } = await load("src/api/lib/mcp-doc-intake.ts");
  assert.ok(PROPOSE_FROM_DOCUMENT_TOOL.inputSchema.properties.hub);
  const args = { kind: "customer_po", party: "C1", document_no: "PO1", lines: [{ code: "ACC-1", qty: 1 }] };
  const hubOf = async (more) => {
    const built = await buildFromDocument({ read: readFor([KL, PG]) }, { ...args, ...more });
    assert.equal(built.ok, true, built.error);
    return built.payload.requests[0].body.hubId;
  };
  assert.equal(await hubOf({ hub: "HQ PG" }), "hub-pg");
  assert.equal(await hubOf({}), undefined);
});

/** PUT a new status on a DRAFT order that has no hub; answers status and error. */
async function putDraft(hubs, body) {
  const order = { id: "so1", companySOId: "SO-1", customerId: "c1", customerName: "Customer One", status: "DRAFT", hubId: null, hubName: "", customerState: "" };
  const db = {
    prepare(sql) {
      let args = [];
      const rows = () => {
        if (/FROM sales_orders\b/i.test(sql)) return [order];
        if (/FROM delivery_hubs\b/i.test(sql)) return /WHERE id = \?/i.test(sql) ? hubs.filter((h) => h.id === args[0]) : hubs;
        return [];
      };
      const st = {
        bind: (...a) => ((args = a), st),
        first: async () => rows()[0] ?? null,
        all: async () => ({ results: rows(), success: true, meta: { changes: 1 } }),
        run: async () => ({ success: true, meta: { changes: 1 } }),
      };
      return st;
    },
    batch: (sts) => Promise.all(sts.map((s) => s.all())),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "ADMIN"); c.set("userId", "u1");
    await next();
  });
  app.route("/", soApp);
  const res = await app.request("/so1", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, {});
  return { status: res.status, text: await res.text() };
}

test("status change to confirmed or in production: refused without a hub, like the confirm button", async () => {
  for (const status of ["CONFIRMED", "IN_PRODUCTION"]) {
    const r = await putDraft([KL, PG], { status });
    assert.equal(r.status, 400, r.text);
    assert.match(r.text, /has no delivery hub/);
  }
});

test("status change to confirmed: a hub in the same save, or a customer without hubs, is not refused for the hub", async () => {
  assert.doesNotMatch((await putDraft([KL, PG], { status: "CONFIRMED", hubId: "hub-pg" })).text, /has no delivery hub/);
  assert.doesNotMatch((await putDraft([], { status: "CONFIRMED" })).text, /has no delivery hub/);
});
