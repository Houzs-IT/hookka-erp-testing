// WIP / Finished Products stock take: type what is on the shelf, see the
// difference, confirm. Every difference is posted to Stock Adjustments.
import { LoadFailed } from "@/components/load-failed";
import { useMemo, useState, type MutableRefObject } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataGrid, type Column } from "@/components/ui/data-grid";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import type { FgVariant } from "@/lib/fg-stock";
import { fgVariantColumns } from "./fg-variant-columns";
import { narrowShelf, without } from "./shelf-filter";
import { SPARE_WIP_DEPT_LABEL as DEPT } from "@/lib/spare-wip-options";
import { specialWords } from "../../lib/special-order-surcharge";

type ShelfRow = Partial<FgVariant> & { id: string; code: string; name: string; dept: string; forOrdersQty: number; deadStockQty: number | null; systemQty: number; orders: string[]; step?: number; wipType?: string };
type Row = ShelfRow & { diff: number | null };

/** One row of filter buttons with how many lines each one leaves. */
function Chips({ label, value, options, onPick }: { label: string; value: string; options: [string, string, number][]; onPick: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-[70px] text-xs font-medium text-[#6B7280]">{label}</span>
      {options.map(([v, text, n]) => (
        <button key={v} type="button" aria-pressed={value === v} onClick={() => onPick(v)} className={`rounded-full border px-2.5 py-0.5 text-xs ${value === v ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#E2DDD8] bg-white text-[#6B7280] hover:bg-[#F0ECE9]"}`}>
          {text} <span className="opacity-70">({n})</span>
        </button>
      ))}
    </div>
  );
}

export function ShelfCount({ kind, canSave, counted, setCounted, saving, setSaving, sentRef }: {
  kind: "WIP" | "FG"; canSave: boolean; counted: Record<string, string>; setCounted: (change: (c: Record<string, string>) => Record<string, string>) => void;
  saving: boolean; setSaving: (v: boolean) => void; sentRef: MutableRefObject<Record<"WIP" | "FG", { body: string; id: string } | null>>;
}) {
  const { toast } = useToast();
  const { confirm } = useConfirm();
  const navigate = useNavigate();
  const { data, loading, failure, refresh } = useCachedJson<{ data?: ShelfRow[] }>(`/api/stock-count/shelf?kind=${kind}`, 30);
  const [dept, setDept] = useState("WOOD_CUT");
  const [category, setCategory] = useState("");
  const [part, setPart] = useState("");
  const [refused, setRefused] = useState<Record<string, string>>({});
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
  const { shown, categories, parts } = narrowShelf(kind === "WIP" ? all.filter((r) => r.dept === dept) : all, category, part);
  const rows: Row[] = shown
    .map((r) => ({ ...r, diff: !counted[r.id]?.trim() || bad(r) ? null : Number(counted[r.id]) - r.systemQty }));
  const wrongRows = all.filter((r) => bad(r));
  const errors = wrongRows.length;
  const changes = all.filter((r) => counted[r.id]?.trim() && !bad(r) && Number(counted[r.id]) !== r.systemQty);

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
      { key: "category", label: "Category", width: "105px", sortable: true },
      { key: "wipType", label: "Part", width: "110px", sortable: true },
      { key: "specialOrder", label: "Special", width: "170px", sortable: true, render: (_v: unknown, r: Row) => <span className="text-sm text-[#4B5563]">{specialWords(r.specialOrder) || "—"}</span> },
      { key: "forOrdersQty", label: "Made for orders", width: "130px", align: "right" as const, sortable: true },
      { key: "deadStockQty", label: "Dead stock", width: "110px", align: "right" as const, sortable: true },
    ] : []),
    { key: "systemQty", label: "System", width: "90px", align: "right", sortable: true },
    { key: "counted", noFilter: true, label: "Counted", width: "110px", render: (_v, r) => (
      <div onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Input type="number" min="0" inputMode="numeric" aria-label={`Counted ${r.code}`} value={counted[r.id] ?? ""} disabled={saving} onChange={(e) => { const v = e.target.value; setRefused((m) => without(m, [r.id])); setCounted((c) => ({ ...c, [r.id]: v })); }} className="h-7 text-xs px-2" />
      </div>
    ) },
    { key: "diff", label: "Difference", width: "110px", align: "right", sortable: true, render: (_v, r) => r.diff === null ? "" : <b className={r.diff < 0 ? "text-[#9A3A2D]" : r.diff > 0 ? "text-[#4F7C3A]" : "text-[#6B7280]"}>{r.diff > 0 ? "+" : ""}{r.diff}</b> },
    { key: "outcome", noFilter: true, label: "What will happen", width: "340px", render: (_v, r) => <span className="text-xs">{outcome(r)}</span> },
  ];

  async function post() {
    if (!(await confirm({ title: `Adjust ${changes.length} item${changes.length === 1 ? "" : "s"}?`, message: "The stock will change to what you counted. Each difference is saved in Stock Adjustments.", confirmLabel: "Adjust stock" }))) return;
    setSaving(true);
    const lines = changes.map((r) => ({ id: r.id, counted: Number(counted[r.id]), systemQty: r.systemQty }));
    const body = JSON.stringify(lines);
    // The id belongs to these exact counts: a retry is not saved twice.
    if (sentRef.current[kind]?.body !== body) sentRef.current[kind] = { body, id: crypto.randomUUID() };
    try {
      const res = await fetch("/api/stock-count/shelf", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: sentRef.current[kind].id, kind, lines }) });
      const j = (await res.json()) as { success?: boolean; error?: string; data?: { adjusted: number; notes?: string[] }; errors?: { id: string; message: string }[] };
      if (!res.ok || !j.success) {
        const errs = j.errors ?? [];
        setRefused(Object.fromEntries(errs.map((e) => [e.id, e.message])));
        if (res.status !== 409) { toast.error(j.error ?? "Couldn't save the count. Nothing was changed."); return; }
        // Stock moved since the list was read: those lines are counted again, the others keep their number.
        setCounted((c) => without(c, errs.map((e) => e.id)));
        invalidateCachePrefix("/api/stock-count/shelf");
        refresh();
        const codes = errs.map((e) => changes.find((r) => r.id === e.id)?.code ?? "").filter(Boolean);
        toast.error(codes.length
          ? `Nothing was saved. The stock changed while you were counting: ${codes.slice(0, 3).join(", ")}${codes.length > 3 ? ` and ${codes.length - 3} more` : ""}. Count ${codes.length === 1 ? "it" : "them"} again; your other counts are kept.`
          : j.error ?? "The stock changed. Nothing was saved. Please try again.");
        return;
      }
      toast.success(`${j.data?.adjusted ?? 0} adjusted.`); for (const n of j.data?.notes ?? []) toast.warning(n);
      setCounted(() => ({}));
      for (const p of ["/api/stock-count/shelf", "/api/inventory", "/api/stock-adjustments", "/api/production-orders", "/api/delivery-orders"]) invalidateCachePrefix(p);
      refresh();
    } catch { toast.error("No answer from the server, so it may be saved already. Press Confirm again: it will not be saved twice."); } finally { setSaving(false); }
  }

  return (
    <>
      <Card><CardContent className="space-y-2 pt-4">
        {kind === "WIP" && <Chips label="Finished at" value={dept} onPick={setDept} options={depts.map((d) => [d, DEPT[d], all.filter((r) => r.dept === d).length])} />}
        <Chips label="Category" value={category} onPick={(v) => { setCategory(v); setPart(""); }} options={categories} />
        {kind === "WIP" && <Chips label="Part" value={part} onPick={setPart} options={parts} />}
      </CardContent></Card>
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
          {errors > 0 && <p className="text-xs text-[#9A3A2D]">Cannot be saved yet: {wrongRows.slice(0, 5).map((r) => r.dept ? `${r.code} (${DEPT[r.dept] ?? r.dept})` : r.code).join(", ")}{errors > 5 ? ` and ${errors - 5} more` : ""}</p>}
          {!data && !loading && failure ? <LoadFailed onRetry={refresh} /> : loading && !all.length ? <p className="text-xs text-[#6B7280]">Loading…</p> : <DataGrid columns={columns} data={rows} keyField="id" gridId={`stock-take-${kind.toLowerCase()}`} />}
        </CardContent>
      </Card>
    </>
  );
}
