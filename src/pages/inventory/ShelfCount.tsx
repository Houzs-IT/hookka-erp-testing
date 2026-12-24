// WIP / Finished Products stock take: type what is on the shelf, see the
// difference, confirm. Every difference is posted to Stock Adjustments.
import { LoadFailed } from "@/components/load-failed";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import { useNavGuard } from "@/lib/use-nav-guard";
import type { FgVariant } from "@/lib/fg-stock";
import { fgVariantColumns } from "./fg-variant-columns";
import { SPARE_WIP_DEPT_LABEL as DEPT } from "@/lib/spare-wip-options";

type ShelfRow = Partial<FgVariant> & { id: string; code: string; name: string; dept: string; forOrdersQty: number; deadStockQty: number | null; systemQty: number; orders: string[]; step?: number };
type Row = ShelfRow & { diff: number | null };

export function ShelfCount({ kind, canSave }: { kind: "WIP" | "FG"; canSave: boolean }) {
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const navigate = useNavigate();
  const { data, loading, failure, refresh } = useCachedJson<{ data?: ShelfRow[] }>(`/api/stock-count/shelf?kind=${kind}`, 30);
  const [dept, setDept] = useState("WOOD_CUT");
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<Record<string, string>>({});
  // The id belongs to these exact counts: a retry is not saved twice.
  const sent = useRef<{ body: string; id: string } | null>(null);
  const all = useMemo(() => data?.data ?? [], [data]);
  const depts = Object.keys(DEPT);
  const bad = (r: ShelfRow) => {
    const v = counted[r.id]?.trim();
    if (!v) return "";
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) return "Whole number, 0 or more";
    if (r.step === 2 && n % 2) return "Divan is counted in pairs (1 bed = 2)";
    // The server refuses these too: an order's own step is undone on the order.
    if (n !== r.systemQty && (r.forOrdersQty < 0 || n < r.forOrdersQty)) {
      const who = r.orders.slice(0, 3).join(", ") + (r.orders.length > 3 ? ` and ${r.orders.length - 3} more` : "");
      return `${Math.max(0, r.forOrdersQty)} belong to orders${who ? ` (${who})` : ""}. Clear that step on the order first`;
    }
    return "";
  };
  const rows: Row[] = all
    .filter((r) => kind === "FG" || r.dept === dept)
    .map((r) => ({ ...r, diff: !counted[r.id]?.trim() || bad(r) ? null : Number(counted[r.id]) - r.systemQty }));
  const typed = Object.values(counted).filter((v) => v.trim()).length;
  const errors = all.filter((r) => bad(r)).length;
  const changes = all.filter((r) => counted[r.id]?.trim() && !bad(r) && Number(counted[r.id]) !== r.systemQty);
  useNavGuard(typed > 0 && !saving, "You have counted quantities that are not saved. Leave without saving?");

  const outcome = (r: Row) => {
    const wrong = bad(r) || refused[r.id];
    if (wrong) return <span className="text-[#9A3A2D]">{wrong}</span>;
    if (r.diff === null) return <span className="text-[#9CA3AF]">Not counted</span>;
    if (r.diff === 0) return <span className="text-[#4F7C3A]">Matches</span>;
    if (kind === "FG") return r.diff > 0 ? `Add ${r.diff}` : `Take off ${-r.diff}`;
    if (r.diff > 0) return `${r.diff} more go to dead stock`;
    return `Take ${-r.diff} off dead stock`;
  };
  const columns: Column<Row>[] = [
    { key: "code", label: "Item", width: "290px", sortable: true, render: (_v, r) => <span className="text-sm font-medium text-[#1F1D1B]">{r.code}{kind === "FG" && <span className="ml-2 text-xs font-normal text-[#6B7280]">{r.productName}</span>}</span> },
    ...(kind === "FG" ? fgVariantColumns<Row>() : []),
    ...(kind === "WIP" ? [
      { key: "forOrdersQty", label: "Made for orders", width: "130px", align: "right" as const, sortable: true },
      { key: "deadStockQty", label: "Dead stock", width: "110px", align: "right" as const, sortable: true },
    ] : []),
    { key: "systemQty", label: "System", width: "90px", align: "right", sortable: true },
    { key: "counted", label: "Counted", width: "110px", render: (_v, r) => (
      <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Input type="number" min="0" inputMode="numeric" aria-label={`Counted ${r.code}`} value={counted[r.id] ?? ""} disabled={saving} onChange={(e) => { setRefused({}); setCounted((c) => ({ ...c, [r.id]: e.target.value })); }} className="h-7 text-xs px-2" />
      </div>
    ) },
    { key: "diff", label: "Difference", width: "110px", align: "right", sortable: true, render: (_v, r) => r.diff === null ? "" : <b className={r.diff < 0 ? "text-[#9A3A2D]" : r.diff > 0 ? "text-[#4F7C3A]" : "text-[#6B7280]"}>{r.diff > 0 ? "+" : ""}{r.diff}</b> },
    { key: "outcome", label: "What will happen", width: "340px", render: (_v, r) => <span className="text-xs">{outcome(r)}</span> },
  ];

  async function post() {
    if (!(await confirm({ title: `Adjust ${changes.length} item${changes.length === 1 ? "" : "s"}?`, message: "The stock will change to what you counted. Each difference is saved in Stock Adjustments.", confirmLabel: "Adjust stock" }))) return;
    setSaving(true);
    const lines = changes.map((r) => ({ id: r.id, counted: Number(counted[r.id]), systemQty: r.systemQty }));
    const body = JSON.stringify(lines);
    if (sent.current?.body !== body) sent.current = { body, id: crypto.randomUUID() };
    try {
      const res = await fetch("/api/stock-count/shelf", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: sent.current.id, kind, lines }) });
      const j = (await res.json()) as { success?: boolean; error?: string; data?: { adjusted: number; notes?: string[] }; errors?: { id: string; message: string }[] };
      if (!res.ok || !j.success) { setRefused(Object.fromEntries((j.errors ?? []).map((e) => [e.id, e.message]))); toast.error(j.error ?? "Couldn't save the count. Nothing was changed."); return; }
      toast.success(`${j.data?.adjusted ?? 0} adjusted.`); for (const n of j.data?.notes ?? []) toast.warning(n);
      setCounted({});
      for (const p of ["/api/stock-count/shelf", "/api/inventory", "/api/stock-adjustments", "/api/production-orders", "/api/delivery-orders"]) invalidateCachePrefix(p);
      refresh();
    } catch { toast.error("Network problem. Nothing was changed; please try again."); } finally { setSaving(false); }
  }

  return (
    <>
      {kind === "WIP" && (
        <Card><CardContent className="pt-4 flex flex-wrap items-center gap-2">
          <span className="text-xs font-medium text-[#6B7280] mr-1">Finished at</span>
          {depts.map((d) => (
            <button key={d} type="button" aria-pressed={dept === d} onClick={() => setDept(d)} className={`rounded-full border px-2.5 py-0.5 text-xs ${dept === d ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#6B7280] hover:bg-[#F0ECE9]"}`}>
              {DEPT[d]} <span className="opacity-70">({all.filter((r) => r.dept === d).length})</span>
            </button>
          ))}
        </CardContent></Card>
      )}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <CardTitle>{kind === "WIP" ? `${DEPT[dept]} done, not yet used (${rows.length})` : `Finished Products (${rows.length})`}</CardTitle>
            <div className="flex items-center gap-2">
              {kind === "WIP" && <Button variant="outline" size="sm" onClick={() => navigate("/inventory/adjustments")}>Found something not listed</Button>}
              {canSave && <Button size="sm" disabled={saving || !changes.length || errors > 0} onClick={() => void post()} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]">{saving ? "Saving…" : `Confirm and adjust (${changes.length})`}</Button>}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-xs text-[#6B7280]">Type what is on the shelf; 0 when there is none. A blank means not counted.</p>
          {!data && !loading && failure ? <LoadFailed onRetry={refresh} /> : loading && !all.length ? <p className="text-xs text-[#6B7280]">Loading…</p> : <DataGrid columns={columns} data={rows} keyField="id" gridId={`stock-take-${kind.toLowerCase()}`} />}
        </CardContent>
      </Card>
    </>
  );
}
