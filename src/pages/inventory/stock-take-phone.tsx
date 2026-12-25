// Stock Take on a phone: the month, three steps with where each stands, one step open at a time.
import { useState } from "react";
import type { UsageRow } from "@/lib/stock-count";

export type Step = 1 | 2 | 3;

export function StockTakeSteps({ step, onStep, items, counted, differences }: { step: Step; onStep: (s: Step) => void; items: number; counted: number | null; differences: number | null }) {
  const steps: [Step, string, string][] = [
    [1, "Count sheet", `${items} items`],
    [2, "Counted", counted === null ? "Not yet" : `${counted} items`],
    [3, "Differences", differences === null ? "-" : String(differences)],
  ];
  return (
    <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Stock take steps">
      {steps.map(([n, name, state]) => (
        <button key={n} type="button" aria-pressed={step === n} onClick={() => onStep(n)} className={`min-h-14 rounded-lg border px-1 text-center ${step === n ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#D8D1C3] bg-white text-[#374151]"}`}>
          <span className="block text-[13px] font-bold">{n}. {name}</span>
          <span className="block text-[11px]">{state}</span>
        </button>
      ))}
    </div>
  );
}

const PAGE = 50;

export function UsageCards({ rows, note, fmt }: { rows: UsageRow[]; note: (r: UsageRow) => string; fmt: (n: number | null) => string }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <div className="space-y-2">
      {rows.slice(0, shown).map((r) => (
        <article key={r.code} className="rounded-xl border border-[#E2DDD8] bg-white p-3">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="break-words text-[15px] font-bold text-[#1F1D1B]">{r.code}</div>
              <div className="break-words text-[13px] text-[#6B7280]">{r.description}</div>
            </div>
            <div className="text-right">
              <div className={`text-[15px] font-bold ${r.usage !== null && r.usage < 0 ? "text-[#B42318]" : "text-[#1F1D1B]"}`}>{fmt(r.usage)} {r.uom}</div>
              <div className="text-[11px] text-[#6B7280]">Used</div>
            </div>
          </div>
          <div className="mt-1.5 text-[13px] text-[#374151]">Start {fmt(r.opening)} · Bought {fmt(r.purchased)} · Counted {fmt(r.closing)}</div>
          {note(r) && <div className={`mt-1 text-[13px] ${r.flags.length ? "text-[#8A6A12]" : "text-[#6B7280]"}`}>{note(r)}</div>}
        </article>
      ))}
      {rows.length > shown && (
        <button type="button" className="min-h-11 w-full rounded-lg border border-[#D8D1C3] bg-white text-sm font-semibold text-[#374151]" onClick={() => setShown((n) => n + PAGE)}>
          Show {Math.min(PAGE, rows.length - shown)} more
        </button>
      )}
    </div>
  );
}
