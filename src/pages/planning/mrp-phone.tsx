// The MRP page on a phone: what is short first, one card per material, every computer value one tap away. All numbers,
// choices and actions come from the MRP page (mrp.tsx); this file only lays them out.
import { useState, type ReactNode } from "react";

type Tone = "short" | "late" | "coming" | "ok";

export type PhoneLine = {
  key: string;
  order: string;
  facts: [string, string][];
  covered: ReactNode;
  supplier: ReactNode;
  ticked: boolean;
  onTick: (() => void) | null;
};

export type PhoneCard = {
  id: string;
  code: string;
  description: string;
  state: string;
  tone: Tone;
  need: string;
  stock: string;
  onOrder: string;
  short: string;
  needBy: string;
  orderBy: string;
  orderByPast: boolean;
  orders: string;
  supplier: string;
  ticked: boolean;
  onTick: (() => void) | null;
  details: [string, string][];
  lines: PhoneLine[];
};

type Props = {
  loading: boolean;
  failed: string;
  asOf: string;
  refreshing: boolean;
  onRefresh: () => void;
  tabs: { key: string; label: string; short: number }[];
  tab: string;
  setTab: (v: string) => void;
  q: string;
  setQ: (v: string) => void;
  dateType: string;
  setDateType: (v: string) => void;
  from: string;
  setFrom: (v: string) => void;
  to: string;
  setTo: (v: string) => void;
  showNoDate: boolean;
  setShowNoDate: (v: boolean) => void;
  mode: "combined" | "perso";
  setMode: (v: "combined" | "perso") => void;
  onlyShort: boolean;
  setOnlyShort: (v: boolean) => void;
  shortCount: number;
  allCount: number;
  cards: PhoneCard[];
  picked: number;
  busy: boolean;
  onProceed: () => void;
  onLeadTimes: () => void;
  onExport: () => void;
  onExportTab: (() => void) | null;
  unplanned: string[];
  exporting: boolean;
  notes: string[];
};

const TONE: Record<Tone, string> = { short: "text-[#B42318]", late: "text-[#8A6A12]", coming: "text-[#1F4E6B]", ok: "text-[#1E6B3F]" };
const button = "min-h-11 rounded-lg border border-[#D8D1C3] bg-white px-3 text-sm font-semibold text-[#374151] disabled:opacity-50";
const box = "w-full rounded-lg border border-[#D8D1C3] bg-white px-3 text-[#111827]";
const chip = (on: boolean) => `min-h-11 whitespace-nowrap rounded-full border px-4 text-sm font-bold ${on ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#D8D1C3] bg-white text-[#374151]"}`;
const tick = "h-6 w-6 flex-none accent-[#6B5C32]";

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
      {rows.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-[11px] text-[#6B7280]">{k}</dt>
          <dd className="break-words text-[13px] text-[#111827]">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Card({ card, open, onOpen }: { card: PhoneCard; open: boolean; onOpen: () => void }) {
  return (
    <article className="rounded-xl border border-[#E2DDD8] bg-white p-3">
      <div className="flex items-start gap-2.5">
        {card.onTick && <input type="checkbox" className={tick} checked={card.ticked} onChange={card.onTick} aria-label={`Tick ${card.code} to order`} />}
        <div className="min-w-0 flex-1">
          <div className="break-words text-[15px] font-bold text-[#1F1D1B]">{card.code}</div>
          <div className="break-words text-[13px] text-[#6B7280]">{card.description}</div>
        </div>
        <div className={`max-w-[45%] text-right text-[13px] font-bold ${TONE[card.tone]}`}>{card.state}</div>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1 text-center tabular-nums">
        {([["Need", card.need], ["Stock", card.stock], ["On order", card.onOrder], ["Short", card.short]] as const).map(([k, v]) => (
          <div key={k} className="rounded-lg bg-[#FAF8F4] py-1">
            <div className={`text-sm font-bold ${k === "Short" && v !== "—" ? "text-[#B42318]" : "text-[#111827]"}`}>{v === "—" ? "0" : v}</div>
            <div className="text-[11px] text-[#6B7280]">{k}</div>
          </div>
        ))}
      </div>
      <div className="mt-2 text-[13px] text-[#374151]">
        Need by {card.needBy} · {card.orders}
        {card.orderBy && <span className={card.orderByPast ? "font-bold text-[#B42318]" : ""}> · Order by {card.orderBy}</span>}
      </div>
      <div className="text-[13px] text-[#6B7280]">{card.supplier}</div>
      <button type="button" className="min-h-11 text-sm font-bold text-[#6B5C32]" aria-expanded={open} onClick={onOpen}>
        {open ? "Show less" : "Show all details"}
      </button>
      {open && (
        <div className="space-y-2.5">
          <Facts rows={card.details} />
          {card.lines.map((l) => (
            <div key={l.key} className="rounded-lg border border-[#EFEBE3] p-2.5">
              <div className="mb-1.5 flex items-center gap-2.5">
                {l.onTick && <input type="checkbox" className={tick} checked={l.ticked} onChange={l.onTick} aria-label={`Tick ${l.order}`} />}
                <span className="break-words text-sm font-bold text-[#6B5A2E]">{l.order}</span>
              </div>
              <Facts rows={l.facts} />
              <div className="mt-2 text-[11px] text-[#6B7280]">Covered by</div>
              {l.covered}
              <div className="mt-2 text-[11px] text-[#6B7280]">Supplier</div>
              <div className="[&_select]:!h-11 [&_select]:!w-full [&_select]:!max-w-full">{l.supplier}</div>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function MrpPhone(p: Props) {
  const [filters, setFilters] = useState(false);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [showUnplanned, setShowUnplanned] = useState(false);
  const allOpen = p.cards.length > 0 && p.cards.every((c) => open.has(c.id));
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o); if (!n.delete(id)) n.add(id); return n; });
  const active = (p.from || p.to ? 1 : 0) + (p.dateType !== "needBy" ? 1 : 0) + (p.showNoDate ? 0 : 1) + (p.mode === "combined" ? 0 : 1);
  if (p.loading) return <div className="py-16 text-center text-[#6B7280]">Calculating MRP…</div>;
  if (p.failed) {
    return (
      <div className="rounded-xl border border-[#EBC6BF] bg-[#FDF1EF] p-4 text-sm text-[#9A3A2D]">
        {p.failed}
        <button type="button" className={`${button} mt-3 block`} onClick={p.onRefresh}>Try again</button>
      </div>
    );
  }
  return (
    <div className="space-y-2.5 pb-24">
      <div className="flex items-center gap-2 text-xs text-[#6B7280]">
        <span>Calculated {p.asOf}</span>
        <button type="button" className="min-h-11 px-1 font-bold text-[#6B5C32]" onClick={p.onRefresh} disabled={p.refreshing}>{p.refreshing ? "Refreshing…" : "Refresh"}</button>
        <button type="button" className={`${button} ml-auto`} aria-expanded={more} onClick={() => setMore((v) => !v)}>More</button>
      </div>
      {more && (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" className={button} onClick={() => { setMore(false); p.onLeadTimes(); }}>Lead times</button>
          <button type="button" className={button} onClick={p.onExport} disabled={p.exporting}>{p.exporting ? "Exporting…" : "Export to Excel"}</button>
          {p.onExportTab && <button type="button" className={button} onClick={p.onExportTab} disabled={p.exporting}>Export this group</button>}
          <button type="button" className={button} onClick={() => { setMore(false); setOpen(allOpen ? new Set() : new Set(p.cards.map((c) => c.id))); }}>{allOpen ? "Close all details" : "Open all details"}</button>
        </div>
      )}
      <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Material group">
        {p.tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={p.tab === t.key} className={chip(p.tab === t.key)} onClick={() => p.setTab(t.key)}>
            {t.label} {t.short}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <input type="search" className={`${box} h-11 min-w-0 flex-1`} placeholder="Material, order, product…" aria-label="Search" value={p.q} onChange={(e) => p.setQ(e.target.value)} />
        <button type="button" className={button} aria-expanded={filters} onClick={() => setFilters((v) => !v)}>Filter{active ? ` (${active})` : ""}</button>
      </div>
      {filters && (
        <div className="space-y-2 rounded-xl border border-[#E2DDD8] bg-white p-3 text-sm">
          <label className="block">
            Which date
            <select className={`${box} mt-1 h-11`} value={p.dateType} onChange={(e) => p.setDateType(e.target.value)}>
              <option value="needBy">Need-by date</option>
              <option value="due">Customer due date</option>
              <option value="soDate">SO date</option>
            </select>
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block min-w-0">From<input type="date" className={`${box} mt-1 h-11`} value={p.from} onChange={(e) => p.setFrom(e.target.value)} /></label>
            <label className="block min-w-0">To<input type="date" className={`${box} mt-1 h-11`} value={p.to} onChange={(e) => p.setTo(e.target.value)} /></label>
          </div>
          <label className="flex min-h-11 items-center gap-2.5">
            <input type="checkbox" className={tick} checked={p.showNoDate} onChange={(e) => p.setShowNoDate(e.target.checked)} />
            Include orders with no date
          </label>
          <label className="block">
            Purchase orders
            <select className={`${box} mt-1 h-11`} value={p.mode} onChange={(e) => p.setMode(e.target.value === "perso" ? "perso" : "combined")}>
              <option value="combined">Combined: one per supplier</option>
              <option value="perso">Per SO: one per supplier per order</option>
            </select>
          </label>
          <div className="flex gap-2">
            <button type="button" className={button} onClick={() => { p.setFrom(""); p.setTo(""); p.setDateType("needBy"); p.setShowNoDate(true); p.setMode("combined"); }}>Clear</button>
            <button type="button" className={`${button} flex-1`} onClick={() => setFilters(false)}>Show {p.cards.length} rows</button>
          </div>
        </div>
      )}
      <div className="flex gap-2" role="group" aria-label="Which materials">
        <button type="button" className={chip(p.onlyShort)} aria-pressed={p.onlyShort} onClick={() => p.setOnlyShort(true)}>To order {p.shortCount}</button>
        <button type="button" className={chip(!p.onlyShort)} aria-pressed={!p.onlyShort} onClick={() => p.setOnlyShort(false)}>Show all {p.allCount}</button>
      </div>
      {p.cards.map((c) => <Card key={c.id} card={c} open={open.has(c.id)} onOpen={() => toggle(c.id)} />)}
      {p.cards.length === 0 && <div className="py-8 text-center text-sm text-[#6B7280]">{p.allCount ? "Nothing to order here." : "Nothing matches, or no open production order needs material."}</div>}
      {p.notes.map((n) => <div key={n} className="text-xs font-semibold text-[#8A6A12]">{n}</div>)}
      {p.unplanned.length > 0 && (
        <div className="text-xs font-semibold text-[#8A6A12]">
          <button type="button" className="min-h-11 text-left underline" aria-expanded={showUnplanned} onClick={() => setShowUnplanned((v) => !v)}>
            {p.unplanned.length} BOM lines name a material that is not in Raw Materials, so they are not planned. {showUnplanned ? "Hide them" : "See them"}
          </button>
          {showUnplanned && <ul className="list-disc space-y-1 pl-5 font-normal text-[#374151]">{p.unplanned.map((u, i) => <li key={i} className="break-words">{u}</li>)}</ul>}
        </div>
      )}
      {p.picked > 0 && <div data-bulk-bar className="fixed inset-x-3 bottom-[96px] z-40">
        <button type="button" className="h-12 w-full rounded-xl bg-[#6B5C32] text-[15px] font-bold text-white shadow-lg disabled:opacity-100 disabled:bg-[#B9AE95]" disabled={p.busy} onClick={p.onProceed}>
          Proceed PO ({p.picked})
        </button>
      </div>}
    </div>
  );
}
