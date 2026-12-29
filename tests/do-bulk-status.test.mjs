// Mark Dispatched / Mark Delivered on ticked delivery orders: one request for up to five
// of them (HK-0225). Every order must end exactly as if it had been saved on its own.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import dos from "../src/api/routes/delivery-orders.ts";
import { registerEntityAudit } from "../src/api/lib/entity-audit-routes.ts";
import { customerScopeWriteGuard } from "../src/api/lib/customer-scope.ts";
import { saveDoStatuses } from "../src/lib/bulk-do-status.ts";

// After the imports above: _do-cycle-db.mjs is what lets "@/..." resolve.
const { runBulk } = await import("../src/pages/m/screens/delivery/actions.ts");

const T = "2026-01-01T00:00:00.000Z";

/** Orders 1..n, each with its own sales order, product piece and stock. */
function world(n, status, { customerOf = () => "c1" } = {}) {
  const nos = [...Array(n)].map((_, i) => i + 1);
  const a = doApp({
    customers: ["c1", "c2"].map((id) => ({ id, code: id, name: `Customer ${id}`, email: `${id}@example.com`, creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 })),
    products: [{ id: "p1", code: "BED1", name: "Bed 1" }],
    sales_orders: nos.map((i) => ({ id: `so${i}`, companySOId: `SO-${i}`, customerId: customerOf(i), customerName: "C", status: "READY_TO_SHIP", totalSen: 50000, created_at: T })),
    sales_order_items: nos.map((i) => ({ id: `soi${i}`, salesOrderId: `so${i}`, lineNo: 1, productCode: "BED1", quantity: 1, unitPriceSen: 50000, lineTotalSen: 50000 })),
    production_orders: nos.map((i) => ({ id: `po${i}`, poNo: `SO-${i}-1`, salesOrderId: `so${i}`, salesOrderNo: `SO-${i}`, companySOId: `SO-${i}`, lineNo: 1, quantity: 1, status: "COMPLETED", productCode: "BED1", productName: "Bed 1" })),
    delivery_orders: nos.map((i) => ({ id: `do${i}`, doNo: `DO-${i}`, salesOrderId: `so${i}`, customerId: customerOf(i), customerName: "C", status, overdue: "PENDING", dispatchedAt: status === "DRAFT" ? null : T, created_at: T, updated_at: T })),
    delivery_order_items: nos.map((i) => ({ id: `i${i}`, deliveryOrderId: `do${i}`, productionOrderId: `po${i}`, poNo: `SO-${i}-1`, salesOrderNo: `SO-${i}`, productCode: "BED1", productName: "Bed 1", quantity: 1 })),
    fg_units: nos.map((i) => ({ id: `u${i}`, poId: `po${i}`, status: status === "DRAFT" ? "PENDING" : "LOADED", doId: `do${i}` })),
    fg_batches: nos.map((i) => ({ id: `b${i}`, productId: "p1", productionOrderId: `po${i}`, completedDate: "2026-01-01", originalQty: 9, remainingQty: 9, unitCostSen: 10000 })),
  });
  a.exec("ALTER TABLE audit_events ADD COLUMN orgId TEXT");
  a.role = "SUPER_ADMIN";
  a.later = [];
  a.send = async (method, path, body, settle = true) => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", a.handle ?? a.DB); c.set("orgId", "hookka"); c.set("userId", "u1");
      if (a.role) c.set("userRole", a.role);
      await next();
    });
    app.use("/api/*", customerScopeWriteGuard);
    registerEntityAudit(app);
    app.route("/api/delivery-orders", dos);
    const res = await app.request(`/api/delivery-orders/${path}`, {
      method, headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body ?? {}),
    }, a.env ?? {}, { waitUntil(p) { a.later.push(p); }, passThroughOnException() {} });
    const out = { status: res.status, body: await res.json() };
    if (settle) await a.settle();
    return out;
  };
  a.settle = async () => { while (a.later.length) await a.later.shift(); };
  a.bulk = (ids, status) => a.send("POST", "bulk-status", { ids, status });
  a.statuses = () => a.all("SELECT id, status FROM delivery_orders ORDER BY id").map((r) => r.status);
  a.count = (table) => Number(a.one(`SELECT COUNT(*) AS n FROM ${table}`).n);
  a.journal = () => a.all("SELECT resource, resourceId, action, actorUserId, source, beforeJson, afterJson FROM audit_events ORDER BY resourceId, action, afterJson")
    // The email goes out 10 s after the save; the test database makes that 0 s, so its stamp can slip in.
    .map((r) => JSON.stringify(r).replace(/,\\"(dispatch|delivered)EmailAt\\":(null|\\"[^"]*\\")/g, "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<t>"));
  return a;
}
// customer-scope.ts asks in Postgres; these tables have the camelCase names.
const GUARD_SQL = "SELECT id, customer_id AS customer_id FROM delivery_orders WHERE id IN (?)";
const PATH_SQL = "SELECT customer_id FROM delivery_orders WHERE id = ? OR do_no ILIKE ?";
/** The two questions only a salesperson's request asks: the rights, and whose customers are taken. */
function asSalesperson(a) {
  const answer = (rows) => { const s = { bind: () => s, all: async () => ({ results: rows }), first: async () => rows[0] ?? null }; return s; };
  return {
    batch: a.DB.batch,
    prepare: (sql) =>
      /role_permissions/.test(sql) ? answer([{ resource: "delivery-orders", action: "update" }])
      : /salesperson_user_id <> /.test(sql) ? answer([{ id: "c2", name: "Customer c2" }])
      : sql === PATH_SQL ? a.DB.prepare("SELECT customerId AS customer_id FROM delivery_orders WHERE id = ? OR doNo LIKE ?")
      : a.DB.prepare(sql === GUARD_SQL ? "SELECT id, customerId AS customer_id FROM delivery_orders WHERE id IN (?)" : sql),
  };
}
const ids = (n) => [...Array(n)].map((_, i) => `do${i + 1}`);
const oks = (r) => r.body.data.results.map((x) => [x.id, x.ok]);

for (const [to, from, end, invoices] of [["LOADED", "DRAFT", "LOADED", 0], ["DELIVERED", "LOADED", "INVOICED", 5]]) {
  test(`five orders to ${to} in one request end like five single saves`, needsSqlite, async () => {
    const single = world(5, from);
    for (const id of ids(5)) assert.equal((await single.send("PUT", id, { status: to })).status, 200);
    const bulk = world(5, from);
    const r = await bulk.bulk(ids(5), to);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(oks(r), ids(5).map((id) => [id, true]));
    assert.deepEqual(bulk.statuses(), Array(5).fill(end));
    assert.deepEqual(bulk.statuses(), single.statuses());
    for (const table of ["invoices", "invoice_items", "ledger_journal_entries", "cost_ledger", "stock_movements", "so_status_changes", "outbox_emails"]) {
      assert.equal(bulk.count(table), single.count(table), table);
    }
    assert.equal(bulk.count("invoices"), invoices);
    assert.equal(bulk.count("outbox_emails"), 5, "one email per order");
    assert.ok(single.journal().length >= 5);
    assert.deepEqual(bulk.journal(), single.journal());
  });
}

test("an order that is refused keeps its own answer and does not stop the others", needsSqlite, async () => {
  const a = world(4, "LOADED");
  a.exec("UPDATE delivery_orders SET status = 'CANCELLED' WHERE id = 'do2'");
  const alone = await a.send("PUT", "do2", { status: "DELIVERED" });
  const r = await a.bulk(["do1", "do2", "nope", "do4"], "DELIVERED");
  assert.deepEqual(oks(r), [["do1", true], ["do2", false], ["nope", false], ["do4", true]]);
  assert.deepEqual(r.body.data.results[1], { id: "do2", ok: false, status: alone.status, error: alone.body.error });
  assert.deepEqual(r.body.data.results[2], { id: "nope", ok: false, status: 404, error: "Delivery order not found" });
  assert.deepEqual(a.statuses(), ["INVOICED", "CANCELLED", "LOADED", "INVOICED"]);
});

test("an order ticked twice is saved once", needsSqlite, async () => {
  const a = world(1, "LOADED");
  assert.deepEqual(oks(await a.bulk(["do1", "do1"], "DELIVERED")), [["do1", true]]);
  assert.equal(a.count("invoices"), 1);
});

test("a request that is not a list of one to five orders and one of the two steps saves nothing", needsSqlite, async () => {
  const a = world(6, "LOADED");
  for (const body of ["{", "null", {}, { ids: [], status: "DELIVERED" }, { ids: "do1", status: "DELIVERED" }, { ids: [1], status: "DELIVERED" }, { ids: [""], status: "DELIVERED" },
    { ids: ids(6), status: "DELIVERED" }, { ids: ["do1"], status: "INVOICED" }, { ids: ["do1"], status: "CANCELLED" }, { ids: ["do1"] }]) {
    const r = await a.send("POST", "bulk-status", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.success, false);
  }
  assert.deepEqual(a.statuses(), Array(6).fill("LOADED"));
});

test("nobody signed in, or without the right to change delivery orders: refused, nothing saved", needsSqlite, async () => {
  const a = world(1, "LOADED");
  for (const [role, status] of [[null, 401], ["READ_ONLY", 403]]) {
    a.role = role;
    assert.equal((await a.bulk(["do1"], "DELIVERED")).status, status);
  }
  assert.deepEqual(a.statuses(), ["LOADED"]);
});

test("a salesperson cannot move another salesperson's order, and their own still goes", needsSqlite, async () => {
  const a = world(2, "LOADED", { customerOf: (i) => `c${i}` });
  a.role = "SALES";
  a.handle = asSalesperson(a);
  const single = await a.send("PUT", "do2", { status: "DELIVERED" });
  assert.deepEqual([single.status, single.body.error], [404, "Not found"], "the single save refuses it");
  assert.deepEqual(a.statuses(), ["LOADED", "LOADED"]);
  const r = await a.bulk(["do1", "do2"], "DELIVERED");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.data.results.map(({ id, ok, error }) => [id, ok, error]), [["do1", true, null], ["do2", false, "Not found"]]);
  assert.deepEqual(a.statuses(), ["INVOICED", "LOADED"]);
});

test("a salesperson is refused another's order in any organisation, as on its own", needsSqlite, async () => {
  const a = world(1, "LOADED", { customerOf: () => "c2" });
  a.exec("UPDATE delivery_orders SET orgId = 'other'");
  a.role = "SALES";
  a.handle = asSalesperson(a);
  assert.deepEqual(oks(await a.bulk(["do1"], "DELIVERED")), [["do1", false]]);
  assert.deepEqual(a.statuses(), ["LOADED"]);
});

test("when the check of whose orders they are breaks, nothing is saved", needsSqlite, async (t) => {
  const a = world(3, "LOADED", { customerOf: () => "c1" });
  a.role = "SALES";
  const scoped = asSalesperson(a);
  let asked = 0;
  a.handle = { ...scoped, prepare: (sql) => {
    if (sql === GUARD_SQL && ++asked === 2) throw new Error("connection lost");
    return scoped.prepare(sql);
  } };
  t.mock.method(console, "error", () => {});
  await assert.rejects(a.bulk(ids(3), "DELIVERED"), /not valid JSON/, "the plain 500");
  assert.deepEqual(a.statuses(), ["LOADED", "LOADED", "LOADED"]);
});

test("what somebody else changes on a later order during the save is not logged as the office's", needsSqlite, async () => {
  const a = world(2, "LOADED");
  a.hooks.beforeBatch = async () => {
    a.hooks.beforeBatch = null;
    a.exec("UPDATE delivery_orders SET driverName = 'Somebody else' WHERE id = 'do2'");
  };
  assert.deepEqual(oks(await a.bulk(["do1", "do2"], "DELIVERED")), [["do1", true], ["do2", true]]);
  const rows = a.all("SELECT beforeJson, afterJson FROM audit_events WHERE resource = 'delivery-orders' AND resourceId = 'do2'");
  assert.equal(rows.length, 1);
  assert.match(rows[0].afterJson, /INVOICED/);
  assert.doesNotMatch(rows[0].afterJson, /Somebody else/);
});

test("an order that fails inside a good answer still reaches the error report", needsSqlite, async () => {
  const a = world(2, "LOADED");
  const points = [];
  a.env = { ERP_METRICS: { writeDataPoint: (p) => points.push(p) } };
  a.hooks.beforeBatch = async () => { a.hooks.beforeBatch = null; throw new Error("deadlock detected"); };
  assert.deepEqual(oks(await a.bulk(["do1", "do2"], "DELIVERED")), [["do1", false], ["do2", true]]);
  const failed = points.filter((p) => p.blobs[0] === "req");
  assert.deepEqual(failed.map((p) => p.blobs), [["req", "/api/delivery-orders/do1", "500", "", "POST", "deadlock detected"]]);
  assert.equal(points.filter((p) => p.blobs[0] === "req.5xx").length, 1);
});

test("a slow server starts no more orders after 15 s, well before the browser gives up", needsSqlite, async (t) => {
  const a = world(3, "LOADED");
  let late = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + late);
  a.hooks.beforeBatch = async () => { late = 16_000; };
  const r = await a.bulk(ids(3), "DELIVERED");
  assert.deepEqual(oks(r), [["do1", true], ["do2", false], ["do3", false]]);
  assert.deepEqual(r.body.data.results.slice(1).map((x) => x.status), [503, 503]);
  assert.match(r.body.data.results[1].error, /not saved/i);
  assert.deepEqual(a.statuses(), ["INVOICED", "LOADED", "LOADED"]);
});

test("the page sends five at a time, in order, and sends no more once an answer stays out", async () => {
  const sent = [];
  const real = globalThis.fetch;
  let running = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/delivery-orders/bulk-status");
    assert.equal(running++, 0, "one request at a time");
    const { ids, status } = JSON.parse(init.body);
    sent.push(ids);
    await new Promise((r) => setTimeout(r, 1));
    running--;
    assert.equal(status, "DELIVERED");
    if (sent.length === 2) return Response.json({ success: false, error: "Not today" }, { status: 403 });
    if (sent.length === 3) throw new TypeError("Failed to fetch");
    return Response.json({ success: true, data: { results: ids.map((id) => ({ id, ok: id !== "do2", status: id === "do2" ? 400 : 200, error: id === "do2" ? "Already cancelled" : null, ...(id === "do3" ? { invoiceHeld: "do3 has no price" } : {}) })) } });
  };
  try {
    const { succeededIds, failures, held } = await saveDoStatuses(ids(21), "DELIVERED");
    assert.deepEqual(held, ["do3 has no price"]);
    assert.deepEqual(sent.map((s) => s.length), [5, 5, 5]);
    assert.deepEqual(sent.flat(), ids(15));
    assert.deepEqual(succeededIds, ["do1", "do3", "do4", "do5"]);
    assert.equal(failures.length, 17);
    assert.deepEqual(failures[0], { id: "do2", error: "Already cancelled" });
    assert.deepEqual(failures.map((f) => f.id), ["do2", ...ids(21).slice(5)]);
    assert.equal(failures[1].error, "Not today");
    assert.match(failures[6].error, /check/i, "the five without an answer may be saved");
    assert.match(failures[16].error, /^Not sent/);
  } finally { globalThis.fetch = real; }
});

test("an answer the page cannot read may still have saved: it says so and sends no more", async () => {
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent++; return new Response("<html>1101</html>", { status: 500 }); };
  try {
    const { succeededIds, failures } = await saveDoStatuses(ids(12), "LOADED");
    assert.equal(sent, 1);
    assert.deepEqual(succeededIds, []);
    assert.match(failures[0].error, /may already be saved/);
    assert.match(failures[5].error, /^Not sent/);
    assert.equal(failures.length, 12);
  } finally { globalThis.fetch = real; }
});

/** The phone's button against the real route: what it answers, and the ids of every request. */
async function onPhone(a, n, target) {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/delivery-orders/bulk-status");
    sent.push(JSON.parse(init.body).ids);
    const r = await a.send("POST", "bulk-status", init.body);
    return Response.json(r.body, { status: r.status });
  };
  try {
    const { succeeded, failures } = await runBulk(ids(n).map((id) => ({ id, doNo: id.replace("do", "DO-") })), target);
    return { sent, succeeded: succeeded.map((d) => d.id), failures };
  } finally { globalThis.fetch = real; }
}

for (const n of [1, 3, 5, 7]) {
  test(`the phone delivers ${n}, five to a request`, needsSqlite, async () => {
    const a = world(n, "LOADED");
    const r = await onPhone(a, n, "DELIVERED");
    assert.deepEqual(r.sent, n > 5 ? [ids(5), ids(7).slice(5)] : [ids(n)]);
    assert.deepEqual(r.succeeded, ids(n));
    assert.deepEqual(r.failures, []);
    assert.deepEqual(a.statuses(), Array(n).fill("INVOICED"));
  });
}

test("the phone names the order that was refused, sends it once and saves the others", needsSqlite, async () => {
  const a = world(7, "LOADED");
  a.exec("UPDATE delivery_orders SET status = 'CANCELLED' WHERE id = 'do2'");
  const r = await onPhone(a, 7, "DELIVERED");
  assert.deepEqual(r.sent.flat(), ids(7));
  assert.deepEqual(r.succeeded, ids(7).filter((id) => id !== "do2"));
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /^DO-2: .*CANCELLED/i);
  assert.deepEqual(a.statuses(), ["INVOICED", "CANCELLED", ...Array(5).fill("INVOICED")]);
});

test("the phone tells a salesperson which order is not theirs", needsSqlite, async () => {
  const a = world(2, "LOADED", { customerOf: (i) => `c${i}` });
  a.role = "SALES";
  a.handle = asSalesperson(a);
  const r = await onPhone(a, 2, "DELIVERED");
  assert.deepEqual(r.succeeded, ["do1"]);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /^DO-2: .*not found/);
  assert.deepEqual(a.statuses(), ["INVOICED", "LOADED"]);
});

test("the phone sends no more after an answer it cannot read", async () => {
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => { sent++; return new Response("<html>1101</html>", { status: 500 }); };
  try {
    const { succeeded, failures } = await runBulk(ids(7).map((id) => ({ id, doNo: id.replace("do", "DO-") })), "LOADED");
    assert.equal(sent, 1);
    assert.deepEqual(succeeded, []);
    assert.match(failures[0], /^DO-1: .*may already be saved/);
    assert.match(failures[6], /^DO-7: Not sent/);
  } finally { globalThis.fetch = real; }
});

test("closing a delivery problem answers before the customer email is made", needsSqlite, async () => {
  const a = world(1, "DELIVERED");
  a.exec("UPDATE delivery_orders SET delivery_incomplete = 1 WHERE id = 'do1'");
  // The email's save is held until the answer is in; were it awaited, the answer would never come.
  let go;
  const gate = new Promise((r) => { go = r; });
  a.handle = {
    batch: a.DB.batch,
    prepare: (sql) => {
      const s = a.DB.prepare(sql);
      return /INSERT INTO outbox_emails/.test(sql) ? { bind: (...args) => ({ run: async () => { await gate; return s.bind(...args).run(); } }) } : s;
    },
  };
  const answered = a.send("POST", "do1/resolve-incomplete", {}, false);
  const r = await Promise.race([answered, new Promise((done) => setTimeout(done, 3000, null))]);
  const emailsYet = a.count("outbox_emails");
  go();
  await answered;
  assert.ok(r, "the answer waited for the email");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.createdInvoice, true);
  assert.equal(emailsYet, 0);
  await a.settle();
  assert.equal(a.count("outbox_emails"), 1);
});
