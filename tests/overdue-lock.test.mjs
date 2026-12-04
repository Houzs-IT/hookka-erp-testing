// Owner 2026-12-04: 「如果是两个月账期 过了两个月 就是10月的货 2个月就是12月要给钱，
// 如果1月7号都没给就lock」 + answers: lock blocks new DOs only; no manual
// release (paid in full unlocks); any balance left locks; by invoice MONTH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { overdueGraceEnd, overdueLockingInvoices } from "../src/lib/overdue-lock.ts";
import { loadOverdueLocks, overdueLockMessage } from "../src/api/lib/overdue-lock.ts";

test("grace end = 7th of the month after invoice month + term", () => {
  assert.equal(overdueGraceEnd("2026-10-01", "NET60"), "2027-01-07");
  assert.equal(overdueGraceEnd("2026-10-31", "NET60"), "2027-01-07"); // by month, not day
  assert.equal(overdueGraceEnd("2026-10-15", "NET30"), "2026-12-07");
  assert.equal(overdueGraceEnd("2026-10-15", "CASH"), "2026-11-07");
  assert.equal(overdueGraceEnd("2026-12-03", "NET30"), "2027-02-07"); // year wrap
});

const inv = (o) => ({ invoiceNo: "INV-1", invoiceDate: "2026-10-20", totalSen: 10_000, paidAmount: 0, status: "SENT", ...o });

test("locks from the 8th, not on the 7th", () => {
  assert.equal(overdueLockingInvoices([inv()], "NET60", "2027-01-07").length, 0);
  assert.equal(overdueLockingInvoices([inv()], "NET60", "2027-01-08").length, 1);
});

test("a part payment still locks; paid in full / cancelled / draft do not", () => {
  assert.equal(overdueLockingInvoices([inv({ paidAmount: 9_999 })], "NET60", "2027-02-01").length, 1);
  assert.equal(overdueLockingInvoices([inv({ paidAmount: 10_000 })], "NET60", "2027-02-01").length, 0);
  for (const status of ["PAID", "CANCELLED", "DRAFT"])
    assert.equal(overdueLockingInvoices([inv({ status })], "NET60", "2027-02-01").length, 0);
});

const fakeDb = (customers, invoices, opening = null) => ({
  prepare: (sql) => ({
    bind() { return this; },
    all: async () => ({ results: /FROM customers/.test(sql) ? customers : invoices }),
    first: async () => (opening ? { value: opening } : null),
  }),
});

test("loader: per-customer terms, pre-opening invoices skipped", async () => {
  const db = fakeDb(
    [{ id: "A", creditTerms: "NET30" }, { id: "B", creditTerms: "NET60" }],
    [
      { customerId: "A", invoiceNo: "A1", invoiceDate: "2026-10-05", totalSen: 500, paidAmount: 0, status: "SENT" },
      { customerId: "B", invoiceNo: "B1", invoiceDate: "2026-10-05", totalSen: 500, paidAmount: 0, status: "SENT" },
      { customerId: "B", invoiceNo: "B0", invoiceDate: "2026-04-01", totalSen: 900, paidAmount: 0, status: "SENT" },
    ],
    "2026-05-01",
  );
  const m = await loadOverdueLocks(db, ["A", "B"], "2026-12-08");
  assert.deepEqual(m.get("A").map((i) => i.invoiceNo), ["A1"]);
  assert.equal(m.has("B"), false, "NET60 Oct invoice not due until 7 Jan; Apr invoice is pre-opening");
  assert.equal(m.get("A")[0].dueDate, "2026-11-30");
  assert.match(overdueLockMessage("RX", m.get("A")), /locked for overdue payment.*A1 \(RM 5\.00, grace ended 2026-12-07\)/);
});

test("both DO create paths refuse a locked customer with 409 PAYMENT_OVERDUE", () => {
  const core = readFileSync(new URL("../src/api/routes/delivery-orders/_helpers.ts", import.meta.url), "utf8");
  const plf = readFileSync(new URL("../src/api/routes/delivery-orders.ts", import.meta.url), "utf8");
  for (const src of [core, plf]) {
    assert.match(src, /loadOverdueLocks\(c\.var\.DB, /);
    assert.match(src, /overdueLockBody\(/);
  }
});
