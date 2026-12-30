// ---------------------------------------------------------------------------
// do-create-requires-production-orders.test.mjs — BUG-06 / T-006 R1.
//
// The Sales page "Transfer to Delivery Order" posted { salesOrderId, items }
// with hand-built items and NO productionOrderIds. validateDoComposition, the
// once-only-delivery guard (BUG-2026-05-16: 13 duplicate DOs, RM 24,647 of FG
// double-consumed), only runs when productionOrderIds is non-empty, so that
// entry point could deliver the same sales order again and again.
//
// Behavioural, not a source grep: drives the real createDeliveryOrderForPOs
// against a fake DB that logs every statement, so "refused" means no
// delivery_orders row was written.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isNumberRead } from "./_number-read.mjs";

const { createDeliveryOrderForPOs } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/delivery-orders/_helpers.ts")).href
);

const SO = {
  id: "so-1",
  customerId: "cust-1",
  customerName: "Test Customer",
  customerState: "Selangor",
  companySOId: "SO-2609-001",
  hubId: null,
};
const PO = {
  id: "po-1",
  poNo: "PO-1",
  salesOrderId: "so-1",
  consignmentOrderId: null,
  customerName: "Test Customer",
  quantity: 1,
};
const PO2 = { ...PO, id: "po-2", poNo: "PO-2" };
const PO_OTHER_ORG = { ...PO, id: "po-x", poNo: "PO-X", orgId: "org-2" };
const orgBinds = [];
// po-1 already sits on a live DO: delivering it again is the duplicate.
const LIVE_DO_ITEM = { productionOrderId: "po-1", deliveryOrderId: "do-old", doNo: "DO-OLD", status: "DRAFT" };

function fakeCtx() {
  const log = [];
  const stmt = (sql, args = []) => ({
    sql,
    args,
    bind: (...a) => stmt(sql, a),
    async first() {
      log.push(sql);
      if (/FROM sales_orders WHERE id = \?/.test(sql)) return SO;
      if (/FROM customers/.test(sql)) return { id: "cust-1", name: "Test Customer", creditLimitSen: 0, outstandingSen: 0 };
      return null;
    },
    async all() {
      log.push(sql);
      if (/FROM production_orders WHERE id IN/.test(sql)) {
        orgBinds.push(/AND orgId = \?/.test(sql) ? args[args.length - 1] : null);
        // Honour the org predicate only when the SQL carries it, so an
        // unscoped query leaks po-x (that is what the regression asserts).
        const scoped = /AND orgId = \?/.test(sql);
        const org = args[args.length - 1];
        return { results: [PO, PO2, PO_OTHER_ORG].filter((p) => args.includes(p.id) && (!scoped || (p.orgId ?? "org-1") === org)) };
      }
      if (/delivery_order_items/.test(sql) && /production_?[oO]rder_?[iI]d/.test(sql)) return { results: [LIVE_DO_ITEM].filter((r) => args.includes(r.productionOrderId)) };
      return { results: [] };
    },
    async run() {
      log.push(sql);
      return { success: true, meta: { changes: 1 } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()),
    async batch(stmts) {
      for (const s of stmts) log.push(s.sql);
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
  };
  return { c, log };
}

const wroteDo = (log) => log.some((s) => /INSERT INTO delivery_orders\b/i.test(s));

test("the Sales page shape { salesOrderId, items } with no productionOrderIds is refused, nothing written", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    salesOrderId: "so-1",
    items: [{ productCode: "BED-Q", productName: "Queen bed", quantity: 1, packingStatus: "PENDING" }],
  });
  assert.equal(wroteDo(log), false, "no delivery_orders row may be written");
  assert.equal(out.ok, false, "a hand-built SO-linked DO must not be created");
  assert.equal(out.status, 400);
  assert.match(String(out.body.error), /productionOrderIds/);
});

test("the same SO through productionOrderIds hits the once-only-delivery guard", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, { salesOrderId: "so-1", productionOrderIds: ["po-1"] });
  assert.equal(out.ok, false, "po-1 is already on DO-OLD");
  assert.equal(out.status, 409);
  assert.equal(wroteDo(log), false);
});

// The create writes body.items as sent when present, so the guard must cover
// every production order those items name, not only body.productionOrderIds.
// The edit path already derives its ids from the items.
test("items naming an already-delivered PO are refused even when productionOrderIds lists another", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    productionOrderIds: ["po-2"],
    items: [{ productionOrderId: "po-1", productCode: "BED-Q", quantity: 1 }],
  });
  assert.equal(wroteDo(log), false, "po-1 is already on DO-OLD");
  assert.equal(out.ok, false);
  assert.equal(out.status, 409);
});

test("items naming an already-delivered PO are refused with no sales order and no productionOrderIds", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    customerId: "cust-1",
    items: [{ productionOrderId: "po-1", productCode: "BED-Q", quantity: 1 }],
  });
  assert.equal(wroteDo(log), false, "po-1 is already on DO-OLD");
  assert.equal(out.ok, false);
  assert.equal(out.status, 409);
});

test("production order lookup is scoped to the caller's org: another org's PO id is not found", async () => {
  const { c, log } = fakeCtx();
  orgBinds.length = 0;
  const out = await createDeliveryOrderForPOs(c, {
    productionOrderIds: ["po-x"],
    items: [{ productionOrderId: "po-x", productCode: "BED-Q", quantity: 1 }],
  });
  assert.deepEqual(orgBinds, ["org-1"], "orgId bound to the production_orders query");
  assert.equal(out.ok, false);
  assert.equal(out.status, 400);
  assert.equal(wroteDo(log), false);
});

test("a line with no productionOrderId is refused when productionOrderIds is given", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    productionOrderIds: ["po-2"],
    items: [
      { productionOrderId: "po-2", productCode: "BED-Q", quantity: 1 },
      { productCode: "EXTRA", productName: "Smuggled line", quantity: 5 },
    ],
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 400);
  assert.match(String(out.body.error), /productionOrderId/);
  assert.equal(wroteDo(log), false);
});

test("a line naming a PO outside the selected set is refused", async () => {
  const { c, log } = fakeCtx();
  const out = await createDeliveryOrderForPOs(c, {
    productionOrderIds: ["po-2"],
    items: [{ productionOrderId: "po-unknown", productCode: "BED-Q", quantity: 1 }],
  });
  assert.equal(out.ok, false);
  assert.equal(out.status, 400);
  assert.equal(wroteDo(log), false);
});

// Race: two creates with different idempotency keys both pass the pre-check
// (nothing committed yet). The save batch itself must lock each PO and raise
// when another live DO holds it, and the raise must come back as the same 409.
test("save batch locks each PO then raises if another live DO holds it; a lost race is a 409", async () => {
  const { c, log } = fakeCtx();
  const batches = [];
  c.var.DB.batch = async (stmts) => {
    if (isNumberRead(stmts)) return [{ results: [] }];
    batches.push(stmts.map((s) => s.sql));
    throw new Error("division by zero");
  };
  // pre-check sees nothing (race), so po-2 reaches the save
  const out = await createDeliveryOrderForPOs(c, { salesOrderId: "so-1", productionOrderIds: ["po-2"] });
  const sqls = batches[0];
  assert.match(sqls[0], /^SELECT pg_advisory_xact_lock\(hashtext\('do_po:' \|\| \?\)::bigint\)$/);
  const guard = sqls.findIndex((s) => /^SELECT 1 \/ CASE WHEN EXISTS \(.*delivery_order_items di JOIN delivery_orders d.*d\.status != 'CANCELLED' AND d\.id != \?/.test(s));
  assert.ok(guard > 0, "guard follows the lock");
  assert.equal(out.ok, false);
  assert.equal(out.status, 409);
  assert.match(String(out.body.error), /already on a delivery order/);
});

test("a DO number taken in the same moment: the save runs once more under the next one", async () => {
  const { c } = fakeCtx();
  const saves = [];
  const month = `DO-${new Date(Date.now() + 8 * 3600e3).toISOString().slice(2, 7).replace("-", "")}-`;
  c.var.DB.batch = async (stmts) => {
    if (isNumberRead(stmts)) return [{ results: saves.length ? [{ doNo: `${month}001` }] : [] }];
    saves.push(stmts);
    if (saves.length === 1) throw new Error('duplicate key value violates unique constraint "ux_delivery_orders_do_no"');
    return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
  };
  await createDeliveryOrderForPOs(c, { salesOrderId: "so-1", productionOrderIds: ["po-2"] });
  assert.equal(saves.length, 2);
  const has = (stmts, re, no) => stmts.some((s) => re.test(s.sql) && s.args.includes(no));
  for (const [i, no] of [`${month}001`, `${month}002`].entries()) {
    assert.ok(has(saves[i], /^INSERT INTO delivery_orders /, no), `save ${i + 1} carries ${no}`);
    assert.ok(has(saves[i], /^UPDATE sales_orders SET hookkaDeliveryOrder/, no), "the sales order is stamped with the same number");
  }
});
