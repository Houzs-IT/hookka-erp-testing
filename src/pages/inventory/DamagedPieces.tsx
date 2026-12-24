// Picks finished pieces of orders that turned out damaged. They become rows of
// the adjustment; nothing is saved here.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCachedJson } from "@/lib/cached-fetch";
import type { FinishedPiece } from "@/lib/order-piece-types";
import { dmy } from "@/pages/work-orders/shared";

const DEPTS = [["", "All departments"], ["WOOD_CUT", "Wood Cut"], ["FOAM_CUTTING", "Foam Cutting"], ["FRAMING", "Framing"], ["WEBBING", "Webbing"], ["FOAM", "Foam Bonding"]];
const LIMIT = 50;

export function DamagedPieces({ taken, onAdd, onClose }: { taken: Set<string>; onAdd: (pieces: FinishedPiece[]) => void; onClose: () => void }) {
  const [dept, setDept] = useState("");
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Map<string, FinishedPiece>>(new Map());
  const { data, loading } = useCachedJson<{ data?: FinishedPiece[]; total?: number; error?: string }>(
    `/api/order-pieces/finished?dept=${dept}&q=${encodeURIComponent(q)}&page=${page}&limit=${LIMIT}`, 15);
  const rows = data?.data ?? [], total = data?.total ?? 0;
  const toggle = (p: FinishedPiece) => setPicked((m) => { const n = new Map(m); if (!n.delete(p.jobCardId)) n.set(p.jobCardId, p); return n; });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3">
      <div role="dialog" aria-label="Damaged pieces" className="flex max-h-[85vh] w-full max-w-[860px] flex-col rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg">
        <h3 className="text-[14px] font-semibold text-[#3A2E22]">Damaged pieces of orders</h3>
        <p className="mb-3 text-[12px] text-[#6B5E50]">Pick the pieces that cannot be used. Their orders need them again, and making them again takes raw material again.</p>
        <form className="mb-2 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); setPage(1); setQ(typed.trim()); }}>
          <select aria-label="Department" value={dept} onChange={(e) => { setDept(e.target.value); setPage(1); }} className="rounded border border-[#E2DDD8] bg-white px-2 py-1 text-xs">{DEPTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Order, customer or WIP" aria-label="Search pieces" className="h-8 w-56 text-xs" />
          <Button size="sm" variant="outline" type="submit">Search</Button>
        </form>
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full min-w-[640px] text-[12px]">
            <thead><tr className="text-left text-[#6B7280]"><th className="w-8" /><th className="pb-1 font-medium">Order</th><th className="pb-1 font-medium">Piece</th><th className="pb-1 pr-3 text-right font-medium">Qty</th><th className="pb-1 font-medium">Made</th></tr></thead>
            <tbody>{rows.map((p) => {
              const why = p.reason || (taken.has(p.jobCardId) ? "Already on the list" : "");
              return (
                <tr key={p.jobCardId} className={`border-t border-[#F0ECE8] ${why ? "text-[#9CA3AF]" : ""}`}>
                  <td className="py-1.5"><input type="checkbox" aria-label={`${p.poNo} ${p.wipCode}`} disabled={!!why} checked={picked.has(p.jobCardId)} onChange={() => toggle(p)} /></td>
                  <td className="py-1.5 pr-2"><b className="font-medium">{p.poNo}</b> {p.customer}<br />Due {dmy(p.deliveryDate)}</td>
                  <td className="py-1.5 pr-2">{p.wipCode}<br />{why || p.deptName}</td>
                  <td className="py-1.5 pr-3 text-right">{p.qty}</td>
                  <td className="py-1.5">{dmy(p.madeOn)}<br />{p.madeBy}</td>
                </tr>
              );
            })}</tbody>
          </table>
          {!rows.length && <p className="py-6 text-center text-[12px] text-[#6B7280]">{loading ? "Loading…" : data?.error ?? "No finished piece found."}</p>}
        </div>
        <div className="mt-3 flex items-center gap-2 text-[12px] text-[#6B7280]">
          <Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage((n) => n - 1)}>Previous</Button>
          <Button size="sm" variant="outline" disabled={page * LIMIT >= total} onClick={() => setPage((n) => n + 1)}>Next</Button>
          <span>{total} pieces</span>
          <span className="flex-1" />
          <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
          <Button size="sm" disabled={!picked.size} onClick={() => onAdd([...picked.values()])}>Add {picked.size || ""} to the adjustment</Button>
        </div>
      </div>
    </div>
  );
}
