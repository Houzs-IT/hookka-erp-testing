// Shapes of /api/work-orders and the few helpers its screens share.
// The rules behind them: docs/PRODUCTION-ORDER-MODULE.md
import { formatDateDMY } from "@/lib/utils";
import type {
  WorkOrderCreateBody, WorkOrderCreateLine, WorkOrderCreateResult, WorkOrderDetail, WorkOrderHeader, WorkOrderLineError,
  WorkOrderNeedOrder, WorkOrderNeedRow, WorkOrderStatus,
} from "@/lib/work-order-types";

export const DEPTS: [code: string, label: string][] = [
  ["FAB_CUT", "Fab Cut"], ["FAB_SEW", "Fab Sew"], ["WOOD_CUT", "Wood Cut"], ["FOAM_CUTTING", "Foam Cutting"], ["FOAM", "Foam Bonding"],
  ["FIBRE", "Fibre"], ["FRAMING", "Framing"], ["WEBBING", "Webbing"], ["UPHOLSTERY", "Upholstery"], ["PACKING", "Packing"],
];
export const deptLabel = (code: string): string => DEPTS.find(([c]) => c === code)?.[1] ?? code;

export type NeedOrder = WorkOrderNeedOrder;
export type NeedRow = WorkOrderNeedRow;
export type NeedResponse = { data?: NeedRow[]; counts?: Record<string, number>; error?: string };
export type OrderStatus = WorkOrderStatus;
export type OrderHeader = WorkOrderHeader;
export type OrderDetail = WorkOrderDetail;

export const STATUS: Record<OrderStatus, { label: string; cls: string }> = {
  OPEN: { label: "Not sent", cls: "bg-[#F0ECE9] text-[#6B7280]" },
  SENT: { label: "Sent", cls: "bg-[#E8EEF5] text-[#3E6570]" },
  IN_PROGRESS: { label: "In progress", cls: "bg-[#FAEFCB] text-[#7A5B12]" },
  DONE: { label: "Done", cls: "bg-[#EEF3E4] text-[#4F7C3A]" },
  CANCELLED: { label: "Cancelled", cls: "bg-[#FBF2F0] text-[#9A3A2D]" },
};
export const SOURCE: Record<OrderHeader["source"], string> = { MRP: "MRP", SCHEDULE: "Print Schedule", MANUAL: "Manual" };
export const dmy = (iso: string | null | undefined): string => (iso ? formatDateDMY(iso) : "");

/** Everything a production order changes. */
export const TOUCHED = ["/api/work-orders", "/api/production-orders", "/api/mrp", "/api/inventory", "/api/stock-adjustments", "/api/stock-count"];

export type CreateLine = WorkOrderCreateLine;
export type CreateInput = WorkOrderCreateBody;
export type CreateAnswer = { success?: boolean; error?: string; errors?: WorkOrderLineError[]; data?: WorkOrderCreateResult };
/** The reason of a refusal, each line's own included. */
export const whyNot = (j: CreateAnswer): string =>
  [j.error ?? "The production order was not created.", ...new Set((j.errors ?? []).map((e) => e.message))].join(" ");
export async function createOrder(input: CreateInput): Promise<CreateAnswer> {
  try {
    const res = await fetch("/api/work-orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const j = (await res.json()) as CreateAnswer;
    return res.ok && j.success ? j : { ...j, success: false, error: j.error ?? "Couldn't create the production order. Nothing was saved." };
  } catch {
    return { success: false, error: "Network problem. Try again: the same order is not created twice." };
  }
}
