// BUG: the driver's Dispatch / Deliver scan held its answer until the customer's
// PDF was drawn, stored and queued (HK-0225). These run the real public route.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import qr from "../src/api/routes/public-do-qr.ts";

// The second try waits 10 s; held here, so the scan's own emails are counted first.
const secondTries = [];
const timeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...x) => (ms === 10_000 ? secondTries.push(fn) : timeout(fn, ms, ...x));

const T = "2026-01-01T00:00:00.000Z";
const TOKEN = "0123456789abcdef".repeat(4);
// Two delivery orders of one customer on one packing list.
function world(status) {
  const each = (row) => [1, 2].map(row);
  const a = doApp({
    customers: [{ id: "c1", code: "C1", name: "Customer One", email: "one@example.com", creditTerms: "NET30", creditLimitSen: 0, outstandingSen: 0 }],
    products: [{ id: "p1", code: "BED1", name: "Bed 1" }],
    sales_orders: each((n) => ({ id: `so${n}`, companySOId: `SO-${n}`, customerId: "c1", customerName: "Customer One", status: "READY_TO_SHIP", totalSen: 50000, created_at: T })),
    sales_order_items: each((n) => ({ id: `soi${n}`, salesOrderId: `so${n}`, lineNo: 1, productCode: "BED1", quantity: 1, unitPriceSen: 50000, lineTotalSen: 50000 })),
    production_orders: each((n) => ({ id: `po${n}`, poNo: `SO-${n}-01`, salesOrderId: `so${n}`, salesOrderNo: `SO-${n}`, companySOId: `SO-${n}`, lineNo: 1, quantity: 1, status: "COMPLETED", productCode: "BED1", productName: "Bed 1" })),
    delivery_orders: each((n) => ({ id: `do${n}`, doNo: `DO-${n}`, salesOrderId: `so${n}`, customerId: "c1", customerName: "Customer One", status, overdue: "PENDING", dispatchedAt: status === "DRAFT" ? null : T, created_at: T, updated_at: T })),
    delivery_order_items: each((n) => ({ id: `i${n}`, deliveryOrderId: `do${n}`, productionOrderId: `po${n}`, poNo: `SO-${n}-01`, salesOrderNo: `SO-${n}`, productCode: "BED1", productName: "Bed 1", quantity: 1 })),
    fg_units: each((n) => ({ id: `u${n}`, poId: `po${n}`, status: status === "DRAFT" ? "PENDING" : "LOADED", doId: `do${n}` })),
    fg_batches: each((n) => ({ id: `b${n}`, productId: "p1", productionOrderId: `po${n}`, completedDate: "2026-01-01", originalQty: 9, remainingQty: 9, unitCostSen: 10000 })),
  });
  for (const col of ["qrtoken", "customerSOId", "customerSO", "reference"]) a.exec(`ALTER TABLE delivery_orders ADD COLUMN ${col} TEXT`);
  for (const col of ["company_address", "credit_terms"]) a.exec(`ALTER TABLE customers ADD COLUMN ${col} TEXT`);
  a.exec("ALTER TABLE invoice_items ADD COLUMN discountSen TEXT");
  a.exec("CREATE TABLE packing_lists (id TEXT, packing_no TEXT, do_ids TEXT, qrtoken TEXT, org_id TEXT)");
  a.exec(`INSERT INTO packing_lists VALUES ('pl1', 'PL-1', '["do1","do2"]', '${TOKEN}', 'hookka')`);
  return a;
}

// Nothing reaches the mail queue before the driver has the answer.
async function scan(a, action) {
  let answered;
  const answer = new Promise((done) => (answered = done));
  const mail = /INSERT INTO outbox_emails/;
  const wrap = (st, sql) => new Proxy(st, {
    get: (t, k) =>
      k === "bind" ? (...x) => wrap(t.bind(...x), sql)
      : k === "run" && mail.test(sql) ? async () => { await answer; return t.run(); }
      : typeof t[k] === "function" ? t[k].bind(t) : t[k],
  });
  // The Postgres driver answers in camelCase.
  const camel = (sql) => sql.replace("packing_no, do_ids, org_id", "packing_no AS packingNo, do_ids AS doIds, org_id AS orgId");
  const DB = { batch: (l) => a.DB.batch(l), prepare: (sql) => wrap(a.DB.prepare(camel(sql)), sql) };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", DB); await next(); });
  app.route("/qr", qr);
  const later = [];
  const reply = app.request(`/qr/${TOKEN}/advance`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) },
    {}, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
  let timer;
  const res = await Promise.race([reply, new Promise((done) => (timer = setTimeout(done, 20_000, null)))]);
  clearTimeout(timer);
  answered();
  const body = await (await reply).json();
  await later.at(-1); // the scan's own emails, handed over just before the answer
  return {
    waited: res === null,
    body,
    async secondTry() {
      for (const go of secondTries.splice(0)) go();
      for (let n = 0; n < later.length; n++) await later[n]; // work may add work
    },
  };
}

for (const [action, from, to, stamp] of [
  ["DISPATCH", "DRAFT", "LOADED", "dispatchEmailAt"],
  ["DELIVER", "LOADED", "INVOICED", "deliveredEmailAt"],
]) {
  test(`${action}: the driver is answered before the emails, and each order still gets one`, needsSqlite, async () => {
    const a = world(from);
    const { waited, body, secondTry } = await scan(a, action);
    assert.equal(body.data?.done, 2, JSON.stringify(body));
    assert.deepEqual(a.all("SELECT status FROM delivery_orders").map((r) => r.status), [to, to]);
    assert.equal(waited, false, "the driver waited for the customer's email");
    assert.equal(a.one("SELECT COUNT(*) AS n FROM outbox_emails WHERE attachments_json LIKE '%.pdf%'").n, 2);
    await secondTry();
    assert.equal(a.one("SELECT COUNT(*) AS n FROM outbox_emails").n, 2);
    assert.equal(a.one(`SELECT COUNT(*) AS n FROM delivery_orders WHERE ${stamp} IS NOT NULL`).n, 2);
  });
}
