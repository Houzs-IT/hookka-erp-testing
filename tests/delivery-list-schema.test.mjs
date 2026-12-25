// The delivery-order LIST answer must pass the schema the sales and consignment
// lists read it with, or "Transfer to Invoice" fails before it looks at anything.
import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { rowToOrderList } from "../src/api/routes/delivery-orders/_helpers.ts";
import { DeliveryOrderSchema } from "../src/lib/schemas/delivery-order.ts";

// Same shape as DOListSchema in pages/sales and pages/consignment.
const DOListSchema = z
  .object({ success: z.boolean().optional(), data: z.array(DeliveryOrderSchema).optional() })
  .passthrough();

test("a list row with every nullable column empty parses", () => {
  const row = {
    id: "do-1", doNo: "DO-1", customerId: "c-1", customerName: "Customer",
    totalM3: 0, totalItems: 0, status: "DRAFT",
  };
  for (const k of [
    "salesOrderId", "companySO", "companySOId", "customerPOId", "customerSOId", "customerSO",
    "reference", "customerState", "hubId", "hubName", "deliveryAddress", "contactPerson",
    "contactPhone", "deliveryDate", "hookkaExpectedDD", "driverId", "driverName",
    "driverContactPerson", "driverPhone", "vehicleId", "vehicleNo", "vehicleType", "overdue",
    "dispatchedAt", "deliveredAt", "remarks", "dropPoints", "deliveryCostSen", "lorryId",
    "lorryName", "doQrCode", "fgUnitIds", "signedAt", "signedByWorkerId", "signedByWorkerName",
    "proofOfDelivery", "createdAt", "updatedAt", "deliveryIncomplete",
  ]) row[k] = null;
  const item = {
    id: "doi-1", deliveryOrderId: "do-1", productionOrderId: null, poNo: null, productCode: null,
    productName: null, sizeLabel: null, fabricCode: null, quantity: 1, itemM3: 0,
    rackingNumber: null, packingStatus: null, salesOrderNo: null,
  };
  // As it arrives over the wire.
  const body = JSON.parse(JSON.stringify({ success: true, data: [rowToOrderList(row, [item])] }));
  const parsed = DOListSchema.safeParse(body);
  assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
});
