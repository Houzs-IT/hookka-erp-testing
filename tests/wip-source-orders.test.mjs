// BUG-2026-12-24-907: "Source POs" listed every order that ever made the piece
// (127 orders for 3 pieces), and its age was the oldest of them.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { deadStockDb } from "./_dead-stock-app.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import inventoryWip from "../src/api/routes/inventory-wip.ts";

const LABEL = "5530 -Right Arm (Foam)";
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test("only the orders holding the stock are its sources", { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = deadStockDb();
  const cols = (t) => db.raw.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const put = (table, row) => {
    const have = cols(table);
    const e = Object.entries(row).filter(([k]) => have.includes(k));
    db.raw.prepare(`INSERT INTO ${table} (${e.map(([k]) => k).join(",")}) VALUES (${e.map(() => "?").join(",")})`).run(...e.map(([, v]) => v));
  };
  const order = (id, poNo, status, upholstery, age) => {
    put("production_orders", { id, po_no: poNo, org_id: "hookka", status, quantity: 1, item_category: "SOFA", product_code: "5530-1A(RHF)", product_name: "x", fabric_code: "F1", company_so_id: poNo.slice(0, -3) });
    const card = (dept, sequence, st, label) => put("job_cards", { id: `${id}-${dept}`, org_id: "hookka", production_order_id: id, department_id: dept, department_code: dept, department_name: dept, sequence, status: st, completed_date: st === "COMPLETED" ? daysAgo(age) : null, wip_key: "ARM", branch_key: "", wip_type: "SOFA_ARMREST", wip_label: label, wip_qty: 1, production_time_minutes: 10 });
    card("FOAM", 1, "COMPLETED", LABEL);
    card("UPHOLSTERY", 2, upholstery, "5530 -Right Arm");
  };
  order("p1", "SO-1-01", "IN_PROGRESS", "WAITING", 3);
  order("p2", "SO-2-01", "IN_PROGRESS", "COMPLETED", 200);
  order("p3", "SO-3-01", "COMPLETED", "COMPLETED", 250);
  put("wip_items", { id: "w1", org_id: "hookka", code: LABEL, type: "SOFA_ARMREST", related_product: "5530", dept_status: "FOAM", stock_qty: 1, status: "COMPLETED" });
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  app.route("/wip", inventoryWip);
  const row = (await (await app.request("/wip", {}, {})).json()).data.find((r) => r.wipCode === LABEL);
  assert.deepEqual(row.sources.map((s) => s.poCode), ["SO-1-01"]);
  assert.ok(row.oldestAgeDays <= 4, `age ${row.oldestAgeDays}`);
  assert.equal(row.salesOrderNo, "SO-1");
});
