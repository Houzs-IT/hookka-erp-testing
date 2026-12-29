// The 1st of a month starts at midnight in Malaysia (16:00 UTC the day before),
// and a stored copy counted last month is not this month's.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { monthsOverdue } from "../src/lib/terms.ts";
import accounting from "../src/api/routes/accounting.ts";
import invoices from "../src/api/routes/invoices.ts";
import consignmentNotes from "../src/api/routes/consignment-notes.ts";

const at = (iso) => { mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) }); };
const BEFORE = "2027-01-31T10:00:00Z"; // 31 Jan 18:00 in Malaysia
const AT_2AM = "2027-01-31T18:00:00Z"; // 1 Feb 02:00 in Malaysia, still January in UTC
const AT_10AM = "2027-02-01T02:00:00Z"; // 1 Feb 10:00 in Malaysia

test("the ageing month is Malaysia's", () => {
  at("2027-01-31T15:59:00Z");
  assert.equal(monthsOverdue("2027-01-15"), 0);
  at("2027-01-31T16:00:00Z");
  assert.equal(monthsOverdue("2027-01-15"), 1);
  assert.equal(monthsOverdue("2026-12-15"), 2);
});

// Stored copies kept by table and key; the source tables never change.
function fakeDb() {
  const copies = new Map();
  const answer = (sql, args) => {
    if (/SELECT \* FROM accounting_aging_snapshot/.test(sql)) return [copies.get(`aging ${args[1]}`)];
    if (/SELECT \* FROM consignment_notes_stats_snapshot/.test(sql)) return [copies.get(`cn ${args[1]}`)];
    if (/SELECT \* FROM invoice_stats_snapshot/.test(sql)) return [copies.get("invoices")];
    if (sql.includes("information_schema")) return [{ tableName: "invoices", columnName: "updated_at" }];
    if (sql.includes("AS t")) return [{ t: "2027-01-20T00:00:00.000Z", n: 1 }];
    if (/SELECT id, customerId, customerName, invoiceNo, totalSen/.test(sql)) {
      return [{ id: "i1", customerId: "c1", customerName: "Test Customer", invoiceNo: "INV-1", totalSen: 10000, paidAmount: 0, status: "SENT", dueDate: "2027-02-28", invoiceDate: "2027-01-15", isOpening: 0 }];
    }
    if (/GROUP BY status/.test(sql) && /FROM invoices/.test(sql)) return [{ status: "PAID", n: 1, totalSen: 7000 }];
    if (/paidMTDSen/.test(sql)) return [{ outstandingSen: 0, paidMTDSen: String(args[0]).startsWith("2027-01") ? 7000 : 0 }];
    // one consignment note delivered in January
    if (/deliveredAt >= \?/.test(sql)) return [{ n: args.some((a) => String(a).startsWith("2026-12-31")) ? 1 : 0 }];
    return [];
  };
  const prepare = (sql) => {
    let args = [];
    const rows = () => answer(sql, args).filter(Boolean);
    const s = {
      bind(...a) { args = a; return s; },
      async first() { return rows()[0] ?? null; },
      async all() { return { results: rows() }; },
      async run() {
        const put = (key, i) => copies.set(key, { data: args[i], builtFrom: args[i + 1], builtAt: args[i + 2], sourceRows: args[i + 3] });
        if (/INSERT INTO accounting_aging_snapshot/.test(sql)) put(`aging ${args[1]}`, 2);
        if (/INSERT INTO consignment_notes_stats_snapshot/.test(sql)) put(`cn ${args[1]}`, 2);
        if (/INSERT INTO invoice_stats_snapshot/.test(sql)) put("invoices", 1);
        return { results: [], meta: { changes: 0 } };
      },
    };
    return s;
  };
  return { prepare, batch: async (list) => Promise.all(list.map((s) => s.all())) };
}

async function get(routes, DB, path) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", DB); c.set("orgId", "hookka"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  app.route("/", routes);
  const res = await app.request(path, {}, {});
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

for (const [name, first] of [["02:00", AT_2AM], ["10:00", AT_10AM]]) {
  test(`Debtor Aging on the 1st at ${name}: last month's invoice is 1 month old`, async () => {
    const DB = fakeDb();
    const buckets = async () => {
      const row = (await get(accounting, DB, "/aging")).data.ar[0];
      return [row.currentSen, row.days30Sen];
    };
    at(BEFORE);
    assert.deepEqual(await buckets(), [10000, 0]);
    at(first);
    assert.deepEqual(await buckets(), [0, 10000]);
  });

  test(`Collected (MTD) on the 1st at ${name} starts again`, async () => {
    const DB = fakeDb();
    at(BEFORE);
    assert.equal((await get(invoices, DB, "/stats")).paidMTDSen, 7000);
    assert.equal((await get(invoices, DB, "/stats")).paidMTDSen, 7000, "the stored copy");
    at(first);
    assert.equal((await get(invoices, DB, "/stats")).paidMTDSen, 0);
  });

  test(`consignment notes delivered this month on the 1st at ${name} starts again`, async () => {
    const DB = fakeDb();
    at(BEFORE);
    assert.equal((await get(consignmentNotes, DB, "/stats")).data.deliveredMTD, 1);
    at(first);
    assert.equal((await get(consignmentNotes, DB, "/stats")).data.deliveredMTD, 0);
  });
}
