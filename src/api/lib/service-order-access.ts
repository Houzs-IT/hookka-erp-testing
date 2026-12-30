import type { Context } from "hono";
import type { Env } from "../worker";
import { freshReads } from "./db-reads";
import { hasPermission } from "./rbac";

// A service order is a sales_orders row with is_service_order = TRUE, served by the
// sales order routes. `sales-orders` opens both kinds. These two are asked after that
// check said no, and let `service-orders` open the service ones only (HK-0230).

/** The rows carry selling prices, so a role without `product-pricing` (R&D) stays refused. */
export async function mayUseServiceOrders(c: Context<Env>, action: string): Promise<boolean> {
  return (await hasPermission(c, "service-orders", action)) && (await hasPermission(c, "product-pricing", "read"));
}

/** For one saved order: its own row says which kind it is. An unknown id is refused like a normal order. */
export async function mayUseServiceOrder(c: Context<Env>, idOrNumber: string, action: string): Promise<boolean> {
  if (!(await mayUseServiceOrders(c, action))) return false;
  const { results } = await freshReads(c.var.DB)
    .prepare("SELECT is_service_order FROM sales_orders WHERE id = ? OR company_so_id = ?")
    .bind(idOrNumber, idOrNumber)
    .all<{ isServiceOrder?: boolean; is_service_order?: boolean }>();
  const rows = results ?? [];
  return rows.length > 0 && rows.every((r) => (r.isServiceOrder ?? r.is_service_order) === true);
}
