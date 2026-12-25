// Owner, 2026-12-24: Production Orders and MRP "WIP by department" are not
// approved for the live system yet; staging keeps them.
import test from "node:test";
import assert from "node:assert/strict";
import { productionOrdersOn } from "../src/lib/production-orders-switch.ts";
import { workOrdersAdmin, workOrdersWorker } from "../src/api/routes/work-orders.ts";

test("only staging and a local copy have production orders", () => {
  for (const h of ["staging.hookka-erp-testing.pages.dev", "localhost", "127.0.0.1"]) assert.equal(productionOrdersOn(h), true, h);
  // Pull request previews use the live database.
  for (const h of ["hookka-erp-testing.pages.dev", "canary-1870.hookka-erp-testing.pages.dev", "erp.example.com", "notstaging.example.com", ""]) assert.equal(productionOrdersOn(h), false, h);
});

test("the live system refuses every production order call, on the desk and on the phone", async () => {
  for (const app of [workOrdersAdmin, workOrdersWorker]) {
    for (const [method, path] of [["GET", "/"], ["POST", "/"], ["POST", "/complete"], ["POST", "/bulk"]]) {
      const res = await app.request(`https://hookka-erp-testing.pages.dev${path}`, { method });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.equal((await res.json()).code, "NOT_AVAILABLE");
    }
  }
});
