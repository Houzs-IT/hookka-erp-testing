// Stored codes (READY_TO_SHIP, FAB_SEW, BANK_TRANSFER) written for a person.
// One place for the words; a value no map knows is title-cased, never shown raw.
import { roleShort } from "./role-labels";

export const SO_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  CONFIRMED: "Confirmed",
  IN_PRODUCTION: "In Production",
  // Same words as the Delivery tabs: ready = not yet on a DO, shipped = left the warehouse.
  READY_TO_SHIP: "Pending Delivery",
  SHIPPED: "Dispatched",
  DELIVERED: "Delivered",
  INVOICED: "Invoiced",
  CLOSED: "Closed",
  ON_HOLD: "On Hold",
  CANCELLED: "Cancelled",
};

export const DO_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Pending Dispatch",
  LOADED: "Dispatched",
  IN_TRANSIT: "In Transit",
  DELIVERED: "Delivered",
  INVOICED: "Invoiced",
};

export const INVOICE_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  SENT: "Sent",
  PARTIAL_PAID: "Partial Paid",
  PAID: "Paid",
  OVERDUE: "Overdue",
  CANCELLED: "Cancelled",
};

export const PI_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  PENDING_APPROVAL: "Pending Approval",
  APPROVED: "Approved",
  CONFIRMED: "Confirmed",
  PARTIAL_PAID: "Partial Paid",
  PAID: "Paid",
  CANCELLED: "Cancelled",
};

export const JOB_CARD_STATUS_LABEL: Record<string, string> = {
  WAITING: "Waiting",
  IN_PROGRESS: "In Progress",
  PAUSED: "Paused",
  BLOCKED: "Blocked",
  COMPLETED: "Completed",
  TRANSFERRED: "Transferred",
  CANCELLED: "Cancelled",
};

export const ATTENDANCE_STATUS_LABEL: Record<string, string> = {
  PRESENT: "Present",
  ABSENT: "Absent",
  HALF_DAY: "Half Day",
  MEDICAL_LEAVE: "Medical Leave",
  ANNUAL_LEAVE: "Annual Leave",
  ON_LEAVE: "On Leave",
};

export const LEAVE_STATUS_LABEL: Record<string, string> = {
  PENDING: "Pending",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  CANCELLED: "Cancelled",
};

export const PAYMENT_METHOD_LABEL: Record<string, string> = {
  CASH: "Cash",
  CHEQUE: "Cheque",
  BANK_TRANSFER: "Bank Transfer",
  CREDIT_CARD: "Credit Card",
};

export const DEPT_LABEL: Record<string, string> = {
  FAB_CUT: "Fabric Cutting",
  FAB_SEW: "Fabric Sewing",
  WOOD_CUT: "Wood Cutting",
  FOAM: "Foam Bonding",
  FOAM_BONDING: "Foam Bonding",
  FRAMING: "Framing",
  WEBBING: "Webbing",
  UPHOLSTERY: "Upholstery",
  PACKING: "Packing",
};

export const RETURN_CONDITION_LABEL: Record<string, string> = {
  PENDING_DECISION: "Waiting for a decision",
  REPAIRABLE: "Can be repaired",
  SCRAPPED: "Thrown away",
};

const MAPS = {
  returncondition: RETURN_CONDITION_LABEL,
  so: SO_STATUS_LABEL,
  delivery: DO_STATUS_LABEL,
  invoice: INVOICE_STATUS_LABEL,
  pi: PI_STATUS_LABEL,
  jobcard: JOB_CARD_STATUS_LABEL,
  attendance: ATTENDANCE_STATUS_LABEL,
  leave: LEAVE_STATUS_LABEL,
  payment: PAYMENT_METHOD_LABEL,
  department: DEPT_LABEL,
};

export type LabelKind = keyof typeof MAPS | "role";

const ACRONYMS = new Set(["CN", "DN", "DO", "SO", "PO", "PI", "GRN", "QA", "QC", "HR", "FG", "WIP", "RM", "COA", "KIV", "OK", "NA", "ID", "OT", "BOM"]);

/** `SOME_NEW_CODE` -> `Some New Code`. Text that is already words is left alone. */
export function codeToWords(value: string): string {
  if (!/^[A-Z0-9_]+$/.test(value)) return value;
  return value
    .split("_")
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w) ? w : w[0] + w.slice(1).toLowerCase()))
    .join(" ");
}

/** The words for a stored code. Pass `null` as the kind when the screen does not know it. */
export function statusLabel(kind: LabelKind | (string & {}) | null, value: string | null | undefined): string {
  const v = (value ?? "").trim();
  if (!v) return "";
  if (kind === "role") return roleShort(v);
  const map = kind ? (MAPS as Record<string, Record<string, string>>)[kind] : undefined;
  return map?.[v.toUpperCase()] ?? codeToWords(v);
}

export const deptLabel = (code: string | null | undefined): string =>
  code ? statusLabel("department", code) : "—";

/** A document number for a person; never the database id. */
export const docNoOrDash = (no: string | null | undefined): string => no?.trim() || "—";

/** A stored record id (`box-…`, a UUID) that must never be shown as a name. */
export const isRecordId = (v: string | null | undefined): boolean =>
  /^(box-)?[0-9a-f]{8}-[0-9a-f]{4}-|^box-/i.test((v ?? "").trim());
