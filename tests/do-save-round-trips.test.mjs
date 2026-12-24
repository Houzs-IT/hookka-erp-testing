// ---------------------------------------------------------------------------
// do-save-round-trips.test.mjs — HK-0225 / BUG-2026-12-24-853.
//
// The Postgres adapter's batch() sends every statement as its own awaited
// round trip (supabase-compat.ts runBatch). A DO save wrote one
// `INSERT INTO delivery_order_items` per line, so the save grew by one round
// trip per line. The lines now go in ONE multi-row INSERT.
//
// Behavioural: drives the real create and update against a fake DB that
// records each batch, and checks both the statement count and that the values
// bound are the same rows, in the same order, as before.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { createDeliveryOrderForPOs, applyDeliveryOrderUpdate } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/delivery-orders/_helpers.ts")).href
);

const DO_ROW = {
  id: "do-1",
  doNo: "DO-2612-001",
  salesOrderId: null,
  status: "DRAFT",
  customerId: "cust-1",
  hubId: null,
  totalM3: 0,
  totalItems: 0,
  dropPoints: 1,
  deliveryCostSen: 0,
};

function fakeCtx() {
  const batches = [];
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    async first() {
      if (/FROM delivery_orders WHERE id = \?/.test(sql)) return DO_ROW;
      if (/FROM customers/.test(sql)) return { id: "cust-1", name: "Test Customer", creditLimitSen: 0, outstandingSen: 0 };
      return null;
    },
    async all() {
      if (/FROM production_orders WHERE id IN/.test(sql)) {
        return {
          results: ["po-1", "po-2", "po-3"]
            .filter((id) => args.includes(id))
            .map((id) => ({ id, poNo: id.toUpperCase(), salesOrderId: null, customerName: "Test Customer", quantity: 1 })),
        };
      }
      return { results: [] };
    },
    async run() {
      return { success: true, meta: { changes: 1 } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()),
    async batch(stmts) {
      batches.push(stmts);
      return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  const vars = { DB, orgId: "org-1", userId: "u-1", role: "SUPER_ADMIN" };
  const c = {
    var: vars,
    env: {},
    get: (k) => vars[k],
    set: (k, v) => { vars[k] = v; },
    req: { header: () => undefined },
    json: (body, status = 200) => ({ body, status }),
  };
  return { c, batches };
}

const line = (n) => ({
  id: `doi-${n}`,
  productionOrderId: `po-${n}`,
  salesOrderNo: `SO-${n}`,
  poNo: `PO-${n}`,
  productCode: `CODE-${n}`,
  productName: `Bed ${n}`,
  sizeLabel: "Q",
  fabricCode: `FAB-${n}`,
  quantity: n,
  itemM3: 0.5,
  rackingNumber: `Rack ${n}`,
  packingStatus: "PACKED",
});
// The 13 columns, in the INSERT's column order, as each single-row INSERT bound them.
const row = (n, doId) => [
  `doi-${n}`, doId, `po-${n}`, `PO-${n}`, `CODE-${n}`, `Bed ${n}`, "Q", `FAB-${n}`, n, 0.5, `Rack ${n}`, "PACKED", `SO-${n}`,
];
const itemInserts = (batch) => batch.filter((s) => /^INSERT INTO delivery_order_items\b/.test(s.sql));
const TUPLE = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

test("create: 3 lines go in one INSERT with the same rows in the same order", async () => {
  const { c, batches } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    customerId: "cust-1",
    doNo: "DO-2612-009",
    productionOrderIds: ["po-1", "po-2", "po-3"],
    items: [line(1), line(2), line(3)],
  });
  assert.equal(batches.length, 1, JSON.stringify(out));
  const batch = batches[0];
  const doId = batch.find((s) => /^INSERT INTO delivery_orders\b/.test(s.sql)).args[0];
  const inserts = itemInserts(batch);
  assert.equal(inserts.length, 1, "one statement for all lines");
  assert.ok(inserts[0].sql.endsWith(`VALUES ${TUPLE}, ${TUPLE}, ${TUPLE}`), inserts[0].sql);
  assert.deepEqual(inserts[0].args, [...row(1, doId), ...row(2, doId), ...row(3, doId)]);
  // 3 PO locks + race guard + DO header + lines (was 3 + 1 + 1 + 3 = 8).
  assert.equal(batch.length, 6);
  // The stock guard still runs first, the header before its lines.
  assert.match(batch[0].sql, /^SELECT pg_advisory_xact_lock/);
  assert.match(batch[3].sql, /^SELECT 1 \/ CASE WHEN EXISTS/);
  assert.match(batch[4].sql, /^INSERT INTO delivery_orders\b/);
});

test("edit: 3 replaced lines go in one INSERT after the DELETE, same rows", async () => {
  const { c, batches } = fakeCtx();
  const res = await applyDeliveryOrderUpdate(c, "do-1", { remarks: "x", items: [line(1), line(2), line(3)] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const batch = batches[0];
  // UPDATE + status guard + DELETE + lines (was 3 + 3 = 6).
  assert.equal(batch.length, 4);
  assert.match(batch[0].sql, /^UPDATE delivery_orders SET/);
  assert.equal(batch[2].sql, "DELETE FROM delivery_order_items WHERE deliveryOrderId = ?");
  assert.ok(batch[3].sql.endsWith(`VALUES ${TUPLE}, ${TUPLE}, ${TUPLE}`), batch[3].sql);
  assert.deepEqual(batch[3].args, [...row(1, "do-1"), ...row(2, "do-1"), ...row(3, "do-1")]);
});

test("edit: removing every line still deletes and inserts nothing", async () => {
  const { c, batches } = fakeCtx();
  const res = await applyDeliveryOrderUpdate(c, "do-1", { items: [] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(itemInserts(batches[0]).length, 0);
  assert.ok(batches[0].some((s) => s.sql === "DELETE FROM delivery_order_items WHERE deliveryOrderId = ?"));
});
