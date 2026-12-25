// An order edit that changes what is made is refused while its pieces are on a
// production order (409 ON_PRODUCTION_ORDER). This asks, takes exactly those
// pieces off, and says whether to save again.
import { useCallback } from "react";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { invalidateCachePrefix } from "@/lib/cached-fetch";
import type { WorkOrderHeld, WorkOrderReduceBody } from "@/lib/work-order-types";
import { TOUCHED } from "./shared";

/** `body` is the text of the refused save. */
export function useReleaseHeld(): (body: string) => Promise<"retry" | "stop" | "other"> {
  const { confirm } = useConfirm();
  const { toast } = useToast();
  return useCallback(async (body) => {
    let j: { code?: string; error?: string; held?: WorkOrderHeld[] };
    try { j = JSON.parse(body) as typeof j; } catch { return "other"; }
    if (j.code !== "ON_PRODUCTION_ORDER" || !j.held?.length) return "other";
    const numbers = j.held.map((h) => h.orderNo).join(", "), n = j.held.reduce((s, h) => s + h.jobCardIds.length, 0);
    const go = await confirm({
      title: `Take ${n} piece${n === 1 ? "" : "s"} off ${numbers}?`,
      message: "This order is already with production. Only its own pieces are taken off; the rest of the production order goes on. Then your changes are saved. Tell the department and print the production order again.",
      confirmLabel: "Take off and save",
    });
    if (!go) return "stop";
    for (const h of j.held) {
      const send: WorkOrderReduceBody = { jobCardIds: h.jobCardIds };
      try {
        const res = await fetch(`/api/work-orders/${encodeURIComponent(h.id)}/reduce`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(send) });
        const r = (await res.json()) as { success?: boolean; error?: string };
        if (!res.ok || !r.success) { toast.error(`${h.orderNo}: ${r.error ?? "the pieces could not be taken off."} Your changes are not saved.`); return "stop"; }
      } catch { toast.error("Network problem. Your changes are not saved."); return "stop"; }
    }
    for (const p of TOUCHED) invalidateCachePrefix(p);
    return "retry";
  }, [confirm, toast]);
}
