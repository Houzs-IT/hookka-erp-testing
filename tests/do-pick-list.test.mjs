// Which delivery orders the invoice and return dialogs offer, and how many rows
// they read for it. These run the real route over an in-memory database.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import { isInvoiceableDo, missingInvoiceStep } from "../src/lib/invoiceable-do.ts";
import { inChunks } from "../src/api/lib/in-chunks.ts";

const { default: deliveryOrders } = await import("../src/api/routes/delivery-orders.ts");
const { loadRepairScopeByPo } = await import("../src/api/routes/delivery-orders/_helpers.ts");

const dor = (n, status, extra = {}) => ({
  id: `do${n}`, doNo: `DO-${n}`, salesOrderId: null, customerId: "c1", customerName: "Customer One",
  status, created_at: `2026-01-0${n}T00:00:00.000Z`, updated_at: "2026-01-09T00:00:00.000Z", ...extra,
});
const line = (n, doN, po, so) => ({
  id: `i${n}`, deliveryOrderId: `do${doN}`, productionOrderId: po, salesOrderNo: so, productCode: "BED", quantity: 1,
});
// Order A: cancelled DO-1 (its own), invoiced DO-2, delivered DO-3 shared with
// order B, held DO-4. DO-5 and DO-6 are order B's and another customer's.
const app = () => {
  const a = doApp({
    customers: [
      { id: "c1", code: "C1", name: "Customer One" },
      { id: "c2", code: "C2", name: "Customer Two" },
    ],
    sales_orders: [
      { id: "soA", companySOId: "SO-A", customerId: "c1", customerName: "Customer One", status: "DELIVERED" },
      { id: "soB", companySOId: "SO-B", customerId: "c1", customerName: "Customer One", status: "DELIVERED" },
      { id: "soC", companySOId: "", customerId: "c2", customerName: "Customer Two", status: "DELIVERED" },
    ],
    production_orders: [
      { id: "poA", poNo: "SO-A-01", salesOrderId: "soA" },
      { id: "poB", poNo: "SO-B-01", salesOrderId: "soB" },
      { id: "poC", poNo: "SO-C-01", salesOrderId: "soC" },
    ],
    delivery_orders: [
      dor(1, "CANCELLED", { salesOrderId: "soA" }),
      dor(2, "INVOICED", { salesOrderId: "soA" }),
      dor(3, "DELIVERED"),
      dor(4, "DELIVERED", { delivery_incomplete: 1 }),
      dor(5, "LOADED", { salesOrderId: "soB" }),
      dor(6, "DELIVERED", { customerId: "c2", customerName: "Customer Two" }),
    ],
    delivery_order_items: [
      line(1, 1, "poA", "SO-A"), line(2, 2, "poA", "SO-A"),
      line(3, 3, "poA", "SO-A"), line(4, 3, "poB", "SO-B"),
      line(5, 4, null, "SO-A"), // an old line that only knows the order's number
      line(6, 5, "poB", "SO-B"), line(7, 6, "poC", ""),
    ],
  });
  // Added to the live table by a later migration (0147).
  for (const col of ["customerSOId", "customerSO", "reference"]) a.exec(`ALTER TABLE delivery_orders ADD COLUMN ${col} TEXT`);
  a.exec("ALTER TABLE customers ADD COLUMN salesperson_user_id TEXT");
  a.exec("UPDATE customers SET salesperson_user_id = 'someone-else' WHERE id = 'c2'");
  return a;
};
const get = async (a, query, role = "SUPER_ADMIN") => {
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", a.DB); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", role);
    await next();
  });
  root.route("/", deliveryOrders);
  const res = await root.request(`/?${query}`, {}, {});
  return { status: res.status, body: await res.json() };
};
const nos = (r) => r.body.data.map((d) => d.doNo);

test("a delivery order shared by several orders is found for each of them", needsSqlite, async () => {
  const r = await get(app(), "fields=pick&salesOrderId=soA");
  assert.deepEqual(nos(r), ["DO-4", "DO-3", "DO-2", "DO-1"]);
  const shared = r.body.data.find((d) => d.doNo === "DO-3");
  assert.deepEqual(shared.salesOrderNos, ["SO-A", "SO-B"]);
  assert.equal(shared.lineCount, 2);
  // Cancelled, invoiced and held ones are read but never offered.
  assert.deepEqual(r.body.data.filter(isInvoiceableDo).map((d) => d.doNo), ["DO-3"]);
  assert.deepEqual(nos(await get(app(), "fields=pick&salesOrderId=soB")), ["DO-5", "DO-3"]);
});

test("an order without a number does not pick up lines without a number", needsSqlite, async () => {
  const a = app();
  a.insert("delivery_orders", dor(7, "DELIVERED"));
  a.insert("delivery_order_items", line(8, 7, "poA", ""));
  assert.deepEqual(nos(await get(a, "fields=pick&salesOrderId=soC")), ["DO-6"]);
  assert.deepEqual(nos(await get(a, "fields=pick&salesOrderId=nobody")), []);
});

test("the invoice list holds exactly what can be invoiced, the return list what was delivered", needsSqlite, async () => {
  const a = app();
  const invoice = await get(a, "fields=pick&for=invoice");
  assert.deepEqual(nos(invoice), ["DO-6", "DO-3"]);
  assert.deepEqual(Object.keys(invoice.body.data[0]).sort(), ["customerId", "customerName", "deliveryIncomplete", "doNo", "id", "status"]);
  assert.deepEqual(nos(await get(a, "fields=pick&for=return")), ["DO-6", "DO-4", "DO-3", "DO-2"]);
  a.exec("UPDATE delivery_orders SET reference = 'REF-9' WHERE id = 'do5'");
  const search = await get(a, "fields=pick&for=search");
  assert.equal(search.body.total, 6);
  assert.equal(search.body.data.find((d) => d.doNo === "DO-5").reference, "REF-9");
  assert.equal((await get(a, "fields=pick")).status, 400);
  assert.equal((await get(a, "fields=pick&for=toString")).status, 400);
});

test("a salesperson is not offered another salesperson's delivery orders", needsSqlite, async () => {
  const a = app();
  assert.deepEqual(nos(await get(a, "fields=pick&for=invoice", "SALES")), ["DO-3"]);
  assert.deepEqual(nos(await get(a, "fields=pick&for=return", "SALES")), ["DO-4", "DO-3", "DO-2"]);
  assert.equal((await get(a, "fields=pick&for=search", "SALES")).body.total, 5);
  assert.deepEqual(nos(await get(a, "fields=pick&salesOrderId=soC", "SALES")), []);
});

test("when nothing can be invoiced, one sentence names the missing step", () => {
  const step = (...dos) => missingInvoiceStep("SO-A", dos);
  const d = (doNo, status, deliveryIncomplete = false) => ({ doNo, status, deliveryIncomplete });
  assert.equal(step(), "SO-A has no delivery order yet: create one first.");
  assert.equal(step(d("DO-1", "CANCELLED")), "DO-1 was cancelled: create a new delivery order for SO-A first.");
  assert.equal(step(d("DO-1", "CANCELLED"), d("DO-2", "LOADED")), "DO-2 is not delivered yet: mark as delivered first.");
  assert.equal(step(d("DO-2", "DRAFT"), d("DO-3", "INVOICED"), d("DO-4", "IN_TRANSIT")), "DO-2, DO-4 are not delivered yet: mark as delivered first.");
  assert.match(step(d("DO-1", "DELIVERED", true), d("DO-2", "LOADED")), /^DO-1 was delivered with issues: mark the documents complete/);
  assert.equal(step(d("DO-1", "INVOICED")), "DO-1 is already invoiced: SO-A has no other delivery order to invoice.");
});

test("70,000 ids go in chunks the database accepts", async () => {
  const ids = Array.from({ length: 70_000 }, (_, i) => `po-${i}`);
  let biggest = 0;
  const rows = await inChunks(ids, async (chunk, ph) => {
    assert.equal(ph.split(",").length, chunk.length);
    biggest = Math.max(biggest, chunk.length);
    return chunk;
  });
  assert.deepEqual([rows.length, rows[0], rows.at(-1), biggest], [70_000, "po-0", "po-69999", 500]);
  assert.deepEqual(await inChunks([], () => assert.fail("nothing to read")), []);
});

test("the repair scopes of 70,000 production orders load, two columns each", async () => {
  const reads = [];
  const db = {
    prepare: (sql) => ({
      run: async () => ({}),
      bind: (...args) => ({
        all: async () => {
          if (args.length > 65_535) throw new Error("too many bound values");
          reads.push(sql);
          return { results: args.map((id) => (id === "po-1" ? { id, repairScope: "a" } : { id, repairscope: id === "po-2" ? "b" : null })) };
        },
      }),
    }),
  };
  const scopes = await loadRepairScopeByPo(db, Array.from({ length: 70_000 }, (_, i) => `po-${i}`));
  assert.equal(scopes.size, 70_000);
  assert.deepEqual([scopes.get("po-1"), scopes.get("po-2"), scopes.get("po-3")], ["a", "b", null]);
  assert.ok(reads.every((sql) => /^SELECT id, repairscope FROM/.test(sql)));
});

test("no dialog downloads the whole delivery order list any more", () => {
  const read = (p) => readFileSync(p, "utf8");
  const sales = read("src/pages/sales/index.tsx");
  assert.match(sales, /fields=pick&salesOrderId=/);
  assert.match(sales, /dos\.filter\(isInvoiceableDo\)/);
  assert.doesNotMatch(sales, /dord\.salesOrderId === row\.id/);
  for (const [file, use] of [
    ["src/pages/invoices/index.tsx", "invoice"],
    ["src/pages/delivery-returns/index.tsx", "return"],
    ["src/pages/m/config/forms.ts", "invoice"],
    ["src/pages/m/config/modules.ts", "search"],
  ]) {
    assert.ok(read(file).includes(`"/api/delivery-orders?fields=pick&for=${use}"`), file);
  }
  // Consignment goods are billed from their note, never from a delivery order.
  const consignment = read("src/pages/consignment/index.tsx");
  assert.doesNotMatch(consignment, /\/api\/delivery-orders|\/api\/invoices/);
  assert.match(consignment, /navigate\("\/consignment\/note\?tab=delivered"\)/);
  assert.match(read("src/api/routes/consignment-orders.ts"), /inChunks\(coIds/);
});
