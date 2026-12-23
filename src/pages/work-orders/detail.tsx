import { Fragment, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ChevronDown, ChevronRight, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { RecordLoadError } from "@/components/ui/record-load-error";
import { invalidateCachePrefix, isUnknownOutcome, useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { openPaper, printOrders } from "./print";
import { SOURCE, STATUS, TOUCHED, dmy, type OrderDetail } from "./shared";

const FINISHED = ["COMPLETED", "TRANSFERRED"];
const th = "px-2 py-2 text-left text-xs font-medium text-[#6B7280]", td = "px-2 py-1.5 text-sm", num = "text-right tabular-nums";

export default function ProductionOrderDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const canEdit = usePermissions().hasPermission("production-orders", "update");
  const { data, loading, failure, refresh } = useCachedJson<{ data?: OrderDetail; error?: string }>(`/api/work-orders/${encodeURIComponent(id)}`, 15);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const o = data?.data;
  if (!o && !loading && failure && isUnknownOutcome(failure))
    return <RecordLoadError subject="production order" failure={failure} onRetry={refresh} backTo="/production/orders" backLabel="Back to Production Orders" />;
  if (!o) return <p className="p-4 text-sm text-[#6B7280]">{loading ? "Loading…" : data?.error ?? "Production order not found."}</p>;
  const live = o.status !== "DONE" && o.status !== "CANCELLED";
  const short = o.materials.filter((m) => m.short > 0);

  async function act(action: "send" | "cancel", done: string) {
    setBusy(true);
    try {
      const res = await fetch(`/api/work-orders/${encodeURIComponent(id)}/${action}`, { method: "POST" });
      const j = (await res.json()) as { success?: boolean; error?: string };
      if (!res.ok || !j.success) { toast.error(j.error ?? "Couldn't save. Nothing was changed."); return; }
      toast.success(done);
      for (const p of TOUCHED) invalidateCachePrefix(p);
      refresh();
    } catch { toast.error("Network problem. Please check the order and try again."); } finally { setBusy(false); }
  }
  async function cancel() {
    if (await confirm({ title: `Cancel ${o!.orderNo}?`, message: `The ${o!.qty - o!.doneQty} unfinished pieces go back to "to make". Finished pieces stay finished.`, confirmLabel: "Cancel production order" })) await act("cancel", `${o!.orderNo} cancelled.`);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" aria-label="Back" onClick={() => navigate("/production/orders")}><ArrowLeft className="h-4 w-4" /></Button>
        <div className="mr-auto">
          <h1 className="flex items-center gap-2 text-xl font-bold text-[#1F1D1B]">{o.orderNo}<span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[o.status].cls}`}>{STATUS[o.status].label}</span></h1>
          <p className="text-xs text-[#6B7280]">{o.deptName} · {o.doneQty} of {o.qty} done · opened from {SOURCE[o.source]} on {dmy(o.createdAt)} by {o.createdByName}{o.sentAt ? ` · sent ${dmy(o.sentAt)}` : ""}</p>
        </div>
        {canEdit && live && <Button variant="outline" size="sm" disabled={busy} onClick={() => void cancel()}>Cancel order</Button>}
        {canEdit && live && !o.sentAt && <Button variant="outline" size="sm" disabled={busy} onClick={() => void act("send", `${o.orderNo} marked sent.`)}>Mark sent</Button>}
        <Button size="sm" onClick={() => { const w = openPaper(); if (w) printOrders(w, [o]); else toast.error("The browser blocked the print window. Allow pop-ups for this site."); }} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]"><Printer className="mr-1 h-4 w-4" />Print</Button>
      </div>
      {live && short.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#E8D9A8] bg-[#FAEFCB] px-3 py-2 text-sm text-[#7A5B12]">
          {short.length} raw material{short.length === 1 ? " is" : "s are"} short for this order.
          <Button variant="outline" size="sm" onClick={() => navigate("/planning/mrp")}>Open MRP to Proceed PO</Button>
        </div>
      )}
      <Card>
        <CardHeader className="pb-2"><CardTitle>Pieces</CardTitle></CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full min-w-[640px]">
            <thead><tr><th className={th}>#</th><th className={th}>WIP</th><th className={`${th} text-right`}>Make</th><th className={`${th} text-right`}>Done</th><th className={`${th} text-right`}>For orders</th><th className={`${th} text-right`}>For stock</th></tr></thead>
            <tbody>
              {o.lines.map((l) => (
                <Fragment key={l.lineNo}>
                  <tr className="border-t border-[#F0ECE8]">
                    <td className={td}>{l.lineNo}</td>
                    <td className={td}><button type="button" aria-expanded={open === l.lineNo} onClick={() => setOpen(open === l.lineNo ? null : l.lineNo)} className="flex items-center gap-1 text-left font-medium">{open === l.lineNo ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}{l.wipCode}{l.fabricCode && <span className="font-normal text-[#6B7280]">{l.fabricCode}</span>}</button></td>
                    <td className={`${td} ${num} font-semibold`}>{l.qty}</td><td className={`${td} ${num}`}>{l.doneQty}</td><td className={`${td} ${num}`}>{l.forOrdersQty}</td><td className={`${td} ${num}`}>{l.stockQty}</td>
                  </tr>
                  {open === l.lineNo && l.cards.map((c) => (
                    <tr key={c.jobCardId} className="bg-[#FAF9F7] text-xs text-[#6B7280]">
                      <td /><td className="px-2 py-1 pl-8" colSpan={2}><b className="text-[#1F1D1B]">{c.isStock ? "For stock" : c.poNo}</b> {c.isStock ? c.poNo : c.customer}</td>
                      <td className="px-2 py-1" colSpan={3}>{FINISHED.includes(c.status) ? `Done ${dmy(c.completedDate)}${c.workerName ? ` by ${c.workerName}` : ""}` : c.due ? `Due ${dmy(c.due)}` : "To make"}</td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2"><CardTitle>Raw materials</CardTitle></CardHeader>
        <CardContent className="overflow-x-auto">
          {o.materialsError ? <p className="text-sm text-[#9A3A2D]">{o.materialsError}</p> : o.materials.length === 0 ? <p className="text-sm text-[#6B7280]">No raw material is left to use for these pieces, or their BOM lists none for this department.</p> : (
            <table className="w-full min-w-[640px]">
              <thead><tr><th className={th}>Material</th><th className={`${th} text-right`}>Needed</th><th className={`${th} text-right`}>In stock</th><th className={`${th} text-right`}>On purchase order</th><th className={`${th} text-right`}>Short</th></tr></thead>
              <tbody>{o.materials.map((m) => (
                <tr key={m.code} className="border-t border-[#F0ECE8]"><td className={td}><b className="font-medium">{m.code}</b> <span className="text-[#6B7280]">{m.description}</span></td>{[m.needed, m.stock, m.onPurchaseOrder].map((n, i) => <td key={i} className={`${td} ${num}`}>{Math.round(n * 100) / 100} {i === 0 && m.uom}</td>)}<td className={`${td} ${num} ${m.short > 0 ? "font-semibold text-[#9A3A2D]" : ""}`}>{Math.round(m.short * 100) / 100}</td></tr>
              ))}</tbody>
            </table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
