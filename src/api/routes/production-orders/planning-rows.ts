// GET /api/production-orders?…&planning=<part> for a reader whose list is not kept
// (kept-list.ts): a salesperson with own customers, or a site without the store.
import type { Context } from "hono";
import type { Env } from "../../worker";
import { filterPayload, foreignCustomerIds } from "../../lib/customer-scope";
import { packOrder, type PlanningPart } from "../../../lib/planning-list";

export async function planningRows(c: Context<Env>, orders: object[], part: PlanningPart, dept: string | null): Promise<unknown[][]> {
  // customerScopeMiddleware knows a customer by its field name, which a packed order
  // no longer has: the same filter runs here, before packing.
  const scope = await foreignCustomerIds(c);
  const rows = scope ? (filterPayload(orders, scope, false).value as object[]) : orders;
  c.set("rowsCustomerScoped", true);
  return rows.map((o) => packOrder(part, o as { jobCards: object[] }, dept));
}
