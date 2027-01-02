// The approval card of a bulk AI change (owner 2026-12-16, AI Connector PR E):
// every row before -> after in a scrollable table, an Excel download, and once
// approved the result of each row (each row was checked again, run and logged
// on its own — lib/mcp-bulk.ts).
import { humanizeError } from "@/lib/humanize-error";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { hasBefore, niceField, niceValue, plainDates } from "@/lib/ai-approval-view";
import { PhoneChange } from "@/pages/m/components/PhoneChange";
import { downloadBulkExcel, type BulkPair, type BulkRowOutcome } from "@/lib/ai-approvals-excel";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32]";

type Progress = { ran: number[]; uncertain: number[]; notRun: number[]; reproposed: number[] };
const listRows = (xs: number[]) => (xs.length > 12 ? `${xs.slice(0, 12).join(", ")} +${xs.length - 12} more` : xs.join(", "));

export function AiConnectorBulkPreview({
  title,
  rows,
  pairs,
  results,
  running = false,
  progress,
  onRepropose,
  onContinue,
  phone = false,
}: {
  title: string;
  rows: number;
  pairs: BulkPair[];
  results?: BulkRowOutcome[];
  running?: boolean;
  progress?: Progress;
  onRepropose?: () => void;
  onContinue?: () => void;
  /** Rows one under the other: on a phone the table hid Before and After off the right edge. */
  phone?: boolean;
}) {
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
              .catch((e: unknown) => toast.error(humanizeError(e)))
              .finally(() => setBusy(false));
          }}
          className={`h-8 rounded-lg border border-[#D9D4C7] bg-white px-3 text-[13px] font-semibold text-[#1F1D1A] hover:bg-[#F6F4EF] disabled:opacity-50 ${FOCUS}`}
        >
          {busy ? "Preparing…" : "Download Excel"}
        </button>
      </div>
      {running && (
        <p className="text-[13px] text-[#8A6A1F]" data-testid="ai-bulk-running">
          {(progress?.ran.length ?? res.length)} of {rows} rows have run so far. Each row is saved as soon as it has run, and a row that has started is never run again.
        </p>
      )}
      {!running && progress && (
        <div className="flex flex-col gap-1 rounded-lg border border-[#F1D3CF] bg-[#FDF6F5] px-3 py-2 text-[13px] text-[#3D3B36]" data-testid="ai-bulk-interrupted">
          <p className="font-semibold text-[#B42318]">The run stopped part way. {onContinue ? "Nothing more runs until you press Continue." : "Nothing more will run for this change."}</p>
          <p>Ran: {progress.ran.length ? `rows ${listRows(progress.ran)}` : "none"}.</p>
          {progress.uncertain.length > 0 && <p>Unclear (started, no result saved — they are never run again as they were; Retry reads them again: done, or a new change to approve): rows {listRows(progress.uncertain)}.</p>}
          {progress.notRun.length > 0 && <p>Did not run: rows {listRows(progress.notRun)}.</p>}
          {progress.reproposed.length > 0 && <p>Proposed again as a new change: rows {listRows(progress.reproposed)}.</p>}
          {onRepropose && progress.notRun.length > 0 && (
            <div>
              {onContinue && (
                <button type="button" onClick={onContinue} className={`mr-2 mt-1 h-8 rounded-lg bg-[#6B5C32] px-3 text-[13px] font-semibold text-white hover:bg-[#4D4224] ${FOCUS}`}>
                  Continue: run the remaining {progress.notRun.length} rows
                </button>
              )}
              <button
                type="button"
                onClick={onRepropose}
                className={`mt-1 h-8 rounded-lg border border-[#D9D4C7] bg-white px-3 text-[13px] font-semibold text-[#1F1D1A] hover:bg-[#F6F4EF] ${FOCUS}`}
              >
                Propose the remaining {progress.notRun.length} rows again
              </button>
              <p className="mt-1 text-xs text-[#5A5550]">Continue runs the rows you already approved. Propose again makes a new change with only those rows, to look at first. Rows that ran are never run twice.</p>
            </div>
          )}
        </div>
      )}
      {phone && pairs.length > 0 && (
        <ol className="max-h-80 overflow-auto rounded-lg border border-[#EFEBE2]">
          {pairs.map((p, i) => {
            const r = byRecord.get(p.doc);
            return (
              <li key={i} className="flex gap-3 border-t border-[#EFEBE2] px-3 py-2 text-[13px] first:border-t-0">
                <span className="tabular-nums text-[#5A5550]">{i + 1}</span>
                <div className="min-w-0 flex-1">
                  <PhoneChange p={p} title="" short={false} />
                  {r && <div className={`text-xs font-semibold ${r.ok ? "text-[#15803D]" : "text-[#B42318]"}`}>{r.ok ? "Done" : r.text}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {!phone && pairs.length > 0 && (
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
                    <td className="px-3 py-1 text-[#5A5550]">{niceField(p.field)}</td>
                    <td className="px-3 py-1 text-[#5A5550] line-through">{hasBefore(p.before) ? plainDates(niceValue(p.before, false, p.field)) : ""}</td>
                    <td className="px-3 py-1 font-semibold text-[#4D4224]">{plainDates(niceValue(p.after, false, p.field))}</td>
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
