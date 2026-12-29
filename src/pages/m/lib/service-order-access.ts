import { CONSIGNMENT_ORDERS_READ } from "../../../api/lib/read-gates";

/** Same rule as the server (src/api/lib/service-order-access.ts): which buttons an SV order shows. */
export function canUseServiceOrders(hasPermission: (resource: string, action: string) => boolean, action: string): boolean {
  return (
    hasPermission("sales-orders", action) ||
    (hasPermission("service-orders", action) && hasPermission("product-pricing", "read"))
  );
}

/** Which orders "Copy from SO/CO" may offer: the same reads the server asks for. */
export function copySourceTypes(hasPermission: (resource: string, action: string) => boolean): ("SO" | "CO")[] {
  return [
    ...(hasPermission("sales-orders", "read") ? (["SO"] as const) : []),
    ...(CONSIGNMENT_ORDERS_READ.some((r) => hasPermission(r, "read")) ? (["CO"] as const) : []),
  ];
}
