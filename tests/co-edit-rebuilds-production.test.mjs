// ---------------------------------------------------------------------------
// co-edit-rebuilds-production.test.mjs
//
// HK-0208 — CO-2611-002: SANDBACK 03 edited from qty 1 to 3 on the CO, but its
// production order stayed at qty 1. The CO PUT rewrote consignment_order_items
// and never touched production_orders. It now rebuilds production from the new
// items through the SO PUT's own helper (buildProductionRebuild), in the same
// batch as the item rewrite.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { default: consignmentOrdersApp } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/consignment-orders.ts")).href
);

const co = {
  id: "co-1",
  orgId: "hookka",
  status: "CONFIRMED",
  companyCOId: "CO-2611-002",
  companyCODate: "2026-11-20",
  customerId: "cust-1",
  customerName: "Test Customer",
  customerState: "Selangor",
  subtotalSen: 0,
  totalSen: 0,
};
const line = (qty, extra = {}) => ({
  id: "coi-1",
  consignmentOrderId: "co-1",
  lineNo: 1,
  productId: null,
  productCode: "SB03",
  productName: "SANDBACK 03",
  itemCategory: "ACCESSORY",
  sizeCode: null,
  sizeLabel: null,
  fabricCode: null,
  quantity: qty,
  basePriceSen: 1000,
  notes: null,
  ...extra,
});

// Every statement the PUT runs, by kind. `batches` keeps what each batch held.
function makeDb({ oldItems, fgBatch = false }) {
  const batches = [];
  function prepare(sql) {
    const s = String(sql).replace(/\s+/g, " ").trim();
    const rows = () => {
      if (/FROM consignment_orders WHERE id = \? AND orgId = \?/i.test(s)) return [co];
      if (/FROM consignment_order_items WHERE consignmentOrderId = \?/i.test(s)) return oldItems;
      if (/FROM fg_batches/i.test(s)) return fgBatch ? [{ id: "fgb-1" }] : [];
      if (/FROM consignment_orders WHERE id = \?/i.test(s)) return [co];
      return [];
    };
    const obj = {
      sql: s,
      bind() {
        return obj;
      },
      async first() {
        return rows()[0] ?? null;
      },
      async all() {
        return { results: rows() };
      },
      async run() {
        return { meta: { changes: 1 } };
      },
    };
    return obj;
  }
  return {
    prepare,
    async batch(stmts) {
      batches.push(stmts.map((x) => x.sql));
      return stmts.map(() => ({ results: [], meta: { changes: 1 } }));
    },
    batches,
  };
}

function mount(db) {
  const parent = new Hono();
  parent.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "user-1");
    await next();
  });
  parent.route("/", consignmentOrdersApp);
  return parent;
}

const put = (db, items) =>
  mount(db).request("/co-1", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items }),
  });

test("a qty edit on a CONFIRMED CO rebuilds its production orders in the save batch", async () => {
  const db = makeDb({ oldItems: [line(1)] });
  const res = await put(db, [line(3)]);
  assert.equal(res.status, 200, await res.text());
  const save = db.batches.find((b) => b.some((s) => /INSERT INTO consignment_order_items/i.test(s)));
  assert.ok(save, "item rewrite batch ran");
  assert.ok(
    save.some((s) => /DELETE FROM production_orders WHERE consignmentOrderId = \?/i.test(s)),
    "old POs deleted in the same batch",
  );
  assert.ok(
    save.some((s) => /INSERT (OR IGNORE )?INTO production_orders/i.test(s)),
    "new POs inserted in the same batch",
  );
});

test("a price-only edit leaves production alone", async () => {
  const db = makeDb({ oldItems: [line(1)] });
  const res = await put(db, [line(1, { basePriceSen: 2000 })]);
  assert.equal(res.status, 200, await res.text());
  assert.ok(!db.batches.flat().some((s) => /production_orders WHERE consignmentOrderId/i.test(s) && /^DELETE/i.test(s)));
});

test("a qty edit is refused once finished goods exist, before anything is written", async () => {
  const db = makeDb({ oldItems: [line(1)], fgBatch: true });
  const res = await put(db, [line(3)]);
  assert.equal(res.status, 409);
  assert.equal(db.batches.length, 0);
});

test("SO PUT and CO PUT share one rebuild helper", () => {
  for (const f of ["src/api/routes/sales-orders.ts", "src/api/routes/consignment-orders.ts"]) {
    const src = readFileSync(resolve(process.cwd(), f), "utf8");
    assert.match(src, /buildProductionRebuild\(/, f);
    assert.doesNotMatch(src, /DELETE FROM production_orders WHERE (salesOrderId|consignmentOrderId) = \?/, f);
  }
});
