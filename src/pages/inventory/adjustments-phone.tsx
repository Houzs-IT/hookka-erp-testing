// Stock Adjustments on a phone: which item, in or out, how many, why. The rows, checks and saving are the page's own.
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { WentToLine } from "@/lib/adjustment-orders";
import type { Load } from "./load-state";

export type PhoneRow = {
  uid: string;
  kind: "RM" | "WIP" | "FG";
  direction: "IN" | "OUT";
  qty: string;
  unitCost: string;
  reason: string;
  notes: string;
  /** Set when the item is chosen: its words and what is on the shelf now. */
  picked: { code: string; name: string; qty: number | null; uom: string } | null;
  /** A damaged piece of an order: only the note can change. */
  fixed: string | null;
  /** The pick lists of a part or finished item that is being put in. */
  lists: { key: string; label: string; value: string; options: { value: string; label: string }[] }[] | null;
  /** Parts and finished items that are already on the shelf. */
  shelf: { id: string; label: string }[] | null;
  itemId: string;
  error?: string;
};

type Props = {
  load: { items: Load; lists: Load; history: Load };
  onRetry: (what: "items" | "lists" | "history") => void;
  onDuplicate: (uid: string) => void;
  rows: PhoneRow[];
  items: { id: string; code: string; name: string; onHand: number; uom: string }[];
  reasons: { value: string; label: string }[];
  busy: boolean;
  ready: number;
  /** Null while the account's rights are still being read. */
  canSave: boolean | null;
  onKind: (uid: string, kind: PhoneRow["kind"]) => void;
  onPatch: (uid: string, patch: { itemId?: string; direction?: "IN" | "OUT"; qty?: string; unitCost?: string; reason?: string; notes?: string }) => void;
  onList: (uid: string, key: string, value: string) => void;
  onRemove: (uid: string) => void;
  onAdd: () => void;
  onDamaged: () => void;
  onSet: (() => void) | null;
  onSave: () => void;
  history: { id: string; when: string; code: string; name: string; qty: number; reason: string; by: string; notes: string; went: WentToLine[] }[];
  /** The history's From / To fields and its "Show older", as the computer has them. */
  historyDates?: ReactNode;
  historyOlder?: ReactNode;
  historyEmpty?: string;
};

const PAGE = 50;
const field = "h-11 w-full rounded-lg border border-[#D8D1C3] bg-white px-3 text-[#111827]";
const secondary = "min-h-11 rounded-lg border border-[#D8D1C3] bg-white px-3 text-sm font-semibold text-[#374151]";
const choice = (on: boolean) => `min-h-11 flex-1 rounded-lg border px-2 text-sm font-bold ${on ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#D8D1C3] bg-white text-[#374151]"}`;
const KINDS = [["RM", "Raw material"], ["WIP", "Part"], ["FG", "Finished item"]] as const;

function Waiting({ state, what, onRetry }: { state: Load; what: string; onRetry: () => void }) {
  if (state === "ready") return null;
  return state === "loading" ? <div className="pt-1 text-[13px] text-[#6B7280]">Loading {what}…</div> : (
    <div role="alert" className="text-[13px] text-[#9A3A2D]">Could not load {what}. <button type="button" className="min-h-11 px-1 font-bold underline" onClick={onRetry}>Try again</button></div>
  );
}

function ItemSearch({ items, itemId, load, onRetry, onPick }: { items: Props["items"]; itemId: string; load: Load; onRetry: () => void; onPick: (id: string) => void }) {
  const [q, setQ] = useState("");
  const chosen = items.find((i) => i.id === itemId);
  if (chosen) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-[#D8D1C3] p-2">
        <div className="min-w-0 flex-1">
          <div className="break-words text-[15px] font-bold text-[#1F1D1B]">{chosen.code}</div>
          <div className="break-words text-[13px] text-[#6B7280]">{chosen.name}</div>
          <div className="text-[13px] text-[#374151]">On hand: {chosen.onHand} {chosen.uom}</div>
        </div>
        <button type="button" className={secondary} onClick={() => { setQ(""); onPick(""); }}>Change</button>
      </div>
    );
  }
  const needle = q.trim().toLowerCase();
  const found = needle ? items.filter((i) => `${i.code} ${i.name}`.toLowerCase().includes(needle)) : [];
  return (
    <div>
      <input type="search" aria-label="Item" className={field} placeholder="Item: type its code or name" value={q} onChange={(e) => setQ(e.target.value)} />
      {found.slice(0, 8).map((i) => (
        <button key={i.id} type="button" className="block min-h-11 w-full border-b border-[#F0ECE9] px-1 py-1.5 text-left" onClick={() => onPick(i.id)}>
          <span className="block break-words text-sm font-semibold text-[#1F1D1B]">{i.code}</span>
          <span className="block break-words text-[13px] text-[#6B7280]">{i.name}</span>
        </button>
      ))}
      {found.length > 8 && <div className="pt-1 text-[13px] text-[#6B7280]">{found.length - 8} more. Type more letters.</div>}
      <Waiting state={load} what="the items" onRetry={onRetry} />
      {load === "ready" && needle && found.length === 0 && <div className="pt-1 text-[13px] text-[#6B7280]">No item matches.</div>}
    </div>
  );
}

export function AdjustmentsPhone(p: Props) {
  const [more, setMore] = useState(false);
  const [shown, setShown] = useState(PAGE);
  return (
    <div className="space-y-3">
      {p.rows.map((r, i) => (
        <section key={r.uid} aria-label={`Item ${i + 1}`} className={`space-y-2 rounded-xl border bg-white p-3 ${r.error ? "border-[#C0392B]" : "border-[#E2DDD8]"}`}>
          {(p.rows.length > 1 || (r.itemId && r.fixed === null)) && (
            <div className="flex items-center gap-1">
              <span className="flex-1 text-sm font-bold text-[#1F1D1B]">Item {i + 1}</span>
              {r.fixed === null && <button type="button" className="min-h-11 px-2 text-sm font-semibold text-[#6B5C32]" disabled={p.busy} onClick={() => p.onDuplicate(r.uid)}>Duplicate</button>}
              {p.rows.length > 1 && <button type="button" className="min-h-11 px-2 text-sm font-semibold text-[#9A3A2D]" disabled={p.busy} onClick={() => p.onRemove(r.uid)}>Remove</button>}
            </div>
          )}
          {r.fixed !== null ? <div className="text-sm text-[#1F1D1B]">{r.fixed}</div> : (
            <>
              <div className="flex gap-1.5" role="group" aria-label="What kind">
                {KINDS.map(([k, label]) => <button key={k} type="button" aria-pressed={r.kind === k} className={choice(r.kind === k)} disabled={p.busy} onClick={() => r.kind !== k && p.onKind(r.uid, k)}>{label}</button>)}
              </div>
              {r.kind === "RM" && <ItemSearch items={p.items} itemId={r.itemId} load={p.load.items} onRetry={() => p.onRetry("items")} onPick={(itemId) => p.onPatch(r.uid, { itemId })} />}
              {r.lists?.map((l) => (
                <label key={l.key} className="block text-[11px] text-[#6B7280]">
                  {l.label}
                  <select className={field} value={l.value} disabled={p.busy} onChange={(e) => p.onList(r.uid, l.key, e.target.value)}>
                    {!l.options.some((o) => o.value === l.value) && <option value={l.value}>Pick one</option>}
                    {l.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </label>
              ))}
              {r.shelf && (
                <select aria-label="Item" className={field} value={r.itemId} disabled={p.busy} onChange={(e) => p.onPatch(r.uid, { itemId: e.target.value })}>
                  <option value="">Pick the item</option>
                  {r.shelf.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              )}
              {r.kind !== "RM" && <Waiting state={p.load.lists} what="the list" onRetry={() => p.onRetry("lists")} />}
              {r.kind !== "RM" && r.picked && r.picked.qty !== null && <div className="text-[13px] text-[#374151]">On hand: {r.picked.qty} {r.picked.uom}</div>}
              <div className="flex gap-1.5" role="group" aria-label="In or out">
                {([["IN", "+ In"], ["OUT", "− Out"]] as const).map(([d, label]) => <button key={d} type="button" aria-pressed={r.direction === d} className={choice(r.direction === d)} disabled={p.busy} onClick={() => p.onPatch(r.uid, { direction: d })}>{label}</button>)}
              </div>
              <label className="block text-[11px] text-[#6B7280]">
                Quantity
                <input className={field} type="number" inputMode="decimal" min="0" step="0.001" value={r.qty} disabled={p.busy} onFocus={(e) => e.currentTarget.select()} onChange={(e) => p.onPatch(r.uid, { qty: e.target.value })} />
              </label>
              {r.kind === "RM" && r.direction === "IN" && (
                <label className="block text-[11px] text-[#6B7280]">
                  Cost of one (RM)
                  <input className={field} type="number" inputMode="decimal" min="0" step="0.01" defaultValue={r.unitCost ? Number(r.unitCost) / 100 : ""} disabled={p.busy} onChange={(e) => p.onPatch(r.uid, { unitCost: e.target.value === "" ? "" : String(Math.round(Number(e.target.value) * 100)) })} />
                </label>
              )}
              <label className="block text-[11px] text-[#6B7280]">
                Reason
                <select className={field} value={r.reason} disabled={p.busy} onChange={(e) => p.onPatch(r.uid, { reason: e.target.value })}>
                  {p.reasons.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
            </>
          )}
          <input className={field} aria-label="Note" placeholder="Note (if needed)" value={r.notes} disabled={p.busy} onChange={(e) => p.onPatch(r.uid, { notes: e.target.value })} />
          {r.error && <div role="alert" className="text-[13px] font-semibold text-[#9A3A2D]">{r.error}</div>}
        </section>
      ))}
      <div className="flex gap-2">
        <button type="button" className={`${secondary} flex-1`} disabled={p.busy} onClick={p.onAdd}>Add another item</button>
        <button type="button" className={secondary} aria-expanded={more} onClick={() => setMore((v) => !v)}>More</button>
      </div>
      {more && (
        <div className="flex gap-2">
          <button type="button" className={`${secondary} flex-1`} disabled={p.busy} onClick={p.onDamaged}>Damaged piece of an order</button>
          {p.onSet && <button type="button" className={`${secondary} flex-1`} disabled={p.busy} onClick={p.onSet}>Add a whole set</button>}
        </div>
      )}
      {p.canSave === false && <div className="text-sm font-semibold text-[#8A6A12]">Your account can look but not save. Ask a Super Admin if you need to.</div>}
      <button type="button" className="min-h-12 w-full rounded-lg bg-[#6B5C32] text-base font-bold text-white disabled:opacity-40" disabled={p.busy || !p.canSave || p.ready === 0} onClick={p.onSave}>
        {p.busy ? "Saving..." : p.ready > 1 ? `Save ${p.ready} items` : "Save"}
      </button>

      <h2 className="pt-2 text-sm font-bold text-[#1F1D1B]">History, newest first</h2>
      {p.historyDates}
      <Waiting state={p.load.history} what="the history" onRetry={() => p.onRetry("history")} />
      {p.load.history === "ready" && p.history.length === 0 && <div className="text-sm text-[#6B7280]">{p.historyEmpty ?? "No adjustments yet."}</div>}
      {p.history.slice(0, shown).map((h) => (
        <article key={h.id} className="rounded-xl border border-[#E2DDD8] bg-white p-3">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <div className="break-words text-[15px] font-bold text-[#1F1D1B]">{h.code}</div>
              <div className="break-words text-[13px] text-[#6B7280]">{h.name}</div>
            </div>
            <div className={`text-[15px] font-bold ${h.qty > 0 ? "text-[#1E6B3F]" : "text-[#9A3A2D]"}`}>{h.qty > 0 ? `+${h.qty}` : h.qty}</div>
          </div>
          <div className="mt-1 break-words text-[13px] text-[#374151]">{[h.reason, h.when, h.by].filter(Boolean).join(" · ")}</div>
          {h.notes && <div className="break-words text-[13px] text-[#6B7280]">{h.notes}</div>}
          {h.went.map((w) => w.salesOrderId
            ? <Link key={w.key} to={`/sales/${w.salesOrderId}`} className="flex min-h-11 items-center text-sm font-bold text-[#6B5C32] underline">Order {w.text}</Link>
            : <div key={w.key} className="mt-1 text-sm font-semibold text-[#374151]">{w.text}</div>)}
        </article>
      ))}
      {p.history.length > shown && <button type="button" className={`${secondary} w-full`} onClick={() => setShown((n) => n + PAGE)}>Show {Math.min(PAGE, p.history.length - shown)} more</button>}
      {p.history.length <= shown && p.historyOlder}
    </div>
  );
}
