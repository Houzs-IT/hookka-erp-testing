// A create call that leaves out the one thing it hangs on says which one is missing. It used to
// answer 500, because a missing value was handed to the database as it was.
import { test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

test("creating without a worker, customer or rack says so", async () => {
  const { call } = wholeApp();
  const want = [
    ["/api/attendance", /Worker not found/, 400],
    ["/api/consignments", /Customer not found/, 400],
    ["/api/consignment-orders", /Customer not found/, 400],
    ["/api/warehouse", /Rack location not found/, 404],
  ];
  for (const [path, words, status] of want) {
    const r = await call("POST", path, {});
    assert.match(String(r.body?.error), words, `${path}: ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.status, status, path);
  }
});
