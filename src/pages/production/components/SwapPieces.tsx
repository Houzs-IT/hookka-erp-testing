// Swap: finished pieces of later orders go to the picked (urgent) rows, and
// the order that gave its piece needs that step again. Everything in one go.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import type { OrderPieceError, SwapBody, SwapCandidates, SwapResult } from "@/lib/order-piece-types";
import { suggestPairs } from "@/lib/order-piece-suggest";
import { dmy } from "@/pages/work-orders/shared";

const MAX = 50;
const post = async <T,>(url: string, body: object): Promise<{ ok: boolean; data?: T; error?: string; errors?: OrderPieceError[] }> => {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = (await res.json()) as { success?: boolean; data?: T; error?: string; errors?: OrderPieceError[] };
    return { ok: res.ok && !!j.success, data: j.data, error: j.error, errors: j.errors };
  } catch { return { ok: false, error: "Network problem. Press Swap again: nothing is moved twice." }; }
};

export function SwapPieces({ jobCardIds, onClose, onSwapped }: { jobCardIds: string[]; onClose: () => void; onSwapped: (jobCardIds: string[]) => void }) {
  const { toast } = useToast();
  const [rows, setRows] = useState<SwapCandidates[] | null>(null);
  const [error, setError] = useState("");
  const [pick, setPick] = useState<Record<string, string>>({});
  const [refused, setRefused] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const request = useRef({ key: "", id: "" });
  const [ids] = useState(() => jobCardIds.slice(0, MAX));

  useEffect(() => {
    let live = true;
    void post<SwapCandidates[]>("/api/order-pieces/candidates", { toJobCardIds: ids }).then((r) => {
      if (!live) return;
      if (!r.ok || !r.data) { setError(r.error ?? "Couldn't load the pieces. Please close and try again."); return; }
      setRows(r.data); setPick(suggestPairs(r.data));
    });
    return () => { live = false; };
  }, [ids]);

  const pairs = (rows ?? []).flatMap(({ to }) => (pick[to.jobCardId] ? [{ toJobCardId: to.jobCardId, fromJobCardId: pick[to.jobCardId] }] : []));
  async function save() {
    setBusy(true); setError(""); setRefused({});
    const key = JSON.stringify(pairs);
    if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
    const body: SwapBody = { requestId: request.current.id, pairs };
    const r = await post<SwapResult>("/api/order-pieces/swap", body);
    setBusy(false);
    if (!r.ok) {
      setRefused(Object.fromEntries((r.errors ?? []).flatMap((e) => (pairs[e.line - 1] ? [[pairs[e.line - 1].toJobCardId, e.message]] : []))));
      setError(r.error ?? "Couldn't swap. Nothing was changed."); return;
    }
    const n = r.data?.swapped.length ?? pairs.length;
    toast.success(`${n} piece${n === 1 ? "" : "s"} swapped. Please change the order number on the piece${n === 1 ? "" : "s"}.`);
    onSwapped(pairs.flatMap((p) => [p.toJobCardId, p.fromJobCardId]));
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3">
      <div role="dialog" aria-label="Swap pieces" className="flex max-h-[85vh] w-full max-w-[860px] flex-col rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg">
        <h3 className="text-[14px] font-semibold text-[#3A2E22]">Swap finished pieces</h3>
        <p className="mb-3 text-[12px] text-[#6B5E50]">Give these orders a finished piece of a later order. The later order goes back to "to make". An order that is delivered within 5 days keeps its piece.</p>
        {jobCardIds.length > MAX && <p className="mb-2 text-[12px] text-[#9A3A2D]">Showing the first {MAX} of {jobCardIds.length} rows. Please swap the rest after.</p>}
        <div className="min-h-0 flex-1 overflow-auto">
          {!rows && !error && <p className="py-6 text-center text-[12px] text-[#6B7280]">Looking for pieces…</p>}
          {rows && (
            <table className="w-full min-w-[640px] text-[12px]">
              <thead><tr className="text-left text-[#6B7280]"><th className="pb-1 font-medium">Order that needs it</th><th className="pb-1 font-medium">Piece</th><th className="pb-1 font-medium">Take from</th></tr></thead>
              <tbody>{rows.map(({ to, from }) => {
                const free = from.filter((f) => !f.reason), why = to.reason || (free.length ? "" : from[0] ? `Cannot take: ${from[0].reason}` : "No finished piece fits");
                return (
                  <tr key={to.jobCardId} className="border-t border-[#F0ECE8] align-top">
                    <td className="py-2 pr-2"><b className="font-medium">{to.poNo}</b><br /><span className="text-[#6B7280]">{to.customer} · {dmy(to.deliveryDate)}</span></td>
                    <td className="py-2 pr-2">{to.wipCode}<br /><span className="text-[#6B7280]">{to.deptName} · {to.qty} pc</span></td>
                    <td className="w-[330px] py-2">
                      {why ? <span className="text-[#6B7280]">{why}</span> : (
                        <select aria-label={`Take the piece for ${to.poNo} from`} value={pick[to.jobCardId] ?? ""} disabled={busy} onChange={(e) => setPick((p) => ({ ...p, [to.jobCardId]: e.target.value }))} className="w-full rounded border border-[#D4CFC7] bg-white px-2 py-1">
                          <option value="">Don't swap</option>
                          {free.map((f) => <option key={f.jobCardId} value={f.jobCardId} disabled={Object.entries(pick).some(([k, v]) => k !== to.jobCardId && v === f.jobCardId)}>{`${f.poNo} · ${f.customer} · due ${dmy(f.deliveryDate) || "no date"}${f.wipCode === to.wipCode ? "" : ` · ${f.wipCode}`}`}</option>)}
                        </select>
                      )}
                      {refused[to.jobCardId] && <p className="mt-1 text-[#9A3A2D]">{refused[to.jobCardId]}</p>}
                    </td>
                  </tr>
                );
              })}</tbody>
            </table>
          )}
        </div>
        {error && <p className="mt-2 text-[12px] text-[#9A3A2D]">{error}</p>}
        <div className="mt-3 flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Close</Button>
          <Button size="sm" disabled={busy || pairs.length === 0} onClick={() => void save()}>{busy ? "Swapping…" : `Swap ${pairs.length} piece${pairs.length === 1 ? "" : "s"}`}</Button>
        </div>
      </div>
    </div>
  );
}
