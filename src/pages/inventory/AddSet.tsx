// One pick for a whole set: tick the modules (or WIP parts), choose the size,
// fabric and the rest once. Each ticked part becomes a row of the adjustment.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { TypedPick } from "@/components/typed-pick";
import { Input } from "@/components/ui/input";
import {
  categoriesFor, changePick, firstPick, modelKey, specialsFor, spareChoices, type PickField, type SpareCatalog, type SparePick,
} from "@/lib/spare-wip-options";

const FIELDS: [PickField, string][] = [["size", "Size"], ["height", "Height"], ["divan", "Divan"], ["gap", "Gap"], ["leg", "Leg"], ["fabric", "Fabric"]];
const LABEL: Record<string, string> = { SOFA: "Sofa", BEDFRAME: "Bedframe", DIVAN: "Divan", ACCESSORY: "Accessory" };
const box = "w-full rounded border border-[#E2DDD8] bg-white px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-[#6B5C32]/20";

export type SetLine = { type: "WIP" | "FG"; spare: SparePick; direction: "IN" | "OUT"; qty: string };

export function AddSet({ catalog, loadModel, onAdd, onClose }: {
  catalog: SpareCatalog; loadModel: (c: SpareCatalog, category: string, model: string) => void; onAdd: (lines: SetLine[]) => void; onClose: () => void;
}) {
  const [type, setType] = useState<"WIP" | "FG">("FG");
  const [base, setBase] = useState<SparePick>(() => firstPick(catalog, "SOFA", true));
  const [parts, setParts] = useState<string[]>([]);
  const [direction, setDirection] = useState<"IN" | "OUT">("IN");
  const [qty, setQty] = useState("1");
  const start = (p: SparePick) => { setBase(p); setParts([]); if (!p.finished) loadModel(catalog, p.category, p.model); };
  // Read with the first ticked part, so only what that kind of piece has is asked.
  const now = changePick(catalog, base, parts[0] ? { part: parts[0] } : {});
  const choices = spareChoices(catalog, now);
  const loading = !now.finished && !catalog.loaded[modelKey(now.category, now.model)];
  const picks = parts.map((part) => changePick(catalog, base, { part }));
  // A detail any ticked part has is offered, not only the first one's.
  const optionsOf = (k: PickField) => {
    const out = new Map([choices, ...picks.map((p) => spareChoices(catalog, p))].flatMap((c) => c[k].map((o) => [o.value, o] as const)));
    return [...out.values()];
  };
  const depts = optionsOf("dept");
  const set = (change: Partial<SparePick>) => setBase((p) => ({ ...p, ...change }));
  const known = specialsFor(catalog, base);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-3">
      <div role="dialog" aria-label="Add a set" className="flex max-h-[85vh] w-full max-w-[640px] flex-col rounded-md border border-[#E6E0D9] bg-white p-4 shadow-lg">
        <h3 className="text-[14px] font-semibold text-[#3A2E22]">Add a set</h3>
        <p className="mb-3 text-[12px] text-[#6B5E50]">Tick every piece of the set. The details below go on all of them.</p>
        <div className="min-h-0 flex-1 space-y-3 overflow-auto text-xs">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label>Type<select className={box} value={type} onChange={(e) => { const t = e.target.value as "WIP" | "FG"; setType(t); start(firstPick(catalog, base.category, t === "FG")); }}><option value="FG">FG</option><option value="WIP">WIP</option></select></label>
            <label>Category<select className={box} value={base.category} onChange={(e) => start(firstPick(catalog, e.target.value, type === "FG"))}>{categoriesFor(catalog, type === "FG").map((c) => <option key={c} value={c}>{LABEL[c] ?? c}</option>)}</select></label>
            <label>Item<select className={box} value={base.model} onChange={(e) => start({ ...changePick(catalog, { ...base, part: "" }, { model: e.target.value }) })}>{choices.model.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
            {type === "WIP" && <label>Completed by<select className={box} value={base.dept} onChange={(e) => set({ dept: e.target.value })}>{!depts.some((d) => d.value === base.dept) && <option value="" hidden>Pick…</option>}{depts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>}
          </div>
          <fieldset>
            <legend className="mb-1 font-medium text-[#1F1D1B]">Pieces ({parts.length})</legend>
            {loading ? <p className="text-[#6B7280]">Loading…</p> : (
              <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                {choices.part.map((o) => (
                  <label key={o.value} className="flex items-center gap-2 rounded border border-[#F0ECE8] px-2 py-1.5">
                    <input type="checkbox" checked={parts.includes(o.value)} onChange={() => setParts((l) => (l.includes(o.value) ? l.filter((x) => x !== o.value) : [...l, o.value]))} />{o.label}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {FIELDS.map(([k, label]) => {
              const options = optionsOf(k);
              return options.length === 0 ? null : k === "fabric" ? (
                <label key={k}>{label}<TypedPick label={label} value={base.fabric} options={options} onChange={(fabric) => set({ fabric })} className={box} /></label>
              ) : (
                <label key={k}>{label}<select className={box} value={base[k]} onChange={(e) => set({ [k]: e.target.value })}>{!options.some((o) => o.value === base[k]) && <option value="" hidden>Pick…</option>}{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
              );
            })}
            <label>Special<select className={box} value="" onChange={(e) => { const v = e.target.value; set({ specials: v === "none" ? [] : base.specials.includes(v) ? base.specials.filter((s) => s !== v) : [...base.specials, v] }); }}>
              <option value="" hidden>{base.specials.join("; ") || "None"}</option><option value="none">None</option>{known.map((o) => <option key={o} value={o}>{base.specials.includes(o) ? `✓ ${o}` : o}</option>)}
            </select></label>
            <label>In or out<select className={box} value={direction} onChange={(e) => setDirection(e.target.value as "IN" | "OUT")}><option value="IN">+ In</option><option value="OUT">− Out</option></select></label>
            <label>Sets<Input type="number" min="1" value={qty} onChange={(e) => setQty(e.target.value)} className="h-7 px-2 text-xs" /></label>
          </div>
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" disabled={!parts.length || !(Number(qty) > 0)} onClick={() => onAdd(picks.map((spare) => ({ type, spare, direction, qty })))}>Add {parts.length || ""} rows</Button>
        </div>
      </div>
    </div>
  );
}
