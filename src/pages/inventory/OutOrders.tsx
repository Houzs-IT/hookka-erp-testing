// Stock going out that orders own: shows which orders the pieces come from,
// latest delivery first, before anything is saved.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { OutOrders as OutLine } from "@/lib/order-piece-types";
import { dmy } from "@/pages/work-orders/shared";

/** What one line takes: pieces without an order, whole pieces of orders, and
 *  what is left over of those (a bed's divans go together). */
export type OutChoice = { have: number; jobCardIds: string[]; left: number };

export function OutOrders({ lines, onConfirm, onClose }: { lines: OutLine[]; onConfirm: (c: Map<number, OutChoice>) => void; onClose: () => void }) {
  const [picked, setPicked] = useState(() => new Map(lines.map((l) => [l.line, new Set(l.picked)])));
  const sums = lines.map((l) => {
    const qtys = l.orders.filter((o) => picked.get(l.line)!.has(o.jobCardId)).map((o) => o.qty);
    const sum = qtys.reduce((n, q) => n + q, 0);
    return { sum, ok: sum >= l.need && (qtys.length === 0 || sum - Math.min(...qtys) < l.need) };
  });
  const toggle = (line: number, id: string) => setPicked((m) => {
    const set = new Set(m.get(line));
    if (!set.delete(id)) set.add(id);
    return new Map(m).set(line, set);
  });
  const elsewhere = (line: number, id: string) => [...picked].some(([k, s]) => k !== line && s.has(id));
  const confirm = () => onConfirm(new Map(lines.map((l, i) => [l.line, { have: l.have, jobCardIds: [...picked.get(l.line)!], left: sums[i].sum - l.need }])));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3">
      <div role="dialog" aria-label="Take stock out of orders" className="flex max-h-[85vh] w-full max-w-[860px] flex-col rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg">
        <h3 className="text-[14px] font-semibold text-[#3A2E22]">These pieces belong to orders</h3>
        <p className="mb-3 text-[12px] text-[#6B5E50]">The orders below lose the piece, and its steps up to that department go back to not done. The latest delivery is picked first; change it if needed.</p>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto">
          {lines.map((l, i) => {
            const can = l.orders.filter((o) => !o.reason).reduce((n, o) => n + o.qty, 0);
            return (
              <section key={l.line}>
                <div className="mb-1 flex flex-wrap items-baseline gap-x-3 text-[12px]">
                  <b className="font-medium text-[#1F1D1B]">{l.wipCode}</b>
                  <span className="text-[#6B7280]">{l.have > 0 ? `${l.have} from dead stock, ` : ""}{l.need} from orders</span>
                  <span className={sums[i].ok ? "text-[#4F7C3A]" : "text-[#9A3A2D]"}>
                    {can < l.need ? `Only ${can} can be taken` : `${sums[i].sum} of ${l.need} picked`}{sums[i].ok && sums[i].sum > l.need ? `, ${sums[i].sum - l.need} goes to dead stock` : ""}
                  </span>
                </div>
                <table className="w-full min-w-[640px] text-[12px]">
                  <thead><tr className="text-left text-[#6B7280]"><th className="w-8" /><th className="pb-1 font-medium">Order</th><th className="pb-1 font-medium">Delivery</th><th className="pb-1 font-medium">Piece</th><th className="pb-1 pr-3 text-right font-medium">Qty</th><th className="pb-1 font-medium">Made</th></tr></thead>
                  <tbody>{l.orders.map((o) => {
                    const why = o.reason || (elsewhere(l.line, o.jobCardId) ? "Picked on another line" : "");
                    return (
                      <tr key={o.jobCardId} className={`border-t border-[#F0ECE8] ${why ? "text-[#9CA3AF]" : ""}`}>
                        <td className="py-1.5"><input type="checkbox" aria-label={`${o.poNo} ${o.wipCode}`} disabled={!!why} checked={picked.get(l.line)!.has(o.jobCardId)} onChange={() => toggle(l.line, o.jobCardId)} /></td>
                        <td className="py-1.5 pr-2"><b className="font-medium">{o.poNo}</b> {o.customer}</td>
                        <td className="py-1.5 pr-2 whitespace-nowrap">{dmy(o.deliveryDate)}</td>
                        <td className="py-1.5 pr-2">{o.wipCode}{o.otherSpecial && <><br /><span className="text-[#9A3A2D]">Other special: {o.otherSpecial}</span></>}{why && <><br />{why}</>}</td>
                        <td className="py-1.5 pr-3 text-right">{o.qty}</td>
                        <td className="py-1.5">{dmy(o.madeOn)} {o.madeBy}</td>
                      </tr>
                    );
                  })}</tbody>
                </table>
                {!l.orders.length && <p className="py-2 text-[12px] text-[#6B7280]">No order holds this piece. Check the part, size, fabric and Special.</p>}
                {l.orders.some((o) => o.otherSpecial) && <p className="py-2 text-[12px] text-[#6B7280]">Pieces marked "Other special" are not what the line says. Tick one only if it is the piece in your hand.</p>}
              </section>
            );
          })}
        </div>
        <div className="mt-3 flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" disabled={sums.some((s) => !s.ok)} onClick={confirm}>Take out</Button>
        </div>
      </div>
    </div>
  );
}
