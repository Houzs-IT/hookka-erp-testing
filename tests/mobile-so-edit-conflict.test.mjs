// mobile-so-edit-conflict.test.mjs — BUG-2026-12-01-645.
// Desktop's SO edit sends `expectedUpdatedAt`, so the server refuses (409) a save
// made on a copy someone else has since changed. Mobile's two edit paths did not,
// so the last save silently won and the first person's changes were lost.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { soEditBody, soExpectedUpdatedAt } from "../src/pages/m/lib/so-edit.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const header = {
  customerId: "c1", customerPOId: "", customerSOId: "", reference: "", companySODate: "2026-12-01",
  customerDeliveryDate: "", hookkaExpectedDD: "", notes: "",
};

test("the edit body carries the version the order was opened at", () => {
  assert.equal(soExpectedUpdatedAt({ updatedAt: "2026-12-01T03:00:00.000Z" }), "2026-12-01T03:00:00.000Z");
  assert.equal(soExpectedUpdatedAt({ updated_at: "2026-12-01T03:00:00.000Z" }), "2026-12-01T03:00:00.000Z");
  assert.equal(soExpectedUpdatedAt({}), "");
  assert.equal(soExpectedUpdatedAt(null), "");
  assert.equal(soEditBody(header, [], null, "2026-12-01T03:00:00.000Z").expectedUpdatedAt, "2026-12-01T03:00:00.000Z");
  // No version known → no field, so the server skips the check rather than refusing.
  assert.ok(!("expectedUpdatedAt" in soEditBody(header, [], null, "")));
});

test("both mobile edit paths send it, as desktop does", () => {
  assert.match(read("src/pages/m/screens/so/SoEditSheet.tsx"), /soEditBody\(header, items, overrideToken, soExpectedUpdatedAt\(doc\)\)/);
  assert.match(read("src/pages/m/config/forms.ts"), /expectedUpdatedAt: soExpectedUpdatedAt\(doc\)/);
  assert.match(read("src/pages/sales/edit.tsx"), /expectedUpdatedAt: order\.updatedAt/);
  // The server check this relies on.
  assert.match(read("src/api/routes/sales-orders.ts"), /editConflictMessage\(existing[^)]*body\?\.expectedUpdatedAt, "sales order"\)/);
});
