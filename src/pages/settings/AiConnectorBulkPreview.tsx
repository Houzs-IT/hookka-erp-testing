// The approval card of a bulk AI change (owner 2026-12-16, AI Connector PR E):
// every row before -> after in a scrollable table, an Excel download, and once
// approved the result of each row (each row was checked again, run and logged
// on its own — lib/mcp-bulk.ts).
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { downloadBulkExcel, type BulkPair, type BulkRowOutcome } from "@/lib/ai-approvals-excel";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32]";

export function AiConnectorBulkPreview({ title, rows, pairs, results, running = false }: { title: string; rows: number; pairs: BulkPair[]; results?: BulkRowOutcome[]; running?: boolean }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);
  const res = results ?? [];
  const byRecord = new Map(res.map((r) => [r.record, r]));
  const done = res.filter((r) => r.ok).length;
  return (
    <div className="flex flex-col gap-2" data-testid="ai-bulk-preview">
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <span className="font-semibold text-[#3D3B36]">
          {rows} rows{res.length ? ` · ${done} done${res.length - done ? `, ${res.length - done} not done` : ""}` : ""}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void downloadBulkExcel(title, pairs, res)
              .catch((e: unknown) => toast.error(e instanceof Error ? e.message : String(e)))
              .finally(() => setBusy(false));
          }}
          className={`h-8 rounded-lg border border-[#D9D4C7] bg-white px-3 text-[13px] font-semibold text-[#1F1D1A] hover:bg-[#F6F4EF] disabled:opacity-50 ${FOCUS}`}
        >
          {busy ? "Preparing…" : "Download Excel"}
        </button>
      </div>
      {running && (
        <p className="text-[13px] text-[#8A6A1F]" data-testid="ai-bulk-running">
          {res.length} of {rows} rows have run so far. Each row is saved as soon as it has run. If this number stops moving, the run stopped part way: the rows that ran are kept, a row that ran is never run again, and the rest did not run — ask the AI to propose them again.
        </p>
      )}
      {pairs.length > 0 && (
        <div className="max-h-80 overflow-auto rounded-lg border border-[#EFEBE2]">
          <table className="w-full min-w-[560px] border-collapse text-[13px]">
            <thead className="sticky top-0 bg-[#FAF8F3]">
              <tr>
                {["#", "Record", "Field", "Before", "After", ...(res.length ? ["Result"] : [])].map((h) => (
                  <th key={h} scope="col" className="px-3 py-1.5 text-left text-xs font-semibold text-[#5A5550]">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pairs.map((p, i) => {
                const r = byRecord.get(p.doc);
                return (
                  <tr key={i} className="border-t border-[#EFEBE2]">
                    <td className="px-3 py-1 tabular-nums text-[#8A8580]">{i + 1}</td>
                    <td className="px-3 py-1 font-semibold">{p.doc}</td>
                    <td className="px-3 py-1 text-[#5A5550]">{p.field}</td>
                    <td className="px-3 py-1 text-[#5A5550] line-through">{p.before}</td>
                    <td className="px-3 py-1 font-semibold text-[#4D4224]">{p.after}</td>
                    {res.length > 0 && <td className={`px-3 py-1 text-xs font-semibold ${r?.ok ? "text-[#15803D]" : "text-[#B42318]"}`}>{r ? (r.ok ? "Done" : r.text) : ""}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!pairs.length && res.length > 0 && (
        <ul className="max-h-80 overflow-auto rounded-lg border border-[#EFEBE2] text-[13px]">
          {res.map((r) => (
            <li key={r.row} className="flex gap-3 border-t border-[#EFEBE2] px-3 py-1 first:border-t-0">
              <span className="tabular-nums text-[#8A8580]">{r.row}</span>
              <span className="font-semibold">{r.record}</span>
              <span className={r.ok ? "text-[#15803D]" : "text-[#B42318]"}>{r.ok ? "Done" : r.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
