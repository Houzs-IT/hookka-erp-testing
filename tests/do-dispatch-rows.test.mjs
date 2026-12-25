// ---------------------------------------------------------------------------
// do-dispatch-rows.test.mjs — BUG-2026-12-25-731: DRAFT -> LOADED writes units,
// stock movements, racks and order statuses with one statement per table. Runs
// the real applyDeliveryOrderUpdate on in-memory SQLite and reads the rows back.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { applyDeliveryOrderUpdate } = await import("../src/api/routes/delivery-orders/_helpers.ts");

const TABLES = [
  "sales_orders", "production_orders", "delivery_orders", "delivery_order_items", "fg_units",
  "rack_locations", "rack_items", "stock_movements", "so_status_changes",
];
const init = readFileSync("migrations/0001_init.sql", "utf8");

/** The table's columns only: no constraints, so a fixture names just what matters. */
const columns = (table) =>
  new RegExp(`CREATE TABLE ${table} \\(([\\s\\S]*?)\\n\\);`).exec(init)[1]
    .split("\n").map((l) => /^\s+(\w+)\s+(TEXT|INTEGER|REAL)/.exec(l)).filter(Boolean).map((m) => `${m[1]} ${m[2]}`);

function seed(rows) {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const t of TABLES) db.exec(`CREATE TABLE ${t} (${columns(t).join(", ")})`);
  db.exec("ALTER TABLE fg_units ADD COLUMN cnId TEXT");
  for (const [t, list] of Object.entries(rows)) {
    for (const r of list) {
      db.prepare(`INSERT INTO ${t} (${Object.keys(r)}) VALUES (${Object.keys(r).map(() => "?")})`).run(...Object.values(r));
    }
  }
  return db;
}

/** D1-shaped DB. Tables and columns this test does not hold read as empty and are not written. */
function d1(db) {
  const batches = [];
  const exec = (sql, args) => {
    for (;;) {
      try {
        const st = db.prepare(sql);
        return /^\s*(SELECT|WITH)/i.test(sql) ? st.all(...args) : (st.run(...args), []);
      } catch (err) {
        const column = /no such column: (\w+)$/.exec(err.message)?.[1];
        const table = /^\s*UPDATE (\w+)/.exec(sql)?.[1];
        if (column && TABLES.includes(table)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
        else if (/no such (table|column)|syntax error/.test(err.message)) return [];
        else throw err;
      }
    }
  };
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a.map((x) => x ?? null)),
    all: async () => ({ results: exec(sql, args) }),
    first: async () => exec(sql, args)[0] ?? null,
    run: async () => (exec(sql, args), { success: true, meta: { changes: 1 } }),
  });
  return {
    batches,
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      batches.push(list);
      return list.map((s) => ({ results: exec(s.sql, s.args), success: true, meta: { changes: 1 } }));
    },
  };
}

async function dispatch(rows) {
  const db = seed(rows);
  const DB = d1(db);
  const vars = { DB, orgId: "hookka", userId: "u-1", role: "SUPER_ADMIN" };
  const c = {
    var: vars, env: {}, get: (k) => vars[k], set: (k, v) => { vars[k] = v; },
    req: { header: () => undefined }, json: (body, status = 200) => ({ body, status }),
  };
  const res = await applyDeliveryOrderUpdate(c, "do-1", { status: "LOADED" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const pairs = (sql) => Object.fromEntries(db.prepare(sql).all().map((r) => Object.values(r)));
  return { pairs, statements: DB.batches[0].length };
}

const DO = { id: "do-1", doNo: "DO-1", status: "DRAFT", customerId: "c", customerName: "C" };
const so = (id, status) => ({ id, customerId: "c", customerName: "C", status });
const po = (id, salesOrderId, quantity) => ({ id, poNo: id, salesOrderId, lineNo: 1, quantity, status: "COMPLETED", productCode: "P" });
const item = (n, productionOrderId) => ({ id: `i${n}`, deliveryOrderId: "do-1", productionOrderId, quantity: 1 });
const unit = (id, poId, more = {}) => ({ id, unitSerial: id, poId, status: "PACKED", productCode: "P", ...more });
const rack = (id, more = {}) => ({ id, rack: id, status: "OCCUPIED", reserved: 0, ...more });
const onRack = (rackLocationId, productionOrderId) => ({ rackLocationId, productionOrderId });

test("dispatch loads this DO's free units, frees its racks and ships its orders, and nothing else", async () => {
  const { pairs } = await dispatch({
    delivery_orders: [DO],
    sales_orders: [so("a", "READY_TO_SHIP"), so("b", "IN_PRODUCTION"), so("d", "DELIVERED"), so("x", "READY_TO_SHIP")],
    production_orders: [po("p1", "a", 2), po("p2", "b", 3), po("p4", "d", 1), po("other", "x", 1)],
    // p1 on two lines, and one production order that no longer exists
    delivery_order_items: [item(1, "p1"), item(2, "p1"), item(3, "p2"), item(4, "p4"), item(5, "gone")],
    fg_units: [
      unit("free", "p1"), unit("free-blank", "p2", { doId: "", cnId: "" }),
      unit("on-other-do", "p1", { doId: "do-9", status: "LOADED" }),
      unit("on-consignment", "p2", { cnId: "cn-1" }),
      unit("other-order", "other"), unit("order-gone", "gone"),
    ],
    rack_locations: [rack("emptied"), rack("shared"), rack("reserved", { reserved: 1 }), rack("untouched")],
    rack_items: [onRack("emptied", "p1"), onRack("shared", "p2"), onRack("shared", "other"), onRack("reserved", "p1"), onRack("untouched", "other")],
  });
  assert.deepEqual(pairs("SELECT id, doId || '/' || status FROM fg_units WHERE doId = 'do-1'"), {
    free: "do-1/LOADED", "free-blank": "do-1/LOADED",
  });
  assert.deepEqual(pairs("SELECT id, status FROM fg_units WHERE doId IS NULL"), {
    "on-consignment": "PACKED", "other-order": "PACKED", "order-gone": "PACKED",
  });
  assert.deepEqual(pairs("SELECT productionOrderId, type || ' x' || quantity FROM stock_movements"), {
    p1: "STOCK_OUT x2", p2: "STOCK_OUT x3", p4: "STOCK_OUT x1",
  });
  assert.deepEqual(pairs("SELECT COUNT(*), 'movements' FROM stock_movements"), { 3: "movements" });
  assert.deepEqual(pairs("SELECT id, status FROM rack_locations"), {
    emptied: "EMPTY", shared: "OCCUPIED", reserved: "RESERVED", untouched: "OCCUPIED",
  });
  assert.deepEqual(pairs("SELECT id, status FROM sales_orders"), { a: "SHIPPED", b: "SHIPPED", d: "DELIVERED", x: "READY_TO_SHIP" });
  assert.deepEqual(pairs("SELECT soId, fromStatus || ' > ' || toStatus FROM so_status_changes"), {
    a: "READY_TO_SHIP > SHIPPED", b: "IN_PRODUCTION > SHIPPED",
  });
});

test("30 orders take as many statements as 2", async () => {
  const of = (n) => {
    const ids = Array.from({ length: n }, (_, i) => `p${i}`);
    return {
      delivery_orders: [DO],
      sales_orders: ids.map((p) => so(`so-${p}`, "READY_TO_SHIP")),
      production_orders: ids.map((p) => po(p, `so-${p}`, 1)),
      delivery_order_items: ids.map((p, i) => item(i, p)),
      fg_units: ids.map((p) => unit(`u-${p}`, p)),
      rack_locations: ids.map((p) => rack(`r-${p}`)),
      rack_items: ids.map((p) => onRack(`r-${p}`, p)),
    };
  };
  const [two, thirty] = [await dispatch(of(2)), await dispatch(of(30))];
  assert.equal(thirty.statements, two.statements);
  assert.deepEqual(thirty.pairs("SELECT status, COUNT(*) FROM fg_units GROUP BY status"), { LOADED: 30 });
});
