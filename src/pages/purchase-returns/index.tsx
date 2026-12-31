// ---------------------------------------------------------------------------
// Purchase Returns — supplier-side returns list + create-from-PI (owner
// 2026-07-30). Slice 1: create a Purchase Return from a Purchase Invoice (pick
// lines, qty, editable return cost, reason) and list them. No stock / AP
// movement yet — that is slices 2 (inventory reversal) + 3 (supplier Debit
// Note), each owner-verified. See docs/plans/2026-07-30-purchase-return.md.
// ---------------------------------------------------------------------------
import { InfoNote } from "@/components/ui/info-note";
import { serverWords } from "@/lib/humanize-error";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, X, Undo2, Trash2 } from "lucide-react";
import { moneyFieldToSen, firstMoneyFieldError } from "@/lib/money-field";
import { useIdempotencyKey } from "@/lib/idempotency-key";
import { responseErrorMessage } from "@/lib/response-error";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { useDiscardGuard } from "@/lib/use-discard-guard";
import { useNavGuard } from "@/lib/use-nav-guard";
import { isPiLive } from "@/lib/purchase-edit-rules";
import { MaterialPicker, type MaterialOption } from "@/components/material-picker";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { statusLabel } from "@/lib/status-labels";

// Rows come back camelCase (the pg driver camelizes columns; BUG-CLASSES C23).
type PurchaseReturn = {
  id: string;
  returnNo: string;
  piNo: string | null;
  purchaseInvoiceId?: string | null;
  grnNo?: string | null;
  grnId?: string | null;
  supplierName: string | null;
  status: string | null;
  resolution: string | null;
  reason: string | null;
  createdAt: string | null;
};

type PIOption = { id: string; piNo: string; supplierInvoiceNo: string; supplierName: string; status?: string; paidAmountSen?: number };

type SourceLine = {
  purchaseInvoiceItemId?: string;
  materialCode: string | null;
  materialName: string;
  supplierSku: string | null;
  grnItemId: string | null;
  quantity: number;
  unitCostSen: number;
};

// A picked return line = a source line + the operator's return qty / cost / on flag.
type PickLine = SourceLine & { on: boolean; retQty: string; retCostRM: string; problem: string };

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url);
    const j = (await r.json()) as { success?: boolean; data?: T };
    return j.success ? (j.data ?? null) : null;
  } catch {
    return null;
  }
}

// An empty hand-typed line for a no-invoice return (ticked; nothing to pick from).
const blankLine = (): PickLine => ({ materialCode: null, materialName: "", supplierSku: null, grnItemId: null, quantity: 0, unitCostSen: 0, on: true, retQty: "", retCostRM: "", problem: "" });

export default function PurchaseReturnsPage() {
  const { confirm } = useConfirm();
  const [rows, setRows] = useState<PurchaseReturn[]>([]);
  const [loaded, setLoaded] = useState(false);
  // ?pi=<id> / ?grn=<id> (from the "Create Purchase Return" button on a PI or a
  // goods receipt) preselects that source and opens the New dialog straight away.
  const { initialPiId, initialGrnId } = useMemo(() => {
    if (typeof window === "undefined") return { initialPiId: "", initialGrnId: "" };
    const q = new URLSearchParams(window.location.search);
    return { initialPiId: q.get("pi") ?? "", initialGrnId: q.get("grn") ?? "" };
  }, []);
  const [showNew, setShowNew] = useState(!!initialPiId || !!initialGrnId);

  const reload = useCallback(async () => {
    const data = await getJson<PurchaseReturn[]>("/api/purchase-returns");
    setRows(data ?? []);
    setLoaded(true);
  }, []);

  /* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
  useEffect(() => { void reload(); }, []);
  /* eslint-enable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */

  const del = async (id: string) => {
    if (!(await confirm({ title: "Delete purchase return", danger: true, confirmLabel: "Delete", message: "Delete this OPEN purchase return?" }))) return;
    const res = await fetch(`/api/purchase-returns/${id}`, { method: "DELETE" });
    if (!res.ok) { window.alert(await responseErrorMessage(res, "Delete failed")); return; }
    await reload();
  };

  const confirmStock = async (r: PurchaseReturn) => {
    if (!(await confirm({ title: "Confirm purchase return", danger: true, confirmLabel: "Remove from stock", message: `Confirm ${r.returnNo} and REMOVE the returned goods from stock?\n\nThis reverses inventory (FIFO). The supplier Debit Note is the next step.` }))) return;
    const res = await fetch(`/api/purchase-returns/${r.id}/confirm`, { method: "POST" });
    const j = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { stockNote?: string } };
    if (!res.ok || !j.success) { window.alert(serverWords(j.error, res.status, "Confirm failed")); return; }
    if (j.data?.stockNote) window.alert(j.data.stockNote);
    await reload();
  };

  const issueDn = async (r: PurchaseReturn) => {
    if (!(await confirm({ title: "Issue Debit Note", danger: true, confirmLabel: "Issue Debit Note", message: `Issue the supplier Debit Note for ${r.returnNo}?\n\nThis reduces our Accounts Payable to the supplier AND posts a balanced GL journal. Verify the books after.` }))) return;
    const res = await fetch(`/api/purchase-returns/${r.id}/issue-dn`, { method: "POST" });
    const j = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { noteNumber?: string } };
    if (!res.ok || !j.success) { window.alert(serverWords(j.error, res.status, "Issue failed")); return; }
    window.alert(`Debit Note ${j.data?.noteNumber ?? ""} issued.`);
    await reload();
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold text-[#1F1D1B] tracking-tight flex items-center gap-2">
              <Undo2 className="w-6 h-6 text-[#6B5C32]" /> Purchase Returns
            </h1>
            <InfoNote label="What a purchase return is">Return goods to a supplier from a Purchase Invoice, a goods receipt, or an old document that is not in the ERP.</InfoNote>
          </div>
        </div>
        <button onClick={() => setShowNew(true)} className="h-10 px-4 rounded-lg bg-[#1F1D1B] text-white text-sm font-medium hover:bg-[#3a3633] flex items-center gap-2">
          <Plus className="w-4 h-4" /> New Purchase Return
        </button>
      </div>

      <div className="rounded-xl border border-[#E2DDD8] bg-white overflow-hidden">
        <table className="min-w-full text-sm">
          <thead className="bg-[#FAF9F7] border-b border-[#E2DDD8]">
            <tr>
              {["Return No", "PI", "Supplier", "Resolution", "Status", "Reason", ""].map((h) => (
                <th key={h} className="px-4 py-2.5 text-left text-[11px] font-semibold text-[#6B7280] uppercase tracking-wide">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F0ECE9]">
            {loaded && rows.length === 0 && (
              <tr><td colSpan={7} className="px-4 py-10 text-center text-sm text-[#9CA3AF]">No purchase returns yet.</td></tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className="hover:bg-[#FAF9F7]">
                <td className="px-4 py-2.5 font-mono font-medium text-[#1F1D1B]">{r.returnNo}</td>
                <td className="px-4 py-2.5 text-[#6B7280]">{r.piNo || "—"}{!r.purchaseInvoiceId && !r.grnId ? <span className="ml-1 text-[11px] text-[#9CA3AF]">(not in ERP)</span> : null}</td>
                <td className="px-4 py-2.5 text-[#1F1D1B]">{r.supplierName || "—"}</td>
                <td className="px-4 py-2.5"><span className="text-xs px-2 py-0.5 rounded-full bg-[#F0ECE9] text-[#6B5C32]">{r.resolution === "CREDIT_NEXT_PI" ? "Credit next PI" : "Refund"}</span></td>
                <td className="px-4 py-2.5">
                  {(() => {
                    const st = r.status ?? "OPEN";
                    const label = st === "DN_ISSUED" ? "Debit Note issued" : st === "STOCK_OUT" ? "Stock removed" : st;
                    const cls = st === "DN_ISSUED" ? "bg-[#F1E6F0] text-[#6B4A6D]" : st === "STOCK_OUT" ? "bg-[#E7F4EC] text-[#15803D]" : "bg-[#EAF1FE] text-[#2563EB]";
                    return <span className={`text-xs px-2 py-0.5 rounded-full ${cls}`}>{label}</span>;
                  })()}
                </td>
                <td className="px-4 py-2.5 text-[#6B7280] max-w-[220px] truncate">{r.reason || "—"}</td>
                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                  {(r.status ?? "OPEN") === "OPEN" && (
                    <>
                      <button onClick={() => void confirmStock(r)} className="text-xs font-medium px-2.5 py-1 rounded-md bg-[#6B5C32] text-white hover:bg-[#5A4D2A] mr-2">Confirm (remove stock)</button>
                      <button onClick={() => void del(r.id)} className="text-[#9A3A2D] hover:bg-[#F9E1DA] rounded p-1 align-middle"><Trash2 className="w-4 h-4" /></button>
                    </>
                  )}
                  {(r.status ?? "OPEN") === "STOCK_OUT" && (r.purchaseInvoiceId ? (
                    <button onClick={() => void issueDn(r)} className="text-xs font-medium px-2.5 py-1 rounded-md bg-[#6B4A6D] text-white hover:bg-[#573C58]">Issue Debit Note</button>
                  ) : (
                    <span className="text-[11px] text-[#9CA3AF]">{r.grnId ? "GRN return" : "No-invoice return"} · stock reversed</span>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {showNew && <NewPurchaseReturnDialog initialPiId={initialPiId} initialGrnId={initialGrnId} onClose={() => setShowNew(false)} onDone={async () => { setShowNew(false); await reload(); }} />}
    </div>
  );
}

function NewPurchaseReturnDialog({ initialPiId, initialGrnId, onClose, onDone }: { initialPiId?: string; initialGrnId?: string; onClose: () => void; onDone: () => Promise<void> | void }) {
  const [pis, setPis] = useState<PIOption[]>([]);
  const [piId, setPiId] = useState("");
  // GRN-source mode (deep-linked from a goods receipt) — no PI, so no Debit Note.
  const grnId = initialGrnId ?? "";
  const [grnNo, setGrnNo] = useState("");
  const grnMode = !!initialGrnId;
  // No PI / GRN in the ERP (old paper invoice or PO, owner 2026-11-30): pick
  // the supplier, add lines by hand, keep the paper document no.
  const [manual, setManual] = useState(false);
  // A PI's lines still loading must not land on the hand-typed table.
  const manualRef = useRef(false);
  const [supplierId, setSupplierId] = useState("");
  const [oldDocRef, setOldDocRef] = useState("");
  const [suppliers, setSuppliers] = useState<{ value: string; label: string }[]>([]);
  const [materials, setMaterials] = useState<MaterialOption[]>([]);
  const [lines, setLines] = useState<PickLine[]>([]);
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [resolution, setResolution] = useState("REFUND");
  const [busy, setBusy] = useState(false);
  // Esc or a backdrop click asks "Discard your changes?" once a line is
  // ticked, a reason typed or a different PI picked; a deep-linked PI / GRN
  // loading by itself does not count (review pass 2 C2-1 follow-up).
  const dirty =
    lines.some((l) => l.on) || reason.trim() !== "" || notes.trim() !== "" || resolution !== "REFUND" ||
    (piId !== "" && piId !== (initialPiId ?? "")) || supplierId !== "" || oldDocRef.trim() !== "";
  const guard = useDiscardGuard({ open: true, dirty, busy, onClose });
  // Menu, link, Back or phone swipe ask "Leave without saving?" too (review
  // pass 2 H3-1 follow-up).
  useNavGuard(dirty, "You have an unsaved purchase return. Leave without saving?");
  // T-006 R10 — the create route is wrapped in withIdempotency server-side; a
  // retry after a lost response must not raise a second return, which the R6
  // cap would then reject as an over-return against the GRN line.
  const createIdem = useIdempotencyKey();
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const raw = await getJson<Record<string, unknown>[]>("/api/purchase-invoices");
      const opts = (raw ?? []).map((p) => ({
        id: String(p.id ?? ""),
        piNo: String(p.piNo ?? p.pi_no ?? ""),
        supplierInvoiceNo: String(p.supplierInvoiceNo ?? p.supplier_invoice_no ?? "").trim(),
        supplierName: String(p.supplierName ?? p.supplier_name ?? ""),
        status: String(p.status ?? ""),
        paidAmountSen: Number(p.paidAmountSen ?? p.paid_amount_sen ?? 0),
      }));
      // Goods go back only against an invoice that charges us: no drafts, no cancelled ones.
      setPis(opts.filter((p) => isPiLive(p.status)));
    })();
  }, []);

  const startManual = async (on: boolean) => {
    setManual(on);
    manualRef.current = on;
    setPiId("");
    setSupplierId("");
    setOldDocRef("");
    setLines(on ? [blankLine()] : []);
    if (!on || suppliers.length > 0) return;
    const [sup, rm] = await Promise.all([
      getJson<Record<string, unknown>[]>("/api/suppliers"),
      getJson<Record<string, unknown>[]>("/api/raw-materials"),
    ]);
    setSuppliers((sup ?? []).map((x) => ({ value: String(x.id ?? ""), label: `${String(x.code ?? "")} · ${String(x.name ?? "")}` })));
    setMaterials((rm ?? []).map((x) => ({ itemCode: String(x.itemCode ?? ""), description: String(x.description ?? "") })));
  };

  // Typed text is looked for in the whole line, so both invoice numbers and the supplier find it.
  const piOptions = useMemo(() => pis.map((p) => ({
    value: p.id,
    label: [p.piNo, p.supplierInvoiceNo && `Supplier inv. ${p.supplierInvoiceNo}`, p.supplierName, p.status && statusLabel("pi", p.status)].filter(Boolean).join(" · "),
  })), [pis]);
  const selectedPi = useMemo(() => pis.find((p) => p.id === piId) ?? null, [pis, piId]);

  const loadLines = async (id: string) => {
    setPiId(id);
    setLines([]);
    setErr(null);
    if (!id) return;
    const res = await fetch(`/api/purchase-returns/source/pi/${id}`).catch(() => null);
    const src = (await res?.json().catch(() => null)) as { success?: boolean; error?: string; data?: { items?: SourceLine[] } } | null;
    if (manualRef.current) return;
    if (!src?.success) { setPiId(""); setErr(serverWords(src?.error, res?.status ?? 0, "The invoice could not be opened")); return; }
    const items = src.data?.items ?? [];
    setLines(items.map((it) => ({
      ...it,
      on: false,
      retQty: String(it.quantity ?? 0),
      retCostRM: ((it.unitCostSen ?? 0) / 100).toFixed(2),
      problem: "",
    })));
  };

  // Load a GRN's received lines (deep-linked from a goods receipt).
  const loadGrn = async (id: string) => {
    const src = await getJson<{ grnNo?: string; items: SourceLine[] }>(`/api/purchase-returns/source/grn/${id}`);
    setGrnNo(src?.grnNo ?? "");
    const items = src?.items ?? [];
    setLines(items.map((it) => ({ ...it, on: false, retQty: String(it.quantity ?? 0), retCostRM: ((it.unitCostSen ?? 0) / 100).toFixed(2), problem: "" })));
  };

  // Deep-linked from a PI or GRN ("Create Purchase Return"): preselect + load.
  // Fires once on a user-driven prop, not a render loop, so the
  // cascading-render concern set-state-in-effect warns about doesn't apply.
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (initialGrnId) void loadGrn(initialGrnId);
    else if (initialPiId) void loadLines(initialPiId);
  }, [initialPiId, initialGrnId]);
  /* eslint-enable react-hooks/set-state-in-effect */

  const patch = (idx: number, p: Partial<PickLine>) => setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, ...p } : l)));

  const submit = async () => {
    const picked = lines.filter((l) => l.on && (parseFloat(l.retQty) || 0) > 0);
    if (manual) {
      if (!supplierId) { setErr("Pick a supplier."); return; }
      if (picked.some((l) => !l.materialCode)) { setErr("Pick a material on every line."); return; }
      if (lines.some((l) => l.materialCode && !((parseFloat(l.retQty) || 0) > 0))) { setErr("Type a return qty on every line, or remove the line."); return; }
    }
    // BUG-2026-08-13-095 - the Return-cost cell is a PLAIN `<input>` (no
    // `type="number"`), so "1,250" reached `parseFloat` whole and the return
    // was credited at RM 1.00 per unit. `retQty` above is a QUANTITY and keeps
    // `parseFloat` on purpose - it is not money and not in this fix's scope.
    const costErr = firstMoneyFieldError(
      picked.map((l) => ({ label: `${l.materialName} return cost (RM)`, value: l.retCostRM })),
    );
    if (costErr) { setErr(costErr); return; }
    if (!grnMode && !manual && !piId) { setErr("Pick a Purchase Invoice."); return; }
    // Owner 2026-11-30: with no invoice in the ERP the cost is typed by hand and must be > 0.
    if (manual && picked.some((l) => !((moneyFieldToSen(l.retCostRM) as number) > 0))) { setErr("Type the unit cost from the old invoice on every line (more than 0)."); return; }
    if (picked.length === 0) { setErr(manual ? "Add at least one line with a quantity." : "Tick at least one line with a quantity."); return; }
    setBusy(true);
    setErr(null);
    try {
      const res = await createIdem.withKey((key) =>
        fetch("/api/purchase-returns", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({
          ...(grnMode ? { grnId } : manual ? { manual: true, supplierId, oldDocRef } : { purchaseInvoiceId: piId }),
          reason,
          notes,
          resolution,
          items: picked.map((l) => ({
            purchaseInvoiceItemId: l.purchaseInvoiceItemId,
            materialCode: l.materialCode,
            materialName: l.materialName,
            supplierSku: l.supplierSku,
            grnItemId: l.grnItemId,
            quantity: parseFloat(l.retQty) || 0,
            unitCostSen: moneyFieldToSen(l.retCostRM) as number,
            problem: l.problem,
          })),
        }),
        }),
      );
      const j = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string; data?: { returnNo?: string } };
      if (!res.ok || !j.success) { setErr(serverWords(j.error, res.status, "Failed")); return; }
      window.alert(`Purchase Return ${j.data?.returnNo ?? ""} created.`);
      await onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onMouseDown={guard.onBackdrop}>
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-3xl max-h-[90vh] overflow-y-auto p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-[#1F1D1B]">New Purchase Return</h2>
          <button onClick={onClose} className="text-[#9CA3AF] hover:text-[#1F1D1B]"><X className="w-5 h-5" /></button>
        </div>

        <div className="grid grid-cols-2 gap-3 mb-4">
          {grnMode ? (
            <div className="col-span-2">
              <div className="text-xs text-[#6B7280] mb-1">Goods Receipt</div>
              <div className="text-sm font-medium text-[#1F1D1B] font-mono">{grnNo || "—"}</div>
              <div className="mt-2 text-xs text-[#3E6570] bg-[#E0EDF0] border border-[#A8CAD2] rounded-lg px-3 py-2">
                From a goods receipt (not invoiced) — this reverses stock only. <b>No supplier Debit Note</b> is issued.
              </div>
            </div>
          ) : (
            <>
              <label className="text-xs text-[#6B7280] flex flex-col gap-1 col-span-2">Source
                <select value={manual ? "MANUAL" : "PI"} onChange={(e) => void startManual(e.target.value === "MANUAL")} className="border border-[#E2DDD8] rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32]">
                  <option value="PI">Purchase Invoice</option>
                  <option value="MANUAL">Not in ERP (old invoice / PO)</option>
                </select>
              </label>
              {manual ? (
                <>
                  <label className="text-xs text-[#6B7280] flex flex-col gap-1">Supplier
                    <SearchableSelect value={supplierId} onChange={setSupplierId} options={suppliers} placeholder="— pick a supplier —" />
                  </label>
                  <label className="text-xs text-[#6B7280] flex flex-col gap-1">Old PI / PO no.
                    <input value={oldDocRef} onChange={(e) => setOldDocRef(e.target.value)} maxLength={100} placeholder="e.g. the paper invoice no." className="border border-[#E2DDD8] rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32]" />
                  </label>
                  <div className="col-span-2 text-xs text-[#3E6570] bg-[#E0EDF0] border border-[#A8CAD2] rounded-lg px-3 py-2">
                    No invoice in the ERP — this reverses stock only. <b>No supplier Debit Note</b> is issued.
                  </div>
                </>
              ) : (<>
              <label className="text-xs text-[#6B7280] flex flex-col gap-1 col-span-2">Purchase Invoice
                <SearchableSelect value={piId} onChange={(id) => void loadLines(id)} options={piOptions} allowClear
                  placeholder="Search by PI no., supplier invoice no. or supplier" emptyMessage="No invoice matches" />
              </label>
              {selectedPi && (selectedPi.paidAmountSen ?? 0) > 0 ? (
                <div className="col-span-2 text-xs text-[#9C6F1E] bg-[#FAEFCB] border border-[#E8D597] rounded-lg px-3 py-2">
                  This PI shows a payment on file — a return here is a supplier <b>refund</b> claim.
                </div>
              ) : null}
              </>)}
            </>
          )}
        </div>

        {manual && (
          <div className="border border-[#E2DDD8] rounded-lg overflow-x-auto mb-4">
            <table className="min-w-full text-sm">
              <thead className="bg-[#FAF9F7] border-b border-[#E2DDD8]">
                <tr>
                  {["Material", "Return qty", "Unit cost (RM)", "Reason", ""].map((h) => (
                    <th key={h} className="px-2 py-2 text-left text-[11px] font-semibold text-[#6B7280] uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE9]">
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td className="px-2 py-1.5 min-w-[220px]"><MaterialPicker strictPick value={l.materialCode ? `${l.materialCode} ${l.materialName}` : ""} options={materials} onPick={(o) => patch(i, { materialCode: o.itemCode, materialName: o.description })} onTyped={() => {}} /></td>
                    <td className="px-2 py-1.5"><input value={l.retQty} onChange={(e) => patch(i, { retQty: e.target.value })} aria-label="Return qty" inputMode="decimal" className="w-20 border border-[#E2DDD8] rounded px-1.5 py-1 text-sm" /></td>
                    <td className="px-2 py-1.5"><input value={l.retCostRM} onChange={(e) => patch(i, { retCostRM: e.target.value })} aria-label="Unit cost (RM)" inputMode="decimal" className="w-24 border border-[#E2DDD8] rounded px-1.5 py-1 text-sm" /></td>
                    <td className="px-2 py-1.5"><input value={l.problem} onChange={(e) => patch(i, { problem: e.target.value })} placeholder="e.g. damaged" className="w-full border border-[#E2DDD8] rounded px-1.5 py-1 text-sm" /></td>
                    <td className="px-2 py-1.5"><button onClick={() => setLines((prev) => prev.filter((_, j) => j !== i))} aria-label={`Remove line ${i + 1}`} className="text-[#9A3A2D] hover:bg-[#F9E1DA] rounded p-2.5"><Trash2 className="w-4 h-4" /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button onClick={() => setLines((prev) => [...prev, blankLine()])} className="m-2 text-xs font-medium px-3 py-2 rounded-md border border-[#E2DDD8] text-[#6B5C32] hover:bg-[#F0ECE9] flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> Add line</button>
          </div>
        )}

        {!manual && lines.length > 0 && (
          <div className="border border-[#E2DDD8] rounded-lg overflow-hidden mb-4">
            <table className="min-w-full text-sm">
              <thead className="bg-[#FAF9F7] border-b border-[#E2DDD8]">
                <tr>
                  {["", "Material", "Invoiced", "Return qty", "Unit cost (RM)", "Reason"].map((h) => (
                    <th key={h} className="px-2 py-2 text-left text-[11px] font-semibold text-[#6B7280] uppercase tracking-wide">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F0ECE9]">
                {lines.map((l, i) => (
                  <tr key={i} className={l.on ? "bg-[#F4F0E8]" : ""}>
                    <td className="px-2 py-1.5"><input type="checkbox" checked={l.on} onChange={(e) => patch(i, { on: e.target.checked })} className="w-4 h-4 accent-[#6B5C32]" /></td>
                    <td className="px-2 py-1.5"><span className="font-mono text-[#6B5C32]">{l.materialCode || "—"}</span> <span className="text-[#6B7280]">{l.materialName}</span></td>
                    <td className="px-2 py-1.5 text-[#9CA3AF] tabular-nums">{l.quantity}</td>
                    <td className="px-2 py-1.5"><input value={l.retQty} onChange={(e) => patch(i, { retQty: e.target.value })} disabled={!l.on} className="w-20 border border-[#E2DDD8] rounded px-1.5 py-1 text-sm disabled:bg-gray-50" /></td>
                    <td className="px-2 py-1.5"><input value={l.retCostRM} onChange={(e) => patch(i, { retCostRM: e.target.value })} disabled={!l.on} className="w-24 border border-[#E2DDD8] rounded px-1.5 py-1 text-sm disabled:bg-gray-50" /></td>
                    <td className="px-2 py-1.5"><input value={l.problem} onChange={(e) => patch(i, { problem: e.target.value })} disabled={!l.on} placeholder="e.g. damaged" className="w-full border border-[#E2DDD8] rounded px-1.5 py-1 text-sm disabled:bg-gray-50" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="text-xs text-[#6B7280] flex flex-col gap-1">Resolution
            <select value={resolution} onChange={(e) => setResolution(e.target.value)} className="border border-[#E2DDD8] rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32]">
              <option value="REFUND">Supplier refund</option>
              <option value="CREDIT_NEXT_PI">Credit against next PI</option>
            </select>
          </label>
          <label className="text-xs text-[#6B7280] flex flex-col gap-1">Reason
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong item / damaged / over-supply" className="border border-[#E2DDD8] rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32]" />
          </label>
          <label className="text-xs text-[#6B7280] flex flex-col gap-1 col-span-2">Notes
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="border border-[#E2DDD8] rounded-lg px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#6B5C32] resize-none" />
          </label>
        </div>

        {err ? <div className="mt-3 text-xs text-[#9A3A2D] bg-[#F9E7E3] border border-[#E8B2A1] rounded-lg px-3 py-2">{err}</div> : null}

        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-[#E2DDD8] text-sm text-[#6B7280] hover:bg-[#F0ECE9]">Cancel</button>
          <button disabled={busy} onClick={() => void submit()} className="px-4 py-2 rounded-lg bg-[#6B5C32] text-white text-sm font-medium disabled:opacity-50 hover:bg-[#5A4D2A]">{busy ? "Creating…" : "Create return"}</button>
        </div>
      </div>
    </div>
  );
}
