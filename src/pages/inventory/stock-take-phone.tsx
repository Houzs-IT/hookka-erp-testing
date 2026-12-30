// Stock Take on a phone: the month, three steps with where each stands, one step open at a time.
import { useState } from "react";
import type { UsageRow } from "@/lib/stock-count";

export type Step = 1 | 2 | 3;

/** Null items, undefined counted and null differences: not read yet, or could not be read. */
export function StockTakeSteps({ step, onStep, items, counted, differences }: { step: Step; onStep: (s: Step) => void; items: number | null; counted: number | null | undefined; differences: number | null }) {
  const steps: [Step, string, string][] = [
    [1, "Count sheet", items === null ? "-" : `${items} items`],
    [2, "Counted", counted === undefined ? "-" : counted === null ? "Not yet" : `${counted} items`],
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

type FactorEdit = { code: string; value: string } | null;

/** The unit factor, as on the computer: 1 bought = N counted units. */
function Factor({ row: r, edit, setEdit, save, fmt }: { row: UsageRow; edit: FactorEdit; setEdit: (v: FactorEdit) => void; save: (code: string, value: string) => Promise<void>; fmt: (n: number | null) => string }) {
  if (edit?.code !== r.code) {
    return (
      <button type="button" className="min-h-11 text-left text-[13px] font-semibold text-[#6B5C32]" onClick={() => setEdit({ code: r.code, value: r.factor !== null ? String(r.factor) : "" })}>
        {r.factor !== null ? `1 bought = ${fmt(r.factor)} ${r.uom} (${fmt(r.purchasedRaw)} bought) · Change` : "Set the unit factor"}
      </button>
    );
  }
  return (
    <div className="mt-1 flex items-center gap-2 text-[13px] text-[#374151]">
      <span>1 bought =</span>
      <input aria-label={`Unit factor for ${r.code}`} autoFocus inputMode="decimal" className="h-11 w-20 rounded-lg border border-[#D8D1C3] px-2 text-right text-[#111827]" value={edit.value} onChange={(e) => setEdit({ code: r.code, value: e.target.value })} />
      <span>{r.uom || "units"}</span>
      <button type="button" className="min-h-11 rounded-lg bg-[#6B5C32] px-3 font-bold text-white" onClick={() => void save(r.code, edit.value)}>Save</button>
      <button type="button" className="min-h-11 px-1 font-semibold text-[#6B7280]" onClick={() => setEdit(null)}>Cancel</button>
    </div>
  );
}

export function UsageCards({ rows, note, fmt, factor }: {
  rows: UsageRow[];
  note: (r: UsageRow) => string;
  fmt: (n: number | null) => string;
  /** Null when the account may not save. */
  factor: { edit: FactorEdit; setEdit: (v: FactorEdit) => void; save: (code: string, value: string) => Promise<void> } | null;
}) {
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
          {factor && (r.purchasedRaw > 0 || r.factor !== null) && <Factor row={r} fmt={fmt} {...factor} />}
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
