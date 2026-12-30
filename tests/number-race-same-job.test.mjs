// ---------------------------------------------------------------------------
// number-race-same-job.test.mjs — two people doing the SAME job at once.
//
// A save whose number was just taken moves on to the next number. Before that
// existed, the number clash was also what stopped the second copy of one job:
// a delivery billed twice, a delivery order put on two packing lists. Those
// must still be refused, while two DIFFERENT jobs both go through.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";

const invoices = (await import("../src/api/routes/invoices.ts")).default;
const { createPackingListCore } = await import("../src/api/routes/packing-lists.ts");
const { createCnPackingListCore } = await import("../src/api/routes/cn-packing-lists.ts");
const { mytYymm } = await import("../src/lib/doc-number.ts");
const ym = mytYymm();

// Runs `other` once, just before the first statement matching `sql` is made.
const raced = (DB, sql, other) => {
  let done = false;
  return {
    ...DB,
    prepare(text) {
      if (!done && sql.test(text)) { done = true; other(); }
      return DB.prepare(text);
    },
    // Postgres' words for a clash, which the invoice route looks for.
    batch: (list) => DB.batch(list).catch((e) => { throw new Error(e.message.replace("UNIQUE constraint failed", "duplicate key value violates unique constraint")); }),
  };
};

test("one delivery billed twice in the same moment stays one invoice", needsSqlite, async () => {
  // No delivery line has a price, so the bill falls back to the order's lines and draws nothing down.
  const a = doApp({
    customers: [{ id: "c1", name: "Customer A", outstandingSen: 0 }],
    sales_orders: [{ id: "so1", companySOId: "SO-1", customerId: "c1", status: "DELIVERED", totalSen: 5000 }],
    sales_order_items: [{ id: "si1", salesOrderId: "so1", productCode: "BED", quantity: 1, unitPriceSen: 5000, lineTotalSen: 5000 }],
    delivery_orders: [{ id: "do1", doNo: "DO-1", salesOrderId: "so1", customerId: "c1", customerName: "Customer A", status: "DELIVERED" }],
    delivery_order_items: [{ id: "i1", deliveryOrderId: "do1", productCode: "OTHER", quantity: 1 }],
  });
  a.exec("CREATE UNIQUE INDEX ux_invoices_invoice_no ON invoices (invoiceNo)");
  a.exec("ALTER TABLE invoice_items ADD COLUMN discountSen INTEGER");
  const DB = raced(a.DB, /INSERT INTO invoices /, () =>
    a.insert("invoices", { id: "inv-other", invoiceNo: `INV-${ym}-001`, deliveryOrderId: "do1", customerId: "c1", status: "DRAFT", totalSen: 5000 }));
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/invoices", invoices);
  const res = await app.request("/invoices", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deliveryOrderId: "do1" }) }, {});
  const body = await res.json();
  assert.equal(res.status, 409, JSON.stringify(body));
  assert.match(body.error, new RegExp(`INV-${ym}-001.* already exists`));
  assert.deepEqual(a.all("SELECT id FROM invoices").map((r) => r.id), ["inv-other"]);
  assert.equal(a.one("SELECT outstandingSen AS n FROM customers").n, 0, "the customer is not charged twice");
});

const LISTS = [
  { name: "packing list", table: "packing_lists", ids: "do_ids", no: "PL", create: (c, id) => createPackingListCore(c, "hookka", { doIds: [id] }) },
  { name: "consignment packing list", table: "cn_packing_lists", ids: "cn_ids", no: "CPL", create: (c, id) => createCnPackingListCore(c, "hookka", { cnIds: [id] }) },
];
for (const l of LISTS) {
  const race = async (otherHolds) => {
    const a = doApp({ delivery_orders: [{ id: "d1", doNo: "DO-1", totalItems: 1, totalM3: 1 }] });
    a.exec(`CREATE TABLE ${l.table} (id TEXT, packing_no TEXT, status TEXT, ${l.ids} TEXT, stop_count INTEGER, total_units INTEGER, total_m3 REAL,
              remarks TEXT, created_at TEXT, created_by TEXT, org_id TEXT, UNIQUE (org_id, packing_no));
            CREATE TABLE consignment_notes (id TEXT, noteNumber TEXT, orgId TEXT);
            CREATE TABLE consignment_items (consignmentNoteId TEXT, productCode TEXT, quantity INTEGER, orgId TEXT);
            INSERT INTO consignment_notes VALUES ('d1', 'CGN-1', 'hookka');`);
    const DB = raced(a.DB, new RegExp(`INSERT INTO ${l.table}`), () =>
      a.insert(l.table, { id: "other", packing_no: `${l.no}-${ym}-001`, [l.ids]: JSON.stringify([otherHolds]), org_id: "hookka" }));
    // The adapter hands the rows back in camelCase.
    const camel = (r) => r && Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_(\w)/g, (_, x) => x.toUpperCase()), v]));
    const wrap = (s) => process.env.PG_TEST_URL ? s : ({ ...s, sql: s.sql, now: async () => { const r = await s.now(); return r.results ? { ...r, results: r.results.map(camel) } : r; },
      bind: (...v) => wrap(s.bind(...v)), all: async () => ({ results: (await s.all()).results.map(camel) }), first: async () => camel(await s.first()) });
    const out = await l.create({ var: { DB: { ...DB, prepare: (sql) => wrap(DB.prepare(sql)) } }, get: () => undefined, set() {}, req: { header: () => undefined } }, "d1");
    return { out, saved: a.all(`SELECT packing_no FROM ${l.table} ORDER BY packing_no`).map((r) => r.packing_no) };
  };
  test(`${l.name}: the same order put on two lists at once stays on one`, needsSqlite, async () => {
    const { out, saved } = await race("d1");
    assert.equal(out.ok, false);
    assert.deepEqual(saved, [`${l.no}-${ym}-001`]);
  });
  test(`${l.name}: two different lists at once both save`, needsSqlite, async () => {
    const { out, saved } = await race("d2");
    assert.equal(out.ok, true, JSON.stringify(out.body));
    assert.deepEqual(saved, [`${l.no}-${ym}-001`, `${l.no}-${ym}-002`]);
    assert.equal(out.packingNo, saved[1]);
  });
}
