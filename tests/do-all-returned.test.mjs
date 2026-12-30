// A delivery order whose goods ALL came back bills the customer nothing (owner
// 2026-12-27). The delivery used to fall back to the sales order's own lines
// and bill it in full. These run the real routes over an in-memory database:
// the driver's scan, the office, the return page and the invoice page.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import * as qty from "../src/lib/delivery-return-qty.ts";
import { isInvoiceableDo, missingInvoiceStep } from "../src/lib/invoiceable-do.ts";
import { summariseUninvoiced } from "../src/api/lib/mcp-round4.ts";
import { summariseShippedNotInvoiced } from "../src/api/lib/mcp-quick.ts";
import { collectComplianceData } from "../src/api/lib/compliance-report.ts";
import { collectDeliveryBrief } from "../src/api/lib/delivery-agent.ts";
import { documentsStuck } from "../src/api/lib/kpi-metrics.ts";

const routes = {
  "/do": (await import("../src/api/routes/delivery-orders.ts")).default,
  "/invoices": (await import("../src/api/routes/invoices.ts")).default,
  "/returns": (await import("../src/api/routes/delivery-returns.ts")).default,
  "/qr": (await import("../src/api/routes/public-do-qr.ts")).default,
};

const T = "2026-01-01T00:00:00.000Z";
const TOKEN = "0123456789abcdef".repeat(4);
const CAME_BACK = "Everything on DO-1 came back: there is nothing to invoice.";
const bed = (n, q) => ({ id: `i${n}`, deliveryOrderId: "do1", productionOrderId: `po${n}`, poNo: `SO-1-0${n}`, salesOrderNo: "SO-1", productCode: `BED${n}`, productName: `Bed ${n}`, quantity: q });
// 2 of BED1 at RM 500 and 1 of BED2 at RM 300, on one order and one lorry.
const world = (change = () => {}) => {
  const rows = {
    customers: [{ id: "c1", code: "C1", name: "Customer One", email: "one@example.com", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 }],
    products: [{ id: "p1", code: "BED1", name: "Bed 1" }, { id: "p2", code: "BED2", name: "Bed 2" }],
    sales_orders: [{ id: "so1", companySOId: "SO-1", customerId: "c1", customerName: "Customer One", status: "READY_TO_SHIP", totalSen: 130000, created_at: T }],
    sales_order_items: [
      { id: "soi1", salesOrderId: "so1", lineNo: 1, productCode: "BED1", quantity: 2, unitPriceSen: 50000, lineTotalSen: 100000 },
      { id: "soi2", salesOrderId: "so1", lineNo: 2, productCode: "BED2", quantity: 1, unitPriceSen: 30000, lineTotalSen: 30000 },
    ],
    production_orders: [
      { id: "po1", poNo: "SO-1-01", salesOrderId: "so1", salesOrderNo: "SO-1", companySOId: "SO-1", lineNo: 1, quantity: 2, status: "COMPLETED", productCode: "BED1", productName: "Bed 1" },
      { id: "po2", poNo: "SO-1-02", salesOrderId: "so1", salesOrderNo: "SO-1", companySOId: "SO-1", lineNo: 2, quantity: 1, status: "COMPLETED", productCode: "BED2", productName: "Bed 2" },
    ],
    delivery_orders: [{ id: "do1", doNo: "DO-1", salesOrderId: "so1", customerId: "c1", customerName: "Customer One", status: "LOADED", overdue: "PENDING", dispatchedAt: T, created_at: T, updated_at: T }],
    delivery_order_items: [bed(1, 2), bed(2, 1)],
    fg_units: [["u1", "po1"], ["u2", "po1"], ["u3", "po2"]].map(([id, poId]) => ({ id, poId, status: "LOADED", doId: "do1" })),
    fg_batches: [1, 2].map((n) => ({ id: `b${n}`, productId: `p${n}`, productionOrderId: `po${n}`, completedDate: "2026-01-01", originalQty: 9, remainingQty: 9, unitCostSen: 10000 })),
  };
  change(rows);
  const a = doApp(rows);
  const add = (table, cols) => cols.split(" ").forEach((c) => a.exec(`ALTER TABLE ${table} ADD COLUMN ${c} TEXT`));
  add("delivery_orders", "qrtoken customerSOId customerSO reference");
  add("delivery_returns", "do_no sales_order_id company_so_id customer_id customer_name customer_po_id return_type service_case_id service_order_id credit_note_id reason notes returned_at created_at updated_at org_id");
  add("delivery_return_items", "po_no product_name wip_label problem disposition fg_unit_id was_invoiced fabric_code size_label special_order sales_order_no customer_po customer_so reference item_category divan_height_inches leg_height_inches gap_inches");
  add("invoice_items", "discountSen");
  a.exec(`UPDATE delivery_orders SET qrtoken = '${TOKEN}'`);
  a.send = async (method, path, body) => {
    const app = new Hono();
    app.onError((e, c) => c.json({ error: `CRASH ${e?.stack ?? e}` }, 500));
    app.use("*", async (c, next) => {
      c.set("DB", a.handle ?? a.DB); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
      await next();
    });
    for (const [at, r] of Object.entries(routes)) app.route(at, r);
    const later = [];
    const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, ...(body || method !== "GET" ? { body: JSON.stringify(body ?? {}) } : {}) },
      {}, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
    const out = { status: res.status, body: await res.json() };
    await Promise.allSettled(later);
    return out;
  };
  return a;
};
const ok = (r) => { assert.ok(r.status < 300, JSON.stringify(r.body)); return r.body; };
const refused = (r, words) => assert.deepEqual([r.status, r.body.error], [409, words]);
const doRow = (a) => a.one("SELECT * FROM delivery_orders WHERE id = 'do1'");
const so = (a) => a.one("SELECT status FROM sales_orders WHERE id = 'so1'").status;
const invoices = (a) => a.all("SELECT status, totalSen FROM invoices ORDER BY rowid").map((r) => `${r.status} ${r.totalSen}`);
const billed = (a) => a.all("SELECT productCode, quantity, unitPriceSen, totalSen, delivery_order_item_id AS line FROM invoice_items ORDER BY rowid")
  .map((r) => `${r.line} ${r.productCode} ${r.quantity} x ${r.unitPriceSen} = ${r.totalSen}`);
const ALL = [{ productionOrderId: "po1", productCode: "BED1", quantity: 2 }, { productionOrderId: "po2", productCode: "BED2", quantity: 1 }];
const giveBack = async (a, items = ALL) => ok(await a.send("POST", "/returns", { deliveryOrderId: "do1", items })).data?.id
  ?? a.one("SELECT id FROM delivery_returns ORDER BY rowid DESC").id;
const deliver = async (a, extra = {}) => ok(await a.send("PUT", "/do/do1", { status: "DELIVERED", ...extra }));
const scan = async (a, ids) => ok(await a.send("POST", `/qr/${TOKEN}/advance`, { action: "DELIVER", returnItems: { do1: ids } }));
const nothingBilled = (a) => {
  assert.deepEqual(invoices(a), []);
  assert.deepEqual(billed(a), []);
  assert.deepEqual([doRow(a).status, so(a)], ["DELIVERED", "DELIVERED"]);
  assert.equal(a.one("SELECT outstandingSen AS n FROM customers").n, 0);
  assert.equal(a.one("SELECT COUNT(*) AS n FROM ledger_journal_entries WHERE sourceType LIKE '%nvoice%'").n, 0);
  assert.equal(a.one("SELECT COUNT(*) AS n FROM outbox_emails").n, 0, "no invoice, so no invoice email");
};

test("the driver ticks everything as returned: no invoice, not even one of RM 0", needsSqlite, async () => {
  const a = world();
  await scan(a, ["po1", "po2"]);
  assert.equal(a.one("SELECT COUNT(*) AS n FROM delivery_return_items").n, 2);
  nothingBilled(a);
});

test("the driver's return counts although a cached read still says nothing came back", needsSqlite, async () => {
  for (const [ids, want] of [[["po1", "po2"], []], [["po2"], ["SENT 100000"]]]) {
    const a = world();
    // Hyperdrive answers the same SELECT from its cache for a minute; a read in a batch is not cached.
    const seen = new Map();
    a.handle = {
      batch: (l) => a.DB.batch(l),
      prepare: (sql) => {
        const wrap = (st, args) => new Proxy(st, {
          get(t, k) {
            if (k === "bind") return (...x) => wrap(t.bind(...x), x);
            if (k !== "all" || !/^\s*SELECT[\s\S]*FROM delivery_return_items/.test(sql)) return typeof t[k] === "function" ? t[k].bind(t) : t[k];
            const key = JSON.stringify([/GROUP BY/.test(sql) ? sql : "lines", args]);
            return async () => seen.get(key) ?? (seen.set(key, await t.all()), seen.get(key));
          },
        });
        return wrap(a.DB.prepare(sql), []);
      },
    };
    await scan(a, ids);
    assert.deepEqual(invoices(a), want);
  }
});

test("delivered with issues, everything returned, then resolved: still no invoice", needsSqlite, async () => {
  const a = world();
  await deliver(a, { deliveryIncomplete: true });
  await giveBack(a);
  refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }), CAME_BACK);
  ok(await a.send("POST", "/do/do1/resolve-incomplete"));
  assert.equal(doRow(a).delivery_incomplete, 0);
  nothingBilled(a);
});

test("no road makes the invoice by hand, and each says why", needsSqlite, async () => {
  const a = world();
  await scan(a, ["po1", "po2"]);
  refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }), CAME_BACK);
  refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1", lines: [{ deliveryOrderItemId: "i1", quantity: 1 }] }), CAME_BACK);
  refused(await a.send("PUT", "/do/do1", { status: "INVOICED" }), CAME_BACK);
  assert.equal(ok(await a.send("GET", "/do/do1/billable-lines")).data.refusal, CAME_BACK);
  assert.equal(ok(await a.send("GET", "/do/do1")).data.nothingToInvoice, true);
  assert.deepEqual(ok(await a.send("GET", "/do?fields=pick&for=invoice")).data, []);
  const forSo = ok(await a.send("GET", "/do?fields=pick&salesOrderId=so1")).data;
  assert.deepEqual(forSo.filter(isInvoiceableDo), []);
  assert.equal(missingInvoiceStep("SO-1", forSo), CAME_BACK);
  nothingBilled(a);
});

test("the lists of delivered, not invoiced leave it out, and only it", needsSqlite, async () => {
  const lists = async (a) => {
    const out = [];
    for (const q of ["?status=SIGNED,DELIVERED&page=1&limit=50", ""]) {
      const reply = ok(await a.send("GET", `/do${q}`));
      out.push(summariseUninvoiced(reply.data, "2026-02-01", "", false).count, summariseShippedNotInvoiced(reply, "2026-02-01", "").count);
    }
    return out;
  };
  const all = world();
  await scan(all, ["po1", "po2"]);
  all.exec("DELETE FROM invoices");
  all.exec("UPDATE delivery_orders SET status = 'DELIVERED'");
  assert.deepEqual(await lists(all), [0, 0, 0, 0]);
  // One bed stayed and its invoice was voided: it still has to be billed.
  const part = world();
  await scan(part, ["po1"]);
  part.exec("UPDATE invoices SET status = 'CANCELLED'");
  part.exec("UPDATE delivery_orders SET status = 'DELIVERED'");
  part.exec("UPDATE delivery_order_items SET invoiced_qty = 0");
  assert.deepEqual(await lists(part), [1, 1, 1, 1]);
  assert.equal("nothingToInvoice" in ok(await part.send("GET", "/do/do1")).data, false);
});

test("the goods go out again later and are billed then", needsSqlite, async () => {
  const a = world();
  await scan(a, ["po1", "po2"]);
  const ret = a.one("SELECT id FROM delivery_returns").id;
  ok(await a.send("POST", `/returns/${ret}/return-to-stock`));
  ok(await a.send("POST", `/returns/${ret}/cancel`));
  ok(await a.send("PUT", "/do/do1", { status: "CANCELLED" }));
  ok(await a.send("POST", "/do/do1/revive"));
  ok(await a.send("PUT", "/do/do1", { status: "LOADED" }));
  await deliver(a);
  assert.deepEqual(invoices(a), ["SENT 130000"]);
  assert.deepEqual([doRow(a).status, so(a)], ["INVOICED", "INVOICED"]);
});

test("the return was a mistake: cancel it and bill the delivery by hand", needsSqlite, async () => {
  const a = world();
  await scan(a, ["po1", "po2"]);
  ok(await a.send("POST", `/returns/${a.one("SELECT id FROM delivery_returns").id}/cancel`));
  assert.equal(ok(await a.send("GET", "/do?fields=pick&for=invoice")).data.length, 1);
  ok(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }));
  assert.deepEqual(billed(a), ["i1 BED1 2 x 50000 = 100000", "i2 BED2 1 x 30000 = 30000"]);
});

test("repaired and delivered again: it can be billed, for what is back with the customer", needsSqlite, async () => {
  const a = world();
  await deliver(a, { deliveryIncomplete: true });
  const repaired = await giveBack(a, [ALL[0]]);
  await giveBack(a, [ALL[1]]);
  ok(await a.send("POST", "/do/do1/resolve-incomplete"));
  nothingBilled(a);
  a.exec(`UPDATE delivery_returns SET status = 'SERVICE_SPAWNED' WHERE id = '${repaired}'`);
  refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }), CAME_BACK);
  ok(await a.send("POST", `/returns/${repaired}/mark-redelivered`));
  ok(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }));
  assert.deepEqual(billed(a), ["i1 BED1 2 x 50000 = 100000"]);
});

const open = async (a) => {
  const { data } = ok(await a.send("GET", "/do/do1/billable-lines"));
  return { lines: data.lines.map((l) => l.remainingQty), left: data.remainingQty, away: data.cameBackQty, refusal: data.refusal };
};
const REST_BACK = "What stayed with the customer on DO-1 is already invoiced. The rest came back: invoice it once it is re-delivered.";
const redeliver = async (a, id) => {
  a.exec(`UPDATE delivery_returns SET status = 'SERVICE_SPAWNED' WHERE id = '${id}'`);
  ok(await a.send("POST", `/returns/${id}/mark-redelivered`));
};

test("a part came back, was repaired and re-delivered: it is billed once, never twice", needsSqlite, async () => {
  const a = world();
  const ret = await giveBack(a, [{ ...ALL[0], quantity: 1 }]);
  await deliver(a);
  assert.deepEqual([invoices(a), doRow(a).status], [["SENT 80000"], "DELIVERED"]);
  // Still at the factory: the dialog and the save say the same.
  assert.deepEqual(await open(a), { lines: [0, 0], left: 0, away: 1, refusal: REST_BACK });
  refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }), REST_BACK);
  await redeliver(a, ret);
  assert.deepEqual(await open(a), { lines: [1, 0], left: 1, away: 0, refusal: null });
  ok(await a.send("POST", "/invoices", { deliveryOrderId: "do1", lines: [{ deliveryOrderItemId: "i1", quantity: 1 }] }));
  assert.deepEqual(billed(a), ["i1 BED1 1 x 50000 = 50000", "i2 BED2 1 x 30000 = 30000", "i1 BED1 1 x 50000 = 50000"]);
  assert.equal(doRow(a).status, "INVOICED");
  assert.equal((await open(a)).left, 0);
  assert.ok((await a.send("POST", "/invoices", { deliveryOrderId: "do1" })).status >= 400);
  assert.equal(invoices(a).length, 2);
});

test("a part came back before the first bill: the dialog offers only what stayed", needsSqlite, async () => {
  const a = world();
  await deliver(a, { deliveryIncomplete: true });
  a.exec("UPDATE delivery_orders SET delivery_incomplete = 0");
  const ret = await giveBack(a, [{ ...ALL[0], quantity: 1 }]);
  assert.deepEqual(await open(a), { lines: [1, 1], left: 2, away: 1, refusal: null });
  await redeliver(a, ret);
  assert.deepEqual(await open(a), { lines: [2, 1], left: 3, away: 0, refusal: null });
  ok(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }));
  assert.deepEqual(billed(a), ["i1 BED1 2 x 50000 = 100000", "i2 BED2 1 x 30000 = 30000"]);
  assert.equal(doRow(a).status, "INVOICED");
});

test("billed first, then a part came back and was re-delivered: nothing more to bill", needsSqlite, async () => {
  const a = world();
  await deliver(a);
  await redeliver(a, await giveBack(a, [{ ...ALL[0], quantity: 1 }]));
  assert.equal((await open(a)).left, 0);
  assert.ok((await a.send("POST", "/invoices", { deliveryOrderId: "do1" })).status >= 400);
  assert.deepEqual(invoices(a), ["SENT 130000"]);
});

test("an old delivery order without production orders", needsSqlite, async () => {
  const old = (rows) => rows.delivery_order_items.forEach((l) => { l.productionOrderId = null; });
  const lines = ALL.map((l) => ({ ...l, productionOrderId: null }));
  const a = world(old);
  await giveBack(a, lines);
  await deliver(a);
  nothingBilled(a);
  const part = world(old);
  await giveBack(part, [lines[0]]);
  await deliver(part);
  assert.equal(invoices(part).length, 1, "a part return bills as before");
});

// ── The roads that must not change ──────────────────────────────────────────

test("nothing came back, a part came back, billed in two parts, billed again after a void", needsSqlite, async () => {
  const whole = world();
  await deliver(whole);
  assert.deepEqual(billed(whole), ["i1 BED1 2 x 50000 = 100000", "i2 BED2 1 x 30000 = 30000"]);
  assert.deepEqual([invoices(whole), doRow(whole).status, so(whole)], [["SENT 130000"], "INVOICED", "INVOICED"]);

  const part = world();
  await giveBack(part, [{ ...ALL[0], quantity: 1 }]);
  await deliver(part);
  assert.deepEqual(billed(part), ["i1 BED1 1 x 50000 = 50000", "i2 BED2 1 x 30000 = 30000"]);

  const two = world();
  await deliver(two, { deliveryIncomplete: true });
  two.exec("UPDATE delivery_orders SET delivery_incomplete = 0");
  ok(await two.send("POST", "/invoices", { deliveryOrderId: "do1", lines: [{ deliveryOrderItemId: "i1", quantity: 1 }] }));
  assert.equal(doRow(two).status, "DELIVERED");
  ok(await two.send("POST", "/invoices", { deliveryOrderId: "do1" }));
  assert.deepEqual(billed(two), ["i1 BED1 1 x 50000 = 50000", "i1 BED1 1 x 50000 = 50000", "i2 BED2 1 x 30000 = 30000"]);

  const again = world();
  await deliver(again);
  const no = again.one("SELECT invoiceNo FROM invoices").invoiceNo;
  ok(await again.send("POST", "/do/do1/reverse-to-dispatched"));
  await deliver(again);
  assert.equal(again.one("SELECT invoiceNo FROM invoices WHERE status <> 'CANCELLED'").invoiceNo, no);
  assert.deepEqual(invoices(again).sort(), ["CANCELLED 130000", "SENT 130000"]);
});

test("goods that stayed but have no price of their own still use the order's figures", needsSqlite, async () => {
  // Fallback 1: the order's lines. Fallback 2: the order's total.
  const strange = (rows) => {
    rows.production_orders.forEach((p) => { p.lineNo = 9; });
    rows.sales_order_items.forEach((l) => { l.productCode = `X-${l.productCode}`; });
  };
  const byLines = world(strange);
  await deliver(byLines);
  assert.deepEqual(billed(byLines), ["null X-BED1 2 x 50000 = 100000", "null X-BED2 1 x 30000 = 30000"]);
  const byTotal = world((rows) => { strange(rows); rows.sales_order_items = []; });
  await deliver(byTotal);
  assert.deepEqual(invoices(byTotal), ["SENT 130000"]);
  const back = world(strange);
  await scan(back, ["po1", "po2"]);
  nothingBilled(back);
});

test("a part came back and what stayed has no price: held with the reason, never sent at RM 0", needsSqlite, async () => {
  const noMatch = (rows) => {
    rows.production_orders.forEach((p) => { p.lineNo = 9; });
    rows.sales_order_items.forEach((l) => { l.productCode = `X-${l.productCode}`; });
  };
  const HELD = "DO-1 is delivered but not invoiced: part of it came back, and no sales order line gives a price for Bed 1 (BED1).";
  const says = async (a) => {
    nothingBilled(a);
    refused(await a.send("GET", "/do/do1/billable-lines"), HELD);
    refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1" }), HELD);
    refused(await a.send("POST", "/invoices", { deliveryOrderId: "do1", lines: [{ deliveryOrderItemId: "i1", quantity: 1 }] }), HELD);
    const doc = ok(await a.send("GET", "/do/do1")).data;
    assert.deepEqual([doc.invoiceHeld, "nothingToInvoice" in doc], [HELD, false]);
    nothingBilled(a);
  };
  const door = world(noMatch);
  await scan(door, ["po2"]);
  await says(door);
  const office = world(noMatch);
  await giveBack(office, [ALL[1]]);
  assert.equal((await deliver(office)).data.invoiceHeld, HELD);
  await says(office);
  const ticked = world(noMatch);
  await giveBack(ticked, [ALL[1]]);
  assert.deepEqual(ok(await ticked.send("POST", "/do/bulk-status", { ids: ["do1"], status: "DELIVERED" })).data.results,
    [{ id: "do1", ok: true, status: 200, error: null, invoiceHeld: HELD }]);
  await says(ticked);
  const later = world(noMatch);
  await deliver(later, { deliveryIncomplete: true });
  await giveBack(later, [ALL[1]]);
  assert.equal(ok(await later.send("POST", "/do/do1/resolve-incomplete")).data.invoiceHeld, HELD);
  await says(later);
  // The order line is put right: the reason goes, and what stayed is billed.
  later.exec("UPDATE sales_order_items SET productCode = 'BED1' WHERE id = 'soi1'");
  assert.equal("invoiceHeld" in ok(await later.send("GET", "/do/do1")).data, false);
  ok(await later.send("POST", "/invoices", { deliveryOrderId: "do1" }));
  assert.deepEqual(billed(later), ["i1 BED1 2 x 50000 = 100000"]);
});

test("what was charged for came back and only a free item stayed: nothing is charged", needsSqlite, async () => {
  const a = world((rows) => {
    const free = rows.sales_order_items.find((l) => l.productCode === "BED2");
    free.unitPriceSen = 0;
    free.lineTotalSen = 0;
  });
  await scan(a, ["po1"]);
  assert.deepEqual(billed(a), ["i2 BED2 1 x 0 = 0"]);
  assert.deepEqual(invoices(a), ["SENT 0"]);
  assert.equal(a.one("SELECT outstandingSen AS n FROM customers").n, 0);
});

// ── The rule and the reports ────────────────────────────────────────────────

test("everythingCameBack", () => {
  const { everythingCameBack } = qty;
  const l = (po, code, quantity) => ({ productionOrderId: po, productCode: code, quantity });
  const two = [l("po1", "A", 2), l("po1", "A", 1)];
  assert.equal(everythingCameBack(two, [l("po1", "A", 2), l("po1", "A", 1)]), true);
  assert.equal(everythingCameBack(two, [l("po1", "A", 2)]), false);
  assert.equal(everythingCameBack(two, [l("po2", "A", 3)]), false);
  assert.equal(everythingCameBack(two, []), false);
  assert.equal(everythingCameBack([], [l("po1", "A", 1)]), false);
  assert.equal(everythingCameBack([l("po1", "A", 1), l(null, "B", 1)], [l("po1", "A", 1)]), false);
  assert.equal(everythingCameBack([l(null, "B", 2)], [l(null, "B", 2)]), true);
  assert.equal(everythingCameBack([l(null, null, 1)], [l(null, "", 1)]), false);
});

test("the health report, the delivery brief and the office's invoicing target", needsSqlite, async () => {
  const report = async (ids) => {
    // Order 1 rides DO-1 alone. DO-2 is a normal, uninvoiced delivery of order 2.
    const a = world((rows) => {
      rows.sales_orders.push({ ...rows.sales_orders[0], id: "so2", companySOId: "SO-2", status: "DELIVERED" });
      rows.delivery_orders.push({ ...rows.delivery_orders[0], id: "do2", doNo: "DO-2", salesOrderId: "so2", status: "DELIVERED" });
      rows.delivery_order_items.push({ ...bed(3, 1), deliveryOrderId: "do2", salesOrderNo: "SO-2" });
    });
    await scan(a, ids);
    a.exec("DELETE FROM invoices");
    a.exec("UPDATE delivery_orders SET status = 'DELIVERED', deliveredAt = '2026-01-02T00:00:00.000Z'");
    a.exec("UPDATE sales_orders SET status = 'DELIVERED'");
    // These reports read many tables this world does not have: those answer nothing.
    const quiet = (st) => ({
      bind: (...x) => quiet(st.bind(...x)),
      all: () => st.all().catch(() => ({ results: [] })),
      first: () => st.first().catch(() => null),
      run: () => st.run().catch(() => ({ success: true, meta: { changes: 0 } })),
    });
    const db = { prepare: (sql) => quiet(a.DB.prepare(sql)), batch: async () => [] };
    const health = await collectComplianceData(db, "2026-02-01");
    const brief = await collectDeliveryBrief(db, "hookka", "2026-02-01");
    const kpi = await documentsStuck({ var: { DB: db }, get: () => "hookka" }, "2026-01");
    return [
      health.groups.doNotInvoiced.map((d) => d.doNo).sort(),
      health.groups.soNoInvoice.map((s) => s.companySOId),
brief.invoiceGaps.rows.map((d) => d.doNo).sort(),
      /of (\d) delivery orders/.exec(kpi.detail)[1],
    ];
  };
  assert.deepEqual(await report(["po1", "po2"]), [["DO-2"], ["SO-2"], ["DO-2"], "1"]);
  assert.deepEqual(await report(["po1"]), [["DO-1", "DO-2"], ["SO-1", "SO-2"], ["DO-1", "DO-2"], "2"]);
});

test("Convert to Invoice says it on the desktop and on the phone, before anything opens", () => {
  const desktop = readFileSync("src/pages/delivery/detail.tsx", "utf8");
  assert.match(desktop, /if \(order\.nothingToInvoice\) \{\s*toast\.warning\(cameBackRefusal\(order\.doNo\)\);\s*return;/);
  const phone = readFileSync("src/pages/m/screens/delivery/DeliveryDetailPhone.tsx", "utf8");
  assert.match(phone, /"CONVERT_INVOICE" && doc\.nothingToInvoice === true\) \{\s*toast\.show\(cameBackRefusal\(doNo\), "warning"\);\s*return;/);
});
