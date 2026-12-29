// How far the production orders behind the order lists are: status, department,
// progress and quantity, nothing else. The lists used to download every
// production order ever made (7 MB) for these.
import type { ScopeSql } from "./customer-scope";

export const PROGRESS_KINDS = ["sales", "service", "consignment"] as const;
export type ProgressKind = (typeof PROGRESS_KINDS)[number];

export type OrderProgressRow = {
  orderId: string;
  status: string;
  currentDepartment: string;
  progress: number;
  quantity: number;
};

const FROM: Record<ProgressKind, { key: "salesOrderId" | "consignmentOrderId"; join: string; where: string }> = {
  // The list shows production figures only while an order is being made. Finished
  // orders stay out; one that moves on between two reads is still in here.
  sales: {
    key: "salesOrderId",
    join: "JOIN sales_orders so ON so.id = po.salesOrderId",
    where: "(so.isServiceOrder IS NULL OR so.isServiceOrder = FALSE) AND so.status NOT IN ('DELIVERED','INVOICED','CLOSED','CANCELLED')",
  },
  // Service orders show department and progress on every row, finished ones too.
  service: {
    key: "salesOrderId",
    join: "JOIN sales_orders so ON so.id = po.salesOrderId",
    where: "so.isServiceOrder = TRUE",
  },
  consignment: {
    key: "consignmentOrderId",
    join: "JOIN consignment_orders so ON so.id = po.consignmentOrderId",
    where: "so.status NOT IN ('DELIVERED','INVOICED','CLOSED','CANCELLED')",
  },
};

export async function loadOrderProgress(
  db: D1Database,
  orgId: string,
  kind: ProgressKind,
  scope: ScopeSql,
): Promise<OrderProgressRow[]> {
  const { key, join, where } = FROM[kind];
  const res = await db
    .prepare(
      `SELECT po.${key}, po.status, po.currentDepartment, po.progress, po.quantity
         FROM production_orders po ${join}
        WHERE po.orgId = ? AND ${where}${scope.clause ? ` AND ${scope.clause}` : ""}
        ORDER BY po.created_at DESC, po.id DESC`,
    )
    .bind(orgId, ...scope.binds)
    .all<Record<string, unknown>>();
  const snake = key === "salesOrderId" ? "sales_order_id" : "consignment_order_id";
  return (res.results ?? []).map((r) => ({
    orderId: String(r[key] ?? r[snake] ?? ""),
    status: String(r.status ?? ""),
    currentDepartment: String(r.currentDepartment ?? r.current_department ?? ""),
    progress: Number(r.progress ?? 0) || 0,
    quantity: Number(r.quantity ?? 1),
  }));
}
