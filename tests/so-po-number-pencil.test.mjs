// ---------------------------------------------------------------------------
// so-po-number-pencil.test.mjs — HK-0210. Office couldn't change the customer
// PO number of an IN_PRODUCTION SO from the detail page: Customer PO had no
// pencil. The pencil sends a header-only PUT (no items), which the HK-0207
// item lock does not touch.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
try { register("tsx/esm", pathToFileURL("./")); } catch {}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: soApp } = await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/sales-orders.ts")).href);

const SO = {
  id: "so-1", companySOId: "SO-2612-060", status: "IN_PRODUCTION", isServiceOrder: false,
  customerId: "c1", customerName: "Houzs Century", customerState: "KL", hubId: null,
  customerPO: "", customerPOId: "HC-PO-2612-003", customerPODate: "", customerSO: "", customerSOId: "",
  reference: "", companySO: "", companySODate: "2026-12-01", customerDeliveryDate: "2026-12-20",
  hookkaExpectedDD: "2026-12-18", hookkaDeliveryOrder: "", overdue: "PENDING", notes: "",
  subtotalSen: 100000, totalSen: 100000,
};

function stubDb() {
  const writes = [];
  const row = { ...SO };
  const prepare = (sql) => {
    const s = String(sql).replace(/\s+/g, " ").trim();
    let args = [];
    const o = {
      sql: s,
      bind: (...a) => { args = a; return o; },
      first: async () => (/^SELECT \* FROM sales_orders WHERE id = \?/i.test(s) ? { ...row } : null),
      all: async () => ({ results: [] }),
      run: async () => { if (/^UPDATE sales_orders\b/i.test(s)) writes.push({ sql: s, args }); return { success: true, meta: { changes: 1 } }; },
    };
    return o;
  };
  return {
    writes,
    prepare,
    batch: async (stmts) => { for (const st of stmts) await st.run(); return stmts.map(() => ({ success: true, meta: { changes: 1 } })); },
  };
}

function mount(db) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userRole", "ADMIN"); c.set("userId", "u1");
    await next();
  });
  parent.route("/", soApp);
  return parent;
}

test("PUT with only customerPOId saves the new PO number on an IN_PRODUCTION order", async () => {
  const db = stubDb();
  const res = await mount(db).request("/so-1", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ customerPOId: "HC-PO-2612-003_R1" }),
  }, {});
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.success, true);
  const header = db.writes.find((w) => /customerPOId = \?/.test(w.sql));
  assert.ok(header, "the header UPDATE ran");
  assert.ok(header.args.includes("HC-PO-2612-003_R1"), "new PO number bound");
  assert.ok(!header.args.includes("HC-PO-2612-003"), "old PO number gone");
});

test("detail page: Customer PO has a pencil that PUTs customerPOId only and keeps the PO link", () => {
  const src = readFileSync("src/pages/sales/detail.tsx", "utf8");
  assert.match(src, /onClick=\{\(\) => setPoModalOpen\(true\)\}/);
  assert.match(src, /title="View the original customer PO"/, "PO image link kept");
  const modal = readFileSync("src/components/orders/PoNumberEditModal.tsx", "utf8");
  assert.match(modal, /method: "PUT"/);
  assert.match(modal, /JSON\.stringify\(\{ customerPOId: /);
  assert.doesNotMatch(modal, /\bitems\s*:/, "never sends items");
});
