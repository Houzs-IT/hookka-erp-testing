// Confirm-time modal (owner 2026-11-30): free stock whose spec matches an order
// line exactly. The user checks each piece, ticks the usable ones, and those are
// taken from stock on confirm; production is made only for the rest.
// Data: GET /api/stock-allocations/matches?salesOrderId=…
import { useState } from "react";
import { Package, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatDate } from "@/lib/utils";
import { deptLabel } from "@/lib/status-labels";

export type StockMatchCandidate = {
  id: string;
  poNo: string | null;
  quantity: number;
  isFinished: boolean;
  currentDepartment: string | null;
  rackingNumber?: string | null;
  completedDate?: string | null;
  createdAt?: string | null;
};

export type StockMatch = {
  soItemId: string;
  lineNo: number | null;
  productCode: string;
  productName: string | null;
  quantity: number;
  candidates: StockMatchCandidate[];
};

/** so item id -> stock production order ids the user ticked as usable. */
export type StockPicks = Record<string, string[]>;

const ageDays = (iso?: string | null) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
};

export function StockMatchDialog({
  matches,
  busy,
  onCancel,
  onConfirm,
}: {
  matches: StockMatch[];
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (picks: StockPicks) => void;
}) {
  const [picks, setPicks] = useState<StockPicks>({});
  const pickedAnywhere = new Set(Object.values(picks).flat());

  const toggle = (m: StockMatch, poId: string) =>
    setPicks((prev) => {
      const cur = prev[m.soItemId] ?? [];
      return {
        ...prev,
        [m.soItemId]: cur.includes(poId) ? cur.filter((x) => x !== poId) : [...cur, poId],
      };
    });

  const pickedQty = (m: StockMatch) =>
    m.candidates
      .filter((p) => (picks[m.soItemId] ?? []).includes(p.id))
      .reduce((n, p) => n + p.quantity, 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="fixed inset-0 bg-black/40" onClick={busy ? undefined : onCancel} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="stock-match-title"
        className="relative bg-white rounded-lg shadow-xl border border-[#E2DDD8] w-full max-w-3xl mx-4 p-6 space-y-4 max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Package className="h-5 w-5 text-[#6B5C32]" />
            <h3 id="stock-match-title" className="text-lg font-semibold text-[#1F1D1B]">
              Existing stock matches this order
            </h3>
          </div>
          <button aria-label="Close" onClick={onCancel} disabled={busy} className="text-[#9CA3AF] hover:text-[#374151]">
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="text-sm text-[#374151]">
          These stock pieces match the line on model, size, fabric, divan height, leg height, gap and
          special order. Check each piece. Tick the ones that are usable: they go to this order and are
          not produced again. Lines with nothing ticked are produced as normal.
        </p>

        {matches.map((m) => {
          const got = pickedQty(m);
          return (
            <div key={m.soItemId} className="border border-[#E2DDD8] rounded-md">
              <div className="flex items-center justify-between px-3 py-2 bg-[#F7F5F2] text-sm">
                <span className="font-medium text-[#1F1D1B]">
                  Line {m.lineNo ?? "-"} · <span className="font-mono">{m.productCode}</span>
                  {m.productName ? ` · ${m.productName}` : ""}
                </span>
                <span className="text-[#6B7280]">
                  From stock {got} / ordered {m.quantity}
                </span>
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-[#6B7280]">
                    <th className="px-3 py-1.5">Usable</th>
                    <th className="px-3 py-1.5">Stock PO</th>
                    <th className="px-3 py-1.5">Qty</th>
                    <th className="px-3 py-1.5">Location</th>
                    <th className="px-3 py-1.5">Condition</th>
                    <th className="px-3 py-1.5">Age</th>
                  </tr>
                </thead>
                <tbody>
                  {m.candidates.map((p) => {
                    const mine = (picks[m.soItemId] ?? []).includes(p.id);
                    const blocked =
                      !mine && (pickedAnywhere.has(p.id) || got + p.quantity > m.quantity);
                    const since = p.completedDate ?? p.createdAt;
                    const days = ageDays(since);
                    return (
                      <tr key={p.id} className="border-t border-[#EFEBE6]">
                        <td className="px-3 py-1.5">
                          <input
                            type="checkbox"
                            aria-label={`Usable: ${p.poNo ?? p.id}`}
                            checked={mine}
                            disabled={blocked || busy}
                            onChange={() => toggle(m, p.id)}
                          />
                        </td>
                        <td className="px-3 py-1.5 font-mono">{p.poNo ?? p.id}</td>
                        <td className="px-3 py-1.5">{p.quantity}</td>
                        <td className="px-3 py-1.5">{p.rackingNumber || "-"}</td>
                        <td className="px-3 py-1.5">
                          {p.isFinished
                            ? "Finished"
                            : `In production${p.currentDepartment ? ` (${deptLabel(p.currentDepartment)})` : ""}`}
                        </td>
                        <td className="px-3 py-1.5">
                          {days === null ? "-" : `${days} d`}
                          {since ? <span className="text-xs text-[#9CA3AF]"> · {formatDate(since)}</span> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        })}

        <div className="flex justify-end gap-3">
          <Button variant="outline" size="sm" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" onClick={() => onConfirm(picks)} disabled={busy}>
            Confirm order
          </Button>
        </div>
      </div>
    </div>
  );
}
