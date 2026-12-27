// Production Orders: every order given to a department, and how far it is.
import { LoadFailed } from "@/components/load-failed";
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Plus, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { Input } from "@/components/ui/input";
import { PhoneFilterButton } from "@/components/ui/phone-filter-button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import { usePermissions } from "@/lib/use-permission";
import { todayYmdMY } from "@/lib/utils";
import type { WorkOrderBulkBody, WorkOrderCounts } from "@/lib/work-order-types";
import { CompletePieces } from "./CompletePieces";
import { ProductionDate } from "./ProductionDate";
import { openPaper, printOrders } from "./print";
import { DEPTS, SOURCE, STATUS, TOUCHED, dmy, type OrderDetail, type OrderHeader } from "./shared";

const LIMIT = 100, PRINT_PART = 50;
const TABS = [["open", "Open"], ["overdue", "Overdue"], ["done", "Done"], ["cancelled", "Cancelled"], ["all", "All"]] as const;

const late = (o: OrderHeader, day: string | null) => (day && day < todayYmdMY() && !["DONE", "CANCELLED"].includes(o.status) ? "font-semibold text-[#9A3A2D]" : "");

export default function ProductionOrdersPage() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const { hasPermission } = usePermissions();
  const canCreate = hasPermission("production-orders", "create"), canEdit = hasPermission("production-orders", "update");
  // The orders MRP or New has just made, ready to print together.
  const [params, setParams] = useSearchParams();
  const made = (params.get("new") ?? "").split(",").filter(Boolean);
  const [status, setStatus] = useState<string>("open");
  const [dept, setDept] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<OrderHeader[]>([]);
  const [token, setToken] = useState(0);
  const [busy, setBusy] = useState(false);
  const { data, loading, failure, refresh } = useCachedJson<{ data?: OrderHeader[]; total?: number; counts?: WorkOrderCounts; error?: string }>(`/api/work-orders?${new URLSearchParams({ status, dept, q: q.trim(), page: String(page), limit: String(LIMIT) })}`, 30);
  const rows = data?.data ?? [], total = data?.total ?? 0;
  const waiting = picked.filter((o) => !o.sentAt && !["DONE", "CANCELLED"].includes(o.status)), open = picked.filter((o) => !["DONE", "CANCELLED"].includes(o.status));

  const [due, setDue] = useState("");
  const [completing, setCompleting] = useState<OrderDetail[] | null>(null);
  const oneDept = new Set(open.map((o) => o.dept)).size === 1;

  async function details(ids: string[]): Promise<OrderDetail[]> {
    const out: OrderDetail[] = [];
    for (let i = 0; i < ids.length; i += PRINT_PART) {
      const res = await fetch("/api/work-orders/details", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: ids.slice(i, i + PRINT_PART) }) });
      const j = (await res.json()) as { data?: OrderDetail[]; error?: string };
      if (!res.ok || !j.data) throw new Error(j.error);
      out.push(...j.data);
    }
    return out;
  }
  async function startCompleting() {
    setBusy(true);
    try { setCompleting(await details(open.map((o) => o.id))); } catch { toast.error("Couldn't load the orders. Please try again."); } finally { setBusy(false); }
  }
  function changed() { for (const p of TOUCHED) invalidateCachePrefix(p); refresh(); }
  async function print(ids: string[]) {
    const w = openPaper();
    if (!w) { toast.error("The browser blocked the print window. Allow pop-ups for this site."); return; }
    try {
      printOrders(w, await details(ids));
    } catch { w.close(); toast.error("Couldn't load the papers. Please try again."); }
  }
  async function bulk(action: WorkOrderBulkBody["action"], orders: OrderHeader[]) {
    const n = `${orders.length} production order${orders.length === 1 ? "" : "s"}`;
    if (action === "cancel" && !(await confirm({ title: `Cancel ${n}?`, message: 'Unfinished pieces go back to "to make". Finished pieces stay finished.', confirmLabel: `Cancel ${n}` }))) return;
    setBusy(true);
    try {
      const res = await fetch("/api/work-orders/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ids: orders.map((o) => o.id), ...(action === "due" && { dueDate: due || null }) }) });
      const j = (await res.json()) as { data?: { done: string[]; failed: { orderNo: string; error: string }[] }; error?: string };
      if (!res.ok || !j.data) { toast.error(j.error ?? "Couldn't save. Nothing was changed."); return; }
      if (j.data.done.length) toast.success(`${j.data.done.length} ${action === "send" ? "marked sent" : action === "due" ? "got the new production date" : "cancelled"}.`);
      if (j.data.failed.length) toast.error(j.data.failed.map((f) => `${f.orderNo}: ${f.error}`).join(" "));
      setPicked([]); setToken((t) => t + 1); changed();
    } catch { toast.error("Network problem. Please check the list and try again."); } finally { setBusy(false); }
  }
  const columns: Column<OrderHeader>[] = [
    { key: "orderNo", label: "Production order", width: "140px", render: (_v, r) => <span className="text-sm font-semibold text-[#6B5C32]">{r.orderNo}</span> },
    { key: "deptName", label: "Department", width: "120px" },
    { key: "status", label: "Status", width: "110px", render: (_v, r) => <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[r.status].cls}`}>{STATUS[r.status].label}</span> },
    { key: "heldQty", label: "On hold", width: "80px", align: "right", render: (_v, r) => (r.heldQty ? <b className="text-[#7A5B12]" title="Pieces of sales orders that are on hold">{r.heldQty}</b> : "") },
    { key: "doneQty", label: "Done", width: "150px", render: (_v, r) => (
      <div className="flex items-center gap-2"><div className="h-1.5 w-16 overflow-hidden rounded-full bg-[#F0ECE9]"><div className="h-full bg-[#4F7C3A]" style={{ width: `${r.qty ? (r.doneQty / r.qty) * 100 : 0}%` }} /></div><span className="text-xs tabular-nums">{r.doneQty} / {r.qty}</span></div>
    ) },
    { key: "stockQty", label: "For stock", width: "90px", align: "right" },
    { key: "dueDate", label: "Production date", width: "140px", render: (_v, r) => <ProductionDate key={`${r.id}|${r.dueDate}`} order={r} canEdit={canEdit} onSaved={changed} className={late(r, r.dueDate)} /> },
    { key: "firstDue", label: "Expected DD", width: "100px", render: (_v, r) => <span className={late(r, r.firstDue)}>{dmy(r.firstDue)}</span> },
    { key: "print", label: "Paper", width: "90px", render: (_v, r) => (
      <button type="button" aria-label={`Print ${r.orderNo}`} onClick={(e) => { e.stopPropagation(); void print([r.id]); }} className="flex items-center gap-1 rounded-md border border-[#E2DDD8] bg-white px-2 py-1 text-xs hover:bg-[#F0ECE9]"><Printer className="h-3.5 w-3.5" />Print</button>
    ) },
    { key: "source", label: "Opened from", width: "120px", render: (_v, r) => SOURCE[r.source] },
    { key: "createdAt", label: "Created", width: "100px", render: (_v, r) => dmy(r.createdAt) },
    { key: "createdByName", label: "By", width: "140px" },
    { key: "sentAt", label: "Sent", width: "100px", render: (_v, r) => <span title={r.sentByName && `Sent by ${r.sentByName}`}>{dmy(r.sentAt)}</span> },
  ];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div><h1 className="text-xl font-bold text-[#1F1D1B]">Production Orders</h1><p className="text-xs text-[#6B7280]">What each department was told to make, for orders and for stock.</p></div>
        {canCreate && <Button size="sm" onClick={() => navigate("/production/orders/new")} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]"><Plus className="mr-1 h-4 w-4" />New production order</Button>}
      </div>
      <Card><CardContent className="space-y-3 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <div data-tabs className="contents">{TABS.map(([k, label]) => <button key={k} type="button" aria-pressed={status === k} onClick={() => { setStatus(k); setPage(1); }} className={`rounded-full border px-2.5 py-0.5 text-xs ${status === k ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#6B7280]"}`}>{label}{(k === "open" || k === "overdue") && data?.counts && ` (${data.counts[k]})`}</button>)}</div>
          <div data-phone-filters className="contents"><select aria-label="Department" value={dept} onChange={(e) => { setDept(e.target.value); setPage(1); }} className="h-8 rounded-md border border-[#E2DDD8] bg-white px-2 text-xs"><option value="">All departments</option>{DEPTS.map(([c, l]) => <option key={c} value={c}>{l}</option>)}</select></div>
          <Input aria-label="Search" placeholder="Number, WIP or sales order" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} className="h-8 w-60 max-md:w-auto max-md:min-w-0 max-md:flex-[1_1_12rem] text-xs" />
          <PhoneFilterButton />
        </div>
        {made.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-[#D5E3C4] bg-[#EEF3E4] px-3 py-2 text-sm">
            <b className="mr-1">{made.length} production orders created.</b>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void print(made)}>Print all {made.length}</Button>
            <Button size="sm" variant="ghost" onClick={() => setParams({}, { replace: true })}>Close</Button>
          </div>
        )}
        {picked.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-md bg-[#F0ECE9] px-3 py-2 text-sm">
            <b className="mr-1">{picked.length} selected</b>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void print(picked.map((o) => o.id))}>Print {picked.length}</Button>
            {canEdit && <Button size="sm" variant="outline" disabled={busy || !waiting.length} onClick={() => void bulk("send", waiting)}>Mark sent ({waiting.length})</Button>}
            {canEdit && <Button size="sm" variant="outline" disabled={busy || !open.length || !oneDept} title={open.length && !oneDept ? "Pick orders of one department" : undefined} onClick={() => void startCompleting()}>Complete ({open.length})</Button>}
            {canEdit && <span className="flex items-center gap-1"><Input type="date" aria-label="New production date" value={due} onChange={(e) => setDue(e.target.value)} className="h-8 w-36 text-xs" /><Button size="sm" variant="outline" disabled={busy || !open.length || !due} onClick={() => void bulk("due", open)}>Set production date ({open.length})</Button></span>}
            {canEdit && <Button size="sm" variant="outline" disabled={busy || !open.length} onClick={() => void bulk("cancel", open)}>Cancel ({open.length})</Button>}
          </div>
        )}
        {completing && <CompletePieces orders={completing} fill onSaved={changed} onClose={() => { setCompleting(null); setPicked([]); setToken((t) => t + 1); }} />}
        {!data && !loading && failure ? <LoadFailed onRetry={refresh} /> : data?.error ? <p className="text-sm text-[#9A3A2D]">{data.error}</p> : loading && !rows.length ? <p className="text-xs text-[#6B7280]">Loading…</p> : <DataGrid columns={columns} data={rows} keyField="id" gridId="work-orders" selectable onSelectionChange={setPicked} clearSelectionToken={token} onRowClick={(r) => navigate(`/production/orders/${r.id}`)} />}
        {total > LIMIT && (
          <div className="flex items-center justify-end gap-2 text-xs text-[#6B7280]">
            {(page - 1) * LIMIT + 1}–{Math.min(page * LIMIT, total)} of {total}
            <Button variant="outline" size="sm" disabled={page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
            <Button variant="outline" size="sm" disabled={page * LIMIT >= total} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
      </CardContent></Card>
    </div>
  );
}
