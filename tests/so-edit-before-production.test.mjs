// ---------------------------------------------------------------------------
// so-edit-before-production.test.mjs — HK-0213. HK-0207 (PR #1715) locked an
// SO's lines from confirm on, so Office could no longer change a sofa's size,
// composition or line notes before production. Lines are editable again until
// a job card leaves WAITING; once a department has started, the PUT refuses.
// Runs the real PUT handler on a stub IN_PRODUCTION order.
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
  id: "so-1", companySOId: "SO-2612-100", status: "IN_PRODUCTION", isServiceOrder: false,
  customerId: "c1", customerName: "Houzs Century", customerState: "KL", hubId: null,
  customerPO: "", customerPOId: "HC-PO-1", customerPODate: "", customerSO: "", customerSOId: "",
  reference: "", companySO: "", companySODate: "2026-12-01", customerDeliveryDate: "2026-12-20",
  hookkaExpectedDD: "2026-12-18", hookkaDeliveryOrder: "", overdue: "PENDING", notes: "",
  subtotalSen: 100000, totalSen: 100000, updatedAt: "2026-12-01T00:00:00.000Z",
};
const LINE = {
  id: "soi-1", salesOrderId: "so-1", lineNo: 1, productId: "p1", productCode: "5536-2NA", productName: "Sofa 2NA",
  itemCategory: "SOFA", sizeCode: "2NA", sizeLabel: "2NA", fabricCode: "HR805-30", quantity: 1,
  gapInches: null, divanHeightInches: null, legHeightInches: null, specialOrder: "", notes: "",
  basePriceSen: 100000, unitPriceSen: 100000, discountSen: 0, lineTotalSen: 100000,
};

// startedJc: the job card the PUT's production_started check finds, or null.
function stubDb(startedJc, status = "IN_PRODUCTION") {
  const sqls = [];
  const prepare = (sql) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    let args = [];
    const o = {
      sql: s,
      bind: (...a) => { args = a; return o; },
      first: async () => {
        if (/^SELECT \* FROM sales_orders WHERE id = \?/i.test(s)) return { ...SO, status };
        if (/FROM job_cards jc JOIN production_orders po/i.test(s) && /NOT IN \('WAITING', 'CANCELLED'\)/.test(s)) return startedJc;
        return null;
      },
      all: async () => {
        if (/^SELECT/i.test(s) && /FROM sales_order_items/i.test(s)) return { results: [{ ...LINE }] };
        if (/FROM raw_materials/i.test(s)) return { results: args.map((itemCode) => ({ itemCode })) };
        return { results: [] };
      },
      run: async () => { sqls.push({ sql: s, args }); return { success: true, meta: { changes: 1 } }; },
    };
    return o;
  };
  return {
    sqls,
    prepare,
    batch: async (stmts) => { for (const st of stmts) await st.run(); return stmts.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

function put(db, body) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "ADMIN"); c.set("userId", "u1");
    await next();
  });
  parent.route("/", soApp);
  return parent.request("/so-1", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, {});
}

// Office's HK-0213 edit: a different size, and a note on the line.
const edited = { ...LINE, productCode: "5536-3NA", productName: "Sofa 3NA", sizeCode: "3NA", sizeLabel: "3NA", notes: "customer wants 3-seater" };

test("no job card started: an IN_PRODUCTION order's size and line notes save", async () => {
  const db = stubDb(null);
  const res = await put(db, { customerId: "c1", notes: "header note", items: [edited] });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.success, true);
  const item = db.sqls.find((w) => /^INSERT INTO sales_order_items\b/i.test(w.sql));
  assert.ok(item, "the lines were written");
  assert.ok(item.args.includes("3NA"), "new size bound");
  assert.ok(item.args.includes("customer wants 3-seater"), "line note bound");
});

test("a department has started: the same edit is refused before any write", async () => {
  const db = stubDb({ status: "IN_PROGRESS", departmentName: "Fab Cut", departmentCode: "FAB_CUT", completedDate: null });
  const res = await put(db, { customerId: "c1", notes: "header note", items: [edited] });
  const body = await res.json();
  assert.equal(res.status, 403, JSON.stringify(body));
  assert.equal(body.reason, "production_started");
  assert.match(body.error, /Fab Cut has started production/);
  assert.equal(db.sqls.length, 0, "nothing written");
});

test("ON_HOLD skips the job-card check, so its lines stay locked (also when the save resumes it)", async () => {
  for (const body of [{ customerId: "c1", items: [edited] }, { customerId: "c1", status: "IN_PRODUCTION", items: [edited] }]) {
    const db = stubDb({ status: "IN_PROGRESS", departmentName: "Fab Cut", departmentCode: "FAB_CUT", completedDate: null }, "ON_HOLD");
    const res = await put(db, body);
    const out = await res.json();
    assert.equal(res.status, 409, JSON.stringify(out));
    assert.equal(out.reason, "items_locked");
    assert.equal(db.sqls.length, 0, "nothing written");
  }
});
