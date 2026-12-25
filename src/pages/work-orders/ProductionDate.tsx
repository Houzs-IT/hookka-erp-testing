// The day a production order is to be made, changed where it is shown: in the
// list and on the order itself. Saved when the field is left.
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { dmy, type OrderHeader } from "./shared";

export function ProductionDate({ order, canEdit, onSaved, className = "" }: { order: OrderHeader; canEdit: boolean; onSaved: () => void; className?: string }) {
  const { toast } = useToast();
  const [typed, setTyped] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!canEdit || order.status === "DONE" || order.status === "CANCELLED") return <span className={className}>{dmy(order.dueDate)}</span>;
  async function save() {
    const next = typed;
    if (next === null || next === (order.dueDate ?? "")) { setTyped(null); return; }
    setSaving(true);
    try {
      const res = await fetch("/api/work-orders/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "due", ids: [order.id], dueDate: next || null }) });
      const j = (await res.json()) as { data?: { done: string[]; failed: { error: string }[] }; error?: string };
      if (!res.ok || !j.data?.done.length) { toast.error(j.data?.failed[0]?.error ?? j.error ?? "Couldn't save the date."); setTyped(null); return; }
      toast.success(next ? `${order.orderNo}: production date ${dmy(next)}.` : `${order.orderNo}: production date removed.`);
      onSaved();
    } catch { toast.error("Network problem. The date was not saved."); setTyped(null); } finally { setSaving(false); }
  }
  return (
    <input type="date" aria-label={`Production date of ${order.orderNo}`} value={typed ?? order.dueDate ?? ""} disabled={saving}
      onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onChange={(e) => setTyped(e.target.value)} onBlur={() => void save()}
      className={`h-7 w-[124px] rounded-md border border-[#E2DDD8] bg-white px-1.5 text-xs ${className}`} />
  );
}
