// One production line's words on the Sales Order page. "Not started" only while
// no department has finished its card, whatever the order's own status says.
import { REPAIR_DEPT_LABELS } from "./repair-scope";

type Card = { departmentCode?: string | null; status?: string | null; completedDate?: string | null };

const deptName = (code: string) => (REPAIR_DEPT_LABELS as Record<string, string>)[code] ?? code.replace(/_/g, " ");

export function progressLabel(po: { status: string; currentDepartment?: string | null; jobCards?: Card[] }): string {
  if (po.status === "ON_HOLD") return "On hold";
  if (po.status === "CANCELLED") return "Cancelled";
  const done = (po.jobCards ?? []).filter((c) => c.status === "COMPLETED" || c.status === "TRANSFERRED");
  if (done.length) {
    const last = done.reduce((a, b) => ((b.completedDate ?? "") >= (a.completedDate ?? "") ? b : a));
    return `In progress: ${deptName(last.departmentCode ?? "")} done`;
  }
  if (po.status === "PENDING") return "Not started";
  return po.currentDepartment ? `In production — ${po.currentDepartment.replace(/_/g, " ")}` : "In production";
}
