// /production/<pord-id> used to render an empty page: the PO detail route was
// deleted but links still point there. The redirect must land on the owning order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { poOwnerPath } from "../src/pages/production/po-owner-path.ts";

test("PO link opens the owning sales order, else consignment, else /production", () => {
  assert.equal(poOwnerPath({ salesOrderId: "so-baaa5e01", consignmentOrderId: "" }), "/sales/so-baaa5e01");
  assert.equal(poOwnerPath({ salesOrderId: "", consignmentOrderId: "co-72dcea0a" }), "/consignment/co-72dcea0a");
  assert.equal(poOwnerPath({ salesOrderId: null, consignmentOrderId: null }), "/production");
  assert.equal(poOwnerPath(null), "/production");
});
