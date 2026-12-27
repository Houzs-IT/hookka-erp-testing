// The order lists' production figures: which address to ask, and the rows by order.
export type OrderProgress = {
  orderId: string;
  status: string;
  currentDepartment: string;
  progress: number;
  quantity: number;
};
export type OrderProgressResp = { success?: boolean; data?: OrderProgress[] };

export const orderProgressUrl = (of: "sales" | "service" | "consignment") =>
  `/api/production-orders/progress?of=${of}`;

/** null until the figures are here: "not loaded" must not read as "no production order". */
export function progressByOrder(resp: OrderProgressResp | null | undefined): Record<string, OrderProgress[]> | null {
  if (!resp?.success || !resp.data) return null;
  const map: Record<string, OrderProgress[]> = {};
  for (const po of resp.data) (map[po.orderId] ??= []).push(po);
  return map;
}
