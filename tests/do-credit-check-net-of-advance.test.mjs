// Owner 2026-12-04 「DO 的信用额度检查也改成一样的算法」: the DO credit check
// uses outstanding NET of unapplied receipt advances — the same figure the
// Customers page Outstanding / Available and the Debtor Aging "By debtor" show.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { netOutstandingSen } from "../src/api/lib/customer-advances.ts";

const fakeDb = (rows) => ({ prepare: () => ({ all: async () => ({ results: rows }), bind() { return this; } }) });

test("netOutstandingSen subtracts the customer's money on account", async () => {
  const db = fakeDb([
    { id: "p1", customerId: "C", amount: 5_000_000, allocations: "[]" },
    { id: "p2", customerId: "X", amount: 900_000, allocations: "[]" },
  ]);
  assert.equal(await netOutstandingSen(db, "C", 19_431_018), 14_431_018);
  assert.equal(await netOutstandingSen(db, "H", 100), 100);
});

test("single DO create (createDeliveryOrderCore) checks the net figure", () => {
  const src = readFileSync(new URL("../src/api/routes/delivery-orders/_helpers.ts", import.meta.url), "utf8");
  const i = src.indexOf("customerRow.outstandingSen = await netOutstandingSen(");
  const j = src.indexOf("customerRow.outstandingSen + projectedDoTotalSen");
  assert.ok(i > 0 && i < j, "netted before the projection");
});

test("packing-list-first (multi-DO) checks the net figure", () => {
  const src = readFileSync(new URL("../src/api/routes/delivery-orders.ts", import.meta.url), "utf8");
  assert.match(src, /outstandingSen: \(Number\(r\.outstandingSen\) \|\| 0\) - \(advByCustomer\.get\(r\.id\)\?\.sen \?\? 0\)/);
});
