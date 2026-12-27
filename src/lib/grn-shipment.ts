// ---------------------------------------------------------------------------
// What a goods receipt sends to PUT /api/grn/:id/arrival for its shipment
// details and its landed cost. One copy for the computer page
// (pages/procurement/grn-detail.tsx) and the phone (m/screens/procurement/
// GrnDetail.tsx). The arrival state goes along unchanged: the server then
// updates the fields only.
// ---------------------------------------------------------------------------
export const SHIPMENT_FIELDS = [
  "shipping_method", "carrier_name", "tracking_number", "container_number",
  "expected_arrival", "actual_arrival", "customs_status", "customs_clearance_date",
] as const;
export type ShipmentEdit = Record<(typeof SHIPMENT_FIELDS)[number], string>;

export function shipmentBody(arrivalState: string, e: ShipmentEdit): Record<string, unknown> {
  const body: Record<string, unknown> = { arrival_state: arrivalState };
  for (const k of SHIPMENT_FIELDS) body[k] = e[k] || null;
  return body;
}

export type LandedEdit = { shipping_cost_sen: number; customs_duty_sen: number; exchange_rate: string; currency: string };

/** Landed cost = products + shipping + duty. */
export const landedTotalSen = (productSen: number, e: Pick<LandedEdit, "shipping_cost_sen" | "customs_duty_sen">): number =>
  productSen + e.shipping_cost_sen + e.customs_duty_sen;

export function landedCostBody(arrivalState: string, productSen: number, e: LandedEdit): Record<string, unknown> {
  const rate = parseFloat(e.exchange_rate);
  return {
    arrival_state: arrivalState,
    shipping_cost_sen: e.shipping_cost_sen,
    customs_duty_sen: e.customs_duty_sen,
    currency: e.currency || null,
    ...(Number.isFinite(rate) && rate > 0 ? { exchange_rate: rate } : {}),
    landed_cost_sen: landedTotalSen(productSen, e),
  };
}
