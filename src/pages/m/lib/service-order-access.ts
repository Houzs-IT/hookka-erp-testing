/** Same rule as the server (src/api/lib/service-order-access.ts): which buttons an SV order shows. */
export function canUseServiceOrders(hasPermission: (resource: string, action: string) => boolean, action: string): boolean {
  return (
    hasPermission("sales-orders", action) ||
    (hasPermission("service-orders", action) && hasPermission("product-pricing", "read"))
  );
}
