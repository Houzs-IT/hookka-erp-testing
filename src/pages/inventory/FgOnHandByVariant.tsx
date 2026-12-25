// One product's finished stock per exact build, with the orders that own it.
// The same rows as Inventory "By variant" and Stock Take.
import { LoadFailed } from "@/components/load-failed";
import { useCachedJson } from "@/lib/cached-fetch";
import type { FgShelfRow } from "./FgByVariant";
import { specialWords } from "../../lib/special-order-surcharge";

const inch = (n: number | null) => (n ? `${n}"` : "—");
const TH = "px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-[0.08em]";

export function FgOnHandByVariant({ code, onNavigate }: { code: string; onNavigate: (href: string) => void }) {
  const { data, failure, refresh } = useCachedJson<{ data?: FgShelfRow[] }>("/api/stock-count/shelf?kind=FG", 30);
  if (!data) return <div className="px-3 py-2 text-xs text-[#6B7280]">{failure ? <LoadFailed onRetry={refresh} /> : "Loading…"}</div>;
  const rows = (data.data ?? []).filter((r) => r.code === code);
  if (rows.length === 0) return <p className="px-3 py-2 text-xs text-[#6B7280]">No finished piece on hand.</p>;
  return (
    <table className="w-full text-xs">
      <thead className="bg-[#FAF8F5]">
        <tr>
          {["Size", "Fabric", "Divan", "Gap", "Leg", "Special"].map((h) => <th key={h} className={TH}>{h}</th>)}
          <th className={`${TH} !text-right`}>Qty</th>
          <th className={`${TH} !text-right`}>Dead stock</th>
          <th className={TH}>Orders</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-[#F0EDE9]">
        {rows.map((r) => (
          <tr key={r.id}>
            {[r.sizeLabel || "—", r.fabricCode || "—", inch(r.divanHeightInches), inch(r.gapInches), inch(r.legHeightInches), specialWords(r.specialOrder) || "—"].map((v, i) => <td key={i} className="px-3 py-2">{v}</td>)}
            <td className="px-3 py-2 text-right font-semibold tabular-nums">{r.systemQty}</td>
            <td className="px-3 py-2 text-right tabular-nums">{r.deadStockQty || "—"}</td>
            <td className="px-3 py-2">
              {r.orders.length === 0 ? "—" : r.orders.map((o) => (
                <button key={o} type="button" className="mr-2 text-[#6B5C32] underline" onClick={() => onNavigate(`/production/packing?q=${encodeURIComponent(o)}`)}>{o}</button>
              ))}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
