// Owner 2026-12-04: the Customers list Outstanding / Available must use the
// Debtor Aging "By debtor" rule — invoice outstanding MINUS receipt money still
// held on account. Carress showed RM 194,310.18 on Customers vs RM 144,310.18
// on the Aging because of one un-allocated RM 50,000 receipt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadUnappliedCustomerAdvancesUntimed } from "../src/api/lib/customer-advances.ts";

const fakeDb = (rows) => ({
  prepare: () => ({ all: async () => ({ results: rows }), bind() { return this; } }),
});

test("unapplied advance = receipt amount minus its allocations, per customer", async () => {
  const m = await loadUnappliedCustomerAdvancesUntimed(fakeDb([
    { id: "p1", customerId: "C", customerName: "Carress", amount: 5_000_000, allocations: "[]", receiptNumber: "R1", date: "2026-11-30" },
    { id: "p2", customerId: "C", customerName: "Carress", amount: 1_000_000, allocations: JSON.stringify([{ amount: 1_000_000 }]), receiptNumber: "R2", date: "2026-11-01" },
    { id: "p3", customerId: "H", customerName: "Houzs", amount: 300_000, allocations: JSON.stringify([{ amount: 100_000 }]), receiptNumber: "R3", date: "2026-11-02" },
  ]), "org");
  assert.equal(m.get("C").sen, 5_000_000);
  assert.equal(m.get("H").sen, 200_000);
});

test("Customers GET list + detail net the advance off outstandingSen", () => {
  const src = readFileSync(new URL("../src/api/routes/customers.ts", import.meta.url), "utf8");
  assert.match(src, /outstandingSen: \(Number\(r\.outstandingSen\) \|\| 0\) - a/);
  assert.match(src, /q \? base : await withNetOutstanding\(c\.var\.DB, orgId, base\)/);
  // The detail row is bank-masked first (HK-04 review, 2026-12-16), then netted.
  assert.match(src, /await withNetOutstanding\(c\.var\.DB, getOrgId\(c\), \[\s*withoutCustomerBankUnless\(showBank, rowToCustomer\(cust/);
});

test("Aging and Customers share ONE advance loader", () => {
  const acc = readFileSync(new URL("../src/api/routes/accounting.ts", import.meta.url), "utf8");
  assert.match(acc, /from "\.\.\/lib\/customer-advances"/);
  assert.doesNotMatch(acc, /async function loadUnappliedCustomerAdvancesUntimed/);
});
