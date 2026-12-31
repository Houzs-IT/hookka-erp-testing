// A driver scans a loading list of five orders. Every trip to the database costs the same
// wait, so what counts is how often the scan goes there and back.
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { doApp } from "../_do-cycle-db.mjs";
import qr from "../../src/api/routes/public-do-qr.ts";
import { loadDoValueMap } from "../../src/api/lib/do-value.ts";

const T = "2026-01-01T00:00:00.000Z";
const TOKEN = "0123456789abcdef".repeat(4);
const range = (n) => [...Array(n)].map((_, i) => i + 1);

function lorry(orders, lines, status, sosPerOrder = 1) {
  const dos = range(orders);
  const soOf = (d, j) => `${d}${j % sosPerOrder ? `s${j % sosPerOrder}` : ""}`;
  const items = dos.flatMap((d) => range(lines).map((j) => ({ d, j, k: `${d}_${j}`, so: soOf(d, j) })));
  const sos = dos.flatMap((d) => range(sosPerOrder).map((s) => soOf(d, s - 1)));
  const a = doApp({
    customers: [{ id: "c1", code: "C1", name: "C", email: "one@example.com", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 }],
    products: [{ id: "p1", code: "BED1", name: "Bed 1" }],
    sales_orders: sos.map((n) => ({ id: `so${n}`, companySOId: `SO-${n}`, customerId: "c1", customerName: "C", status: "READY_TO_SHIP", totalSen: 50000 * lines, created_at: T })),
    sales_order_items: items.map(({ j, k, so }) => ({ id: `soi${k}`, salesOrderId: `so${so}`, lineNo: j, productCode: "BED1", quantity: 1, unitPriceSen: 50000, lineTotalSen: 50000 })),
    production_orders: items.map(({ j, k, so }) => ({ id: `po${k}`, poNo: `SO-${so}-${j}`, salesOrderId: `so${so}`, salesOrderNo: `SO-${so}`, companySOId: `SO-${so}`, lineNo: j, quantity: 1, status: "COMPLETED", productCode: "BED1", productName: "Bed 1" })),
    delivery_orders: dos.map((n) => ({ id: `do${n}`, doNo: `DO-${n}`, salesOrderId: `so${n}`, customerId: "c1", customerName: "C", status, overdue: "PENDING", dispatchedAt: status === "DRAFT" ? null : T, created_at: T, updated_at: T })),
    delivery_order_items: items.map(({ d, j, k }) => ({ id: `i${k}`, deliveryOrderId: `do${d}`, productionOrderId: `po${k}`, poNo: `SO-${d}-${j}`, salesOrderNo: `SO-${d}`, productCode: "BED1", productName: "Bed 1", quantity: 1 })),
    fg_units: items.map(({ d, k }) => ({ id: `u${k}`, poId: `po${k}`, status: status === "DRAFT" ? "PENDING" : "LOADED", doId: `do${d}` })),
    fg_batches: items.map(({ k }) => ({ id: `b${k}`, productId: "p1", productionOrderId: `po${k}`, completedDate: "2026-01-01", originalQty: 9, remainingQty: 9, unitCostSen: 10000 })),
  });
  a.exec(`INSERT INTO packing_lists (id, packing_no, do_ids, qrtoken, org_id) VALUES ('pl1', 'PL-1', '${JSON.stringify(dos.map((n) => `do${n}`))}', '${TOKEN}', 'hookka')`);
  return a;
}

/** As postgres.js sends them: a statement with values takes two trips, one without takes one. */
function counting(sql, count) {
  const unsafe = (on) => (text, args, ...rest) => { count.trips += args?.length ? 2 : 1; count.asked.push(text); return on.unsafe(text, args, ...rest); };
  return {
    unsafe: unsafe(sql),
    begin: (work) => { count.trips += 2; return sql.begin((tx) => work({ unsafe: unsafe(tx) })); },
  };
}

// The second try at an email fires after 10 s; here it is held until the answer is back.
let held = null;
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms === 10_000 && held ? held.push(fn) : timeout(fn, ms === 10_000 ? 0 : ms, ...args));

async function scan(a, action) {
  const app = new Hono();
  const later = [];
  app.use("*", async (c, next) => { c.set("DB", a.DB); await next(); });
  app.route("/qr", qr);
  const count = { trips: 0, asked: [] };
  held = [];
  const own = a.postgres.sql;
  a.postgres.sql = counting(own, count);
  const res = await app.request(
    `/qr/${TOKEN}/advance`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) },
    {},
    { waitUntil(p) { later.push(p); }, passThroughOnException() {} },
  );
  const { data } = await res.json();
  const tripsBeforeAnswer = count.trips;
  const seconds = held;
  held = null;
  for (const go of seconds) go();
  await Promise.allSettled(later);
  a.postgres.sql = own;
  return { data, trips: tripsBeforeAnswer, asked: count.asked };
}

// The first scan of a process also makes the columns it needs.
test("warm up", async () => { await scan(lorry(1, 1, "DRAFT"), "DISPATCH"); await scan(lorry(1, 1, "LOADED"), "DELIVER"); });

for (const [action, from, to, most] of [["DISPATCH", "DRAFT", "LOADED", 100], ["DELIVER", "LOADED", "INVOICED", 150]]) {
  test(`${action} of five orders of twenty lines: at most ${most} trips to the database`, async () => {
    const a = lorry(5, 20, from);
    const { data, trips } = await scan(a, action);
    assert.equal(data.done, 5, JSON.stringify(data.results));
    assert.deepEqual(a.all("SELECT DISTINCT status FROM delivery_orders").map((r) => r.status), [to]);
    assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM outbox_emails").n), 5, "one email per order");
    assert.ok(trips <= most, `${trips} trips`);
  });
}

const isInvoice = (texts) => texts.some((sql) => /INSERT INTO invoices/i.test(sql));

test("an order the office cancels during the scan is FAILED; the other four go through", async () => {
  const a = lorry(5, 2, "LOADED");
  a.hooks.beforeBatch = async (texts) => {
    if (!isInvoice(texts)) return;
    a.hooks.beforeBatch = null;
    a.exec("UPDATE delivery_orders SET status = 'CANCELLED', updated_at = '2026-01-02T00:00:00.000Z' WHERE id = 'do1'");
  };
  const { data } = await scan(a, "DELIVER");
  assert.deepEqual(data.results.map((r) => r.outcome), ["FAILED", "DONE", "DONE", "DONE", "DONE"]);
  assert.equal(a.one("SELECT status FROM delivery_orders WHERE id = 'do1'").status, "CANCELLED");
  assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM invoices WHERE delivery_order_id = 'do1'").n), 0);
  assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM outbox_emails").n), 4);
});

test("an invoice number taken during the scan: the order gets the next one, once", async () => {
  const a = lorry(2, 2, "LOADED");
  let taken;
  a.hooks.beforeBatch = async (texts) => {
    if (!isInvoice(texts)) return;
    a.hooks.beforeBatch = null;
    // Invoice numbers go by the month in Malaysia.
    const now = new Date(Date.now() + 8 * 3600000).toISOString();
    taken = `INV-${now.slice(2, 4)}${now.slice(5, 7)}-001`;
    a.exec(`INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status) VALUES ('other', '${taken}', 'c1', 'C', 'SENT')`);
  };
  const { data } = await scan(a, "DELIVER");
  assert.equal(data.done, 2, JSON.stringify(data.results));
  const mine = a.all("SELECT invoice_no FROM invoices WHERE id <> 'other' ORDER BY 1").map((r) => r.invoice_no);
  assert.deepEqual(mine, [taken.replace(/1$/, "2"), taken.replace(/1$/, "3")]);
  assert.equal(Number(a.one("SELECT COUNT(*) AS n FROM ledger_journal_entries").n), 4);
});

test("a delivery of four sales orders costs the driver no more trips than one", async () => {
  const one = await scan(lorry(2, 4, "LOADED"), "DELIVER");
  const a = lorry(2, 4, "LOADED", 4);
  const four = await scan(a, "DELIVER");
  assert.equal(four.data.done, 2, JSON.stringify(four.data.results));
  assert.deepEqual(a.all("SELECT status, COUNT(*) AS n FROM sales_orders GROUP BY 1").map((r) => [r.status, Number(r.n)]), [["INVOICED", 8]]);
  assert.deepEqual(a.all("SELECT from_status AS f, to_status AS t, COUNT(DISTINCT so_id) AS n, COUNT(*) AS all_rows FROM so_status_changes GROUP BY 1, 2").map((r) => [r.f, r.t, Number(r.n), Number(r.all_rows)]), [["READY_TO_SHIP", "DELIVERED", 8, 8]]);
  assert.ok(four.trips <= one.trips, `${four.trips} trips, ${one.trips} for one sales order`);
});

test("after a scan that saved nothing, the page shows what the office made of the order", async () => {
  const a = lorry(1, 1, "LOADED");
  const early = a.DB.prepare;
  let cancelled = false;
  // The office cancels right after the scan has read its list.
  a.DB.prepare = (sql) => {
    if (!cancelled && /sales_order_items|FROM invoices|FROM fg_units/i.test(sql)) {
      cancelled = true;
      a.exec("UPDATE delivery_orders SET status = 'CANCELLED' WHERE id = 'do1'");
    }
    return early.call(a.DB, sql);
  };
  const { data } = await scan(a, "DELIVER");
  assert.deepEqual(data.results.map((r) => r.outcome), ["FAILED"]);
  assert.deepEqual(data.summary.dos.map((d) => d.status), ["CANCELLED"]);
});

test("pricing a delivery never reads the lines of the whole company", async () => {
  const wholeCompany = (asked) => asked.filter((sql) => /FROM sales_order_items/i.test(sql) && /WHERE s\."?org_?id"? = [?$]\d*\s*(\)|ORDER|$)/im.test(sql)).length;
  const own = await scan(lorry(2, 2, "LOADED"), "DELIVER");
  assert.equal(own.data.done, 2);
  assert.equal(wholeCompany(own.asked), 0);

  const a = lorry(2, 2, "LOADED");
  // Order 1's pieces have no line in their own sales order; another order sells the same code.
  a.exec("UPDATE sales_order_items SET product_code = 'OTHER' WHERE sales_order_id = 'so1'");
  a.exec("UPDATE sales_order_items SET unit_price_sen = 7700 WHERE sales_order_id = 'so2'");
  const { data, asked } = await scan(a, "DELIVER");
  assert.equal(data.done, 2);
  assert.equal(wholeCompany(asked), 0);
  const lines = a.all("SELECT ii.unit_price_sen AS p FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE i.delivery_order_id = 'do1'");
  assert.deepEqual(lines.map((l) => Number(l.p)), [7700, 7700]);
});

test("one code at two prices in an order: the invoice takes the first line, as the delivery value does", async () => {
  const a = lorry(1, 2, "LOADED");
  // Neither piece's size is on the order any more, so only the code is left to go by.
  a.exec("UPDATE production_orders SET size_code = 'GONE'");
  a.exec("UPDATE sales_order_items SET unit_price_sen = 7700 WHERE id = 'soi1_2'");
  // An edit writes the row again, behind the other one.
  a.exec("UPDATE sales_order_items SET quantity = 1 WHERE id = 'soi1_1'");
  const value = (await loadDoValueMap(a.DB, "hookka")).get("do1");
  const { data } = await scan(a, "DELIVER");
  assert.equal(data.done, 1, JSON.stringify(data.results));
  assert.equal(Number(a.one("SELECT subtotal_sen AS s FROM invoices").s), 100000);
  assert.equal(value, 100000);
});
