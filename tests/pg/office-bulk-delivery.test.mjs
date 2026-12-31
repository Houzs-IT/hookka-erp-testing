// The office ticks delivery orders and presses Mark Dispatched or Mark Delivered. As with
// the driver's scan, what the save costs is how often it goes to the database and back.
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { doApp } from "../_do-cycle-db.mjs";
import dos from "../../src/api/routes/delivery-orders.ts";
import { registerEntityAudit } from "../../src/api/lib/entity-audit-routes.ts";

const T = "2026-01-01T00:00:00.000Z";
const range = (n) => [...Array(n)].map((_, i) => i + 1);

function office(orders, lines, status) {
  const items = range(orders).flatMap((d) => range(lines).map((j) => ({ d, j, k: `${d}_${j}` })));
  return doApp({
    customers: [{ id: "c1", code: "C1", name: "C", email: "one@example.com", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 }],
    products: [{ id: "p1", code: "BED1", name: "Bed 1" }],
    sales_orders: range(orders).map((n) => ({ id: `so${n}`, companySOId: `SO-${n}`, customerId: "c1", customerName: "C", status: "READY_TO_SHIP", totalSen: 50000 * lines, created_at: T })),
    sales_order_items: items.map(({ d, j, k }) => ({ id: `soi${k}`, salesOrderId: `so${d}`, lineNo: j, productCode: "BED1", quantity: 1, unitPriceSen: 50000, lineTotalSen: 50000 })),
    production_orders: items.map(({ d, j, k }) => ({ id: `po${k}`, poNo: `SO-${d}-${j}`, salesOrderId: `so${d}`, salesOrderNo: `SO-${d}`, companySOId: `SO-${d}`, lineNo: j, quantity: 1, status: "COMPLETED", productCode: "BED1", productName: "Bed 1" })),
    delivery_orders: range(orders).map((n) => ({ id: `do${n}`, doNo: `DO-${n}`, salesOrderId: `so${n}`, customerId: "c1", customerName: "C", status, overdue: "PENDING", dispatchedAt: status === "DRAFT" ? null : T, created_at: T, updated_at: T })),
    delivery_order_items: items.map(({ d, j, k }) => ({ id: `i${k}`, deliveryOrderId: `do${d}`, productionOrderId: `po${k}`, poNo: `SO-${d}-${j}`, salesOrderNo: `SO-${d}`, productCode: "BED1", productName: "Bed 1", quantity: 1 })),
    fg_units: items.map(({ d, k }) => ({ id: `u${k}`, poId: `po${k}`, status: status === "DRAFT" ? "PENDING" : "LOADED", doId: `do${d}` })),
    fg_batches: items.map(({ k }) => ({ id: `b${k}`, productId: "p1", productionOrderId: `po${k}`, completedDate: "2026-01-01", originalQty: 9, remainingQty: 9, unitCostSen: 10000 })),
  });
}

/** As postgres.js sends them: a statement with values takes two trips, one without takes one. */
function counting(sql, count) {
  const unsafe = (on) => (text, args, ...rest) => { count.trips += args?.length ? 2 : 1; return on.unsafe(text, args, ...rest); };
  return {
    unsafe: unsafe(sql),
    begin: (work) => { count.trips += 2; return sql.begin((tx) => work({ unsafe: unsafe(tx) })); },
  };
}

// The email goes out 10 s after the save; here it is held until the answer is back.
let held = null;
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms === 10_000 && held ? held.push(fn) : timeout(fn, ms === 10_000 ? 0 : ms, ...args));

async function save(a, ids, status, method = "POST") {
  const app = new Hono();
  const later = [];
  app.use("*", async (c, next) => { c.set("DB", a.DB); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  registerEntityAudit(app);
  app.route("/api/delivery-orders", dos);
  const count = { trips: 0 };
  held = [];
  const own = a.postgres.sql;
  a.postgres.sql = counting(own, count);
  const res = await app.request(
    `/api/delivery-orders/${method === "PUT" ? ids[0] : "bulk-status"}`,
    { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(method === "PUT" ? { status } : { ids, status }) },
    {},
    { waitUntil(p) { later.push(p); }, passThroughOnException() {} },
  );
  const { data, error } = await res.json();
  const trips = count.trips;
  const emails = held;
  held = null;
  for (const go of emails) go();
  await Promise.allSettled(later);
  a.postgres.sql = own;
  return { results: data?.results, error, trips };
}
const ids = (n) => range(n).map((i) => `do${i}`);

// The first save of a process also makes the columns it needs.
test("warm up", async () => { await save(office(1, 1, "DRAFT"), ["do1"], "LOADED"); await save(office(1, 1, "LOADED"), ["do1"], "DELIVERED"); });

for (const [status, from, to, most] of [["LOADED", "DRAFT", "LOADED", 100], ["DELIVERED", "LOADED", "INVOICED", 150]]) {
  test(`five orders of twenty lines to ${status}: at most ${most} trips to the database`, async () => {
    const a = office(5, 20, from);
    const { results, trips } = await save(a, ids(5), status);
    assert.deepEqual(results.map((r) => r.ok), [true, true, true, true, true], JSON.stringify(results));
    assert.deepEqual(a.all("SELECT DISTINCT status FROM delivery_orders").map((r) => r.status), [to]);
    assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM outbox_emails").n), 5, "one email per order");
    assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM audit_events WHERE resource = 'delivery-orders' AND source = 'ui'").n), 5, "one log row per order");
    assert.ok(trips <= most, `${trips} trips`);
  });
}

// Reads kept from one order must not reach the next one stale: two orders share a sales
// order and its stock, the third stands alone.
const ROWS = {
  delivery_orders: "id, status", sales_orders: "id, status", fg_units: "id, status, do_id",
  invoices: "invoice_no, delivery_order_id, status, subtotal_sen, total_sen",
  invoice_items: "product_code, quantity, unit_price_sen, total_sen",
  fg_batches: "id, remaining_qty", customers: "id, outstanding_sen",
};
const FULL = ["ledger_journal_entries", "cost_ledger", "stock_movements", "so_status_changes", "audit_events"];
/** Ids and times are made up fresh by every save; a made-up id becomes its order of appearance per table. */
const plain = (rows) => rows.map((r) => JSON.stringify(r)
  .replace(/[a-z]+-[0-9a-f-]{8,36}/g, "<id>")
  .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+(Z|\+00)?/g, "<t>")
  .replace(/"[^"]*hash[^"]*":"[^"]*"/gi, '"hash"')).sort();
for (const [status, from] of [["LOADED", "DRAFT"], ["DELIVERED", "LOADED"]]) {
  test(`three orders to ${status}, two of one sales order, leave the rows of three single saves`, async () => {
    const shared = () => {
      const a = office(3, 2, from);
      a.exec("UPDATE delivery_orders SET sales_order_id = 'so1' WHERE id = 'do2'");
      a.exec("UPDATE production_orders SET sales_order_id = 'so1', sales_order_no = 'SO-1', company_so_id = 'SO-1' WHERE id LIKE 'po2%'");
      a.exec("UPDATE sales_order_items SET sales_order_id = 'so1', line_no = line_no + 2 WHERE id LIKE 'soi2%'");
      a.exec("UPDATE delivery_order_items SET sales_order_no = 'SO-1' WHERE delivery_order_id = 'do2'");
      return a;
    };
    const single = shared();
    for (const id of ids(3)) await save(single, [id], status, "PUT");
    const bulk = shared();
    const { results } = await save(bulk, ids(3), status);
    assert.deepEqual(results.map((r) => r.ok), [true, true, true], JSON.stringify(results));
    for (const [table, cols] of [...Object.entries(ROWS), ...FULL.map((t) => [t, "*"])]) {
      const of = (a) => plain(a.all(`SELECT ${cols} FROM ${table}`));
      const want = of(single);
      if (status === "DELIVERED" && table !== "stock_movements" && table !== "so_status_changes") assert.ok(want.length > 0, `${table} is empty`);
      assert.deepEqual(of(bulk), want, table);
    }
  });
}

const isInvoice = (texts) => texts.some((sql) => /INSERT INTO invoices/i.test(sql));

test("an order cancelled by somebody else during the save is refused; the others go through", async () => {
  const a = office(3, 2, "LOADED");
  a.hooks.beforeBatch = async (texts) => {
    if (!isInvoice(texts)) return;
    a.hooks.beforeBatch = null;
    a.exec("UPDATE delivery_orders SET status = 'CANCELLED', updated_at = '2026-01-02T00:00:00.000Z' WHERE id = 'do1'");
  };
  const { results } = await save(a, ids(3), "DELIVERED");
  assert.deepEqual(results.map((r) => r.ok), [false, true, true]);
  assert.ok(results[0].error);
  assert.equal(a.one("SELECT status FROM delivery_orders WHERE id = 'do1'").status, "CANCELLED");
  assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM invoices WHERE delivery_order_id = 'do1'").n), 0);
});

test("an invoice number taken during the save: the order gets the next one, once", async () => {
  const a = office(2, 2, "LOADED");
  let taken;
  a.hooks.beforeBatch = async (texts) => {
    if (!isInvoice(texts)) return;
    a.hooks.beforeBatch = null;
    // Invoice numbers go by the month in Malaysia.
    const now = new Date(Date.now() + 8 * 3600000).toISOString();
    taken = `INV-${now.slice(2, 4)}${now.slice(5, 7)}-001`;
    a.exec(`INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status) VALUES ('other', '${taken}', 'c1', 'C', 'SENT')`);
  };
  const { results } = await save(a, ids(2), "DELIVERED");
  assert.deepEqual(results.map((r) => r.ok), [true, true], JSON.stringify(results));
  assert.deepEqual(
    a.all("SELECT invoice_no FROM invoices WHERE id <> 'other' ORDER BY 1").map((r) => r.invoice_no),
    [taken.replace(/1$/, "2"), taken.replace(/1$/, "3")],
  );
  assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM ledger_journal_entries").n), 4);
});
