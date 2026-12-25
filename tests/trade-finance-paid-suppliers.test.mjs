// The trade finance block reads the paid suppliers' names in one query, not one
// per draw. Names only: no amount goes through here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadPaidSuppliers } from "../src/api/lib/trade-finance.ts";

function fakeDb(rows, { fail = false } = {}) {
  const calls = [];
  return {
    calls,
    prepare() {
      return {
        bind(...a) {
          calls.push(a);
          return {
            async all() {
              if (fail) throw new Error("boom");
              return { results: rows.filter((r) => a.includes(r.paymentNo ?? r.payment_no)) };
            },
          };
        },
      };
    },
  };
}

test("three payments are one query and each keeps its own name", async () => {
  const db = fakeDb([
    { paymentNo: "P1", supplierName: "A" },
    { paymentNo: "P2", supplierName: "B" },
  ]);
  const names = await loadPaidSuppliers(db, ["P1", "P2", "P3"]);
  assert.equal(db.calls.length, 1);
  assert.deepEqual([...names], [["P1", "A"], ["P2", "B"]]);
});

test("201 numbers are two queries, a repeated number is asked once", async () => {
  const db = fakeDb([]);
  await loadPaidSuppliers(db, Array.from({ length: 201 }, (_, i) => `P${i}`));
  assert.equal(db.calls.length, 2);
  const one = fakeDb([]);
  await loadPaidSuppliers(one, ["P1", "P1"]);
  assert.deepEqual(one.calls, [["P1"]]);
});

test("two suppliers on one payment are joined, blanks dropped, snake_case read", async () => {
  const db = fakeDb([
    { payment_no: "P1", supplier_name: "A" },
    { payment_no: "P1", supplier_name: "B" },
    { payment_no: "P1", supplier_name: " " },
    { payment_no: "P2", supplier_name: null },
  ]);
  assert.deepEqual([...(await loadPaidSuppliers(db, ["P1", "P2"]))], [["P1", "A, B"]]);
});

test("a failed read leaves the names blank; no numbers, no query", async () => {
  assert.equal((await loadPaidSuppliers(fakeDb([], { fail: true }), ["P1"])).size, 0);
  const db = fakeDb([]);
  await loadPaidSuppliers(db, []);
  assert.equal(db.calls.length, 0);
});

test("the /trade-finance handler no longer asks once per draw", () => {
  const src = readFileSync(new URL("../src/api/routes/accounting.ts", import.meta.url), "utf8");
  const a = src.indexOf('app.get("/trade-finance"');
  assert.ok(a > 0);
  const handler = src.slice(a, src.indexOf("\napp.", a + 10));
  assert.doesNotMatch(handler, /WHERE paymentNo = \?/);
});
