// The due date of a sales invoice follows the customer's credit term, by month:
// NET60 invoiced in May = due on 31 July. The whole app on a real Postgres.
import assert from "node:assert/strict";
import test from "node:test";
import { wholeApp } from "./_app.mjs";
import { printedTerms, termDueDate } from "../../src/lib/overdue-lock.ts";

test("the last day of the month the term ends in", () => {
  for (const [date, terms, due] of [
    ["2026-05-04", "NET60", "2026-07-31"], ["2026-05-31", "NET60", "2026-07-31"], ["2026-10-31", "NET30", "2026-11-30"],
    ["2026-12-01", "NET60", "2027-02-28"], ["2027-12-31", "NET60", "2028-02-29"], ["2026-10-12", "CASH", "2026-10-31"],
    ["2026-10-12", "", "2026-11-30"], ["2026-10-12", null, "2026-11-30"], ["", "NET60", null], [null, "NET60", null],
  ]) assert.equal(termDueDate(date, terms), due, `${date} ${terms}`);
});

function office() {
  const { db, call } = wholeApp();
  const customer = (id, terms) => db.raw.prepare("INSERT INTO customers (id, code, name, credit_terms, org_id) VALUES (?, ?, ?, ?, 'hookka')").run(id, `300-${id}`, `Customer ${id}`, terms);
  const invoice = (id, who, date, due, status = "SENT", paid = 0, made = "2026-10-05T03:00:00.000Z") => db.raw
    .prepare("INSERT INTO invoices (id, invoice_no, customer_id, customer_name, invoice_date, due_date, status, total_sen, subtotal_sen, paid_amount, created_at, org_id) VALUES (?, ?, ?, 'X', ?, ?, ?, 10000, 10000, ?, ?, 'hookka')")
    .run(id, id, who, date, due, status, paid, made);
  const due = () => Object.fromEntries(db.raw.prepare("SELECT id, due_date AS d FROM invoices ORDER BY id").all().map((r) => [r.id, r.d]));
  return { db, call, customer, invoice, due };
}

test("the term printed on an invoice agrees with its due date", () => {
  for (const [date, due, terms, said] of [
    ["2026-05-10", "2026-07-31", "NET60", "NET 60"], ["2026-05-10", "2026-05-31", "CASH", "CASH"], ["2026-05-10", "2026-06-30", "NET30", "NET 30"],
    ["2026-05-10", "2026-06-09", "NET60", "NET 30"], ["2026-05-10", "2026-06-30", null, "NET 30"], ["2026-05-10", null, "NET60", "NET 30"],
  ]) assert.equal(printedTerms(date, due, terms), said, `${date} ${due} ${terms}`);
});

test("the nightly job moves unpaid invoices with the old plus 30 days, and nothing else", async () => {
  const { call, customer, invoice, due, db } = office();
  customer("A", "NET60");
  customer("B", "NET30");
  customer("C", "CASH");
  invoice("a1", "A", "2026-05-10", "2026-06-09");
  invoice("a2-part", "A", "2026-05-10", "2026-06-09", "PARTIAL_PAID", 4000);
  invoice("a3-paid", "A", "2026-05-10", "2026-06-09", "PAID", 10000);
  invoice("a4-cancelled", "A", "2026-05-10", "2026-06-09", "CANCELLED");
  invoice("a5-typed", "A", "2026-05-10", "2026-06-20");
  invoice("a6-by-hand", "A", "2098-10-05", "2098-11-30");
  invoice("a7-typed-later", "A", "2097-01-05", "2097-02-04", "SENT", 0, "2097-01-05T03:00:00.000Z");
  invoice("b1", "B", "2026-10-05", "2026-11-04");
  invoice("c1", "C", "2026-10-05", "2026-11-04");
  const before = due();
  const before30 = (await call("GET", "/api/invoices/stats")).body;
  const { runNightlyGlPostings } = await import("../../src/api/lib/nightly-gl-post.ts");
  const { moveDueDatesToTerm } = await import("../../src/api/lib/invoice-due.ts");
  const first = await runNightlyGlPostings(db, "hookka");
  assert.equal(first.dueDatesRan, true);
  assert.deepEqual(first.dueDates, { looked: 7, moved: 5 });
  assert.deepEqual(due(), { ...before, a1: "2026-07-31", "a2-part": "2026-07-31", "a6-by-hand": "2098-12-31", b1: "2026-11-30", c1: "2026-10-31" });
  assert.deepEqual(await moveDueDatesToTerm(db, "hookka"), { looked: 7, moved: 0 });
  // The Overdue card reads the same date (each is long past or far ahead by any term).
  const after = (await call("GET", "/api/invoices/stats")).body;
  assert.deepEqual([before30.success, after.success, after.overdueCount], [true, true, before30.overdueCount]);
});

test("a new term moves the customer's unpaid invoices at once; typed dates and other customers stay", async () => {
  const { call, customer, invoice, due } = office();
  customer("A", "NET30");
  customer("B", "NET30");
  invoice("a1", "A", "2026-10-05", "2026-11-30");
  invoice("a2-old", "A", "2026-10-05", "2026-11-04");
  invoice("a3-typed", "A", "2026-10-05", "2026-11-15");
  invoice("a4-paid", "A", "2026-10-05", "2026-11-30", "PAID", 10000);
  invoice("b1", "B", "2026-10-05", "2026-11-30");
  const before = due();
  const same = await call("PUT", "/api/customers/A", { phone: "03-1234567" });
  assert.equal(same.status, 200, JSON.stringify(same));
  assert.deepEqual(due(), before, "another field: nothing moves");
  const res = await call("PUT", "/api/customers/A", { creditTerms: "NET60" });
  assert.equal(res.status, 200, JSON.stringify(res));
  assert.deepEqual(due(), { ...before, a1: "2026-12-31", "a2-old": "2026-12-31" });
});

test("an invoice that gets another date is due by the term from that date", async () => {
  const { call, customer, invoice, due } = office();
  customer("A", "NET60");
  invoice("a1", "A", "2026-10-05", "2026-12-31");
  const res = await call("PUT", "/api/invoices/a1/invoice-date", { invoiceDate: "2026-11-02" });
  assert.equal(res.status, 200, JSON.stringify(res));
  assert.deepEqual(due(), { a1: "2027-01-31" });
  assert.equal((await call("GET", "/api/invoices/a1")).body.data.customerTerms, "NET60");
});
