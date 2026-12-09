// ---------------------------------------------------------------------------
// so-dates-part-invoiced.test.mjs — HK-0215. SO-2610-368's pillows went out on
// one DO and were invoiced; that rolled the whole SO to INVOICED while its
// sofas were still in production, and the delivery-date pencil locked on the
// status alone. Dates now stay editable while a production order is still owed
// (not cancelled, on no live DO). The new date does not move the production
// dates (YH 2026-12-09: the open lines are already in production), and the
// invoiced lines stay locked. Runs the real PATCH / GET / PUT.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
try { register("tsx/esm", pathToFileURL("./")); } catch {}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: soApp } = await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/sales-orders.ts")).href);

const SO = {
  id: "so-1", companySOId: "SO-2610-368", status: "INVOICED", isServiceOrder: false,
  customerId: "c1", customerName: "Houzs Century", customerState: "KL", hubId: null,
  customerPO: "", customerPOId: "HC-PO-1", customerPODate: "", customerSO: "", customerSOId: "",
  reference: "", companySO: "", companySODate: "2026-10-22", customerDeliveryDate: "2026-11-20",
  hookkaExpectedDD: "2026-11-19", hookkaDeliveryOrder: "", overdue: "PENDING", notes: "",
  subtotalSen: 100000, totalSen: 100000, updatedAt: "2026-12-01T00:00:00.000Z",
};

// owed: what the "production order still owed" query finds (null = every line delivered).
function stubDb({ status = "INVOICED", owed = { id: "pord-so-1-01" } } = {}) {
  const writes = [];
  const reads = [];
  const prepare = (sql) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    let args = [];
    const o = {
      sql: s,
      bind: (...a) => { args = a; return o; },
      first: async () => {
        reads.push(s);
        if (/^SELECT \* FROM sales_orders WHERE id = \?/i.test(s)) return { ...SO, status };
        if (/NOT EXISTS \(SELECT 1 FROM delivery_order_items/i.test(s)) return owed;
        if (/FROM production_orders WHERE salesOrderId = \? AND status = 'COMPLETED'/i.test(s)) return { poNo: "SO-2610-368-08" };
        return null;
      },
      all: async () => {
        reads.push(s);
        if (/^SELECT id, itemCategory FROM production_orders/i.test(s)) return { results: [{ id: "pord-so-1-01", itemCategory: "SOFA" }] };
        return { results: [] };
      },
      run: async () => { if (/^(UPDATE|INSERT|DELETE)\b/i.test(s)) writes.push({ sql: s, args }); return { success: true, meta: { changes: 1 } }; },
    };
    return o;
  };
  return {
    writes, reads, prepare,
    batch: async (stmts) => { for (const st of stmts) await st.run(); return stmts.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

function req(db, path, init) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "ADMIN"); c.set("userId", "u1");
    await next();
  });
  parent.route("/", soApp);
  return parent.request(path, init, {});
}
const patchDates = (db, body) =>
  req(db, "/so-1/dates", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("part-invoiced SO (sofas still owed): the delivery date saves and no production date moves", async () => {
  const db = stubDb();
  const res = await patchDates(db, { customerDeliveryDate: "2026-12-30" });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  const so = db.writes.find((w) => /^UPDATE sales_orders SET customerDeliveryDate/i.test(w.sql));
  assert.ok(so, "the SO date was written");
  assert.equal(so.args[0], "2026-12-30");
  assert.equal(body.cascade, null);
  assert.deepEqual(db.writes.filter((w) => /^(UPDATE|INSERT INTO|DELETE FROM) (production_orders|job_cards|sales_order_items)\b/i.test(w.sql)), [], "no production order, job card or line written");
  // The owed check itself: cancelled POs and lines on cancelled DOs do not count.
  const owedSql = db.reads.find((r) => /NOT EXISTS \(SELECT 1 FROM delivery_order_items/i.test(r));
  assert.match(owedSql, /po\.salesOrderId = \? AND po\.status <> 'CANCELLED'/);
  assert.match(owedSql, /di\.productionOrderId = po\.id AND d\.status <> 'CANCELLED'/);
});

test("fully delivered and invoiced SO: dates stay locked, nothing written", async () => {
  for (const status of ["INVOICED", "DELIVERED"]) {
    const db = stubDb({ status, owed: null });
    const res = await patchDates(db, { customerDeliveryDate: "2026-12-30" });
    const body = await res.json();
    assert.equal(res.status, 409, JSON.stringify(body));
    assert.match(body.error, new RegExp(`This order is ${status}`));
    assert.equal(db.writes.length, 0);
  }
});

test("CLOSED and CANCELLED stay locked even with a line still owed", async () => {
  for (const status of ["CLOSED", "CANCELLED"]) {
    const db = stubDb({ status });
    const res = await patchDates(db, { customerDeliveryDate: "2026-12-30" });
    assert.equal(res.status, 409);
    assert.equal(db.writes.length, 0);
  }
});

test("GET /:id returns the same lock the PATCH applies, for the detail-page pencil", async () => {
  const open = await (await req(stubDb(), "/so-1")).json();
  assert.equal(open.datesLockReason, "");
  const shut = await (await req(stubDb({ owed: null }), "/so-1")).json();
  assert.match(shut.datesLockReason, /This order is INVOICED/);
});

test("part-invoiced SO: the invoiced lines stay locked in the full edit", async () => {
  const db = stubDb();
  const res = await req(db, "/so-1", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ customerId: "c1", items: [{ productCode: "SQUARE PILLOW", quantity: 9, unitPriceSen: 0 }] }),
  });
  const out = await res.json();
  assert.equal(res.status, 403, JSON.stringify(out));
  assert.match(out.error, /SO-2610-368-08 is already COMPLETED/);
  assert.ok(!db.writes.some((w) => /sales_order_items/i.test(w.sql)), "no line written");
});

test("an IN_PRODUCTION SO's new date still moves its production dates (unchanged)", async () => {
  const db = stubDb({ status: "IN_PRODUCTION" });
  const res = await patchDates(db, { customerDeliveryDate: "2026-12-30" });
  assert.equal(res.status, 200);
  assert.ok(db.writes.some((w) => /^UPDATE production_orders SET targetEndDate/i.test(w.sql)), "PO re-dated");
});
