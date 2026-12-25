// A department's job cards on a phone: late first, one card per job, "Mark as done" and the person on the card.
// Finished jobs are under "Done", newest first, where a mistake is taken back.
// Rows, saving and permissions come from the production page (index.tsx); this file only lays them out.
import { useEffect, useState } from "react";
import { byDone, byDue, dueWords, inBucket, isOpenCard, scanWords, type DeptBucket } from "./dept-phone-rows";
import type { DeptRow } from "./types";

type Props = {
  name: string;
  rows: DeptRow[];
  today: string;
  emptyText: string;
  waiting: boolean;
  unread: boolean;
  search: string;
  onSearch: (typed: string) => void;
  onShown: (rows: DeptRow[]) => void;
  /** Names of the departments that must finish first; empty when the job can start. */
  waitingFor: (row: DeptRow) => string[];
  /** Rack places; null on departments without racks. */
  racks: { label: string; occupied: boolean; occupant?: string | null }[] | null;
  onRack: (row: DeptRow, rack: string) => void;
  onDue: (row: DeptRow, date: string) => void;
  canEdit: boolean;
  workers: { id: string; name: string }[];
  fmtDate: (iso: string) => string;
  onDone: (row: DeptRow) => void;
  onUndo: (row: DeptRow) => void;
  onPerson: (row: DeptRow, slot: 1 | 2, name: string) => void;
  onSent: (row: DeptRow) => void;
  onOpenOrder: (row: DeptRow) => void;
};

const PAGE = 50;
const input = "mt-0.5 block h-11 w-full rounded-lg border border-[#D8D1C3] bg-white px-2 text-[#111827]";
const button = "min-h-11 rounded-lg border border-[#D8D1C3] bg-white px-3 text-sm font-semibold text-[#374151]";
const STATE: Record<string, [string, string]> = {
  WAITING: ["Waiting", "text-[#6B7280]"],
  IN_PROGRESS: ["In progress", "text-[#1F4E6B]"],
  PAUSED: ["Paused", "text-[#8A6A12]"],
  BLOCKED: ["Blocked", "text-[#B42318]"],
  COMPLETED: ["Done", "text-[#1E6B3F]"],
  TRANSFERRED: ["Done", "text-[#1E6B3F]"],
};

function Card({ row, p }: { row: DeptRow; p: Props }) {
  const [open, setOpen] = useState(false);
  const done = row.status === "COMPLETED" || row.status === "TRANSFERRED";
  const fromStock = !!row.finishedFromStock || !!row.fromDeadStock;
  // A held order takes no changes until it is released, so no button offers one.
  const canChange = p.canEdit && row.poStatus !== "ON_HOLD";
  const [state, tone] = row.poStatus === "ON_HOLD" ? ["On hold", "text-[#8A6A12]"] : (STATE[row.status] ?? [row.status, "text-[#6B7280]"]);
  const due = dueWords(row.dueDate, p.today, p.fmtDate);
  const blockedBy = done ? [] : p.waitingFor(row);
  const scanned = scanWords(row);
  const person = (slot: 1 | 2) => {
    const current = slot === 1 ? row.pic1 : row.pic2;
    return (
      <label className="block min-w-0 flex-1 text-[11px] text-[#6B7280]">
        {slot === 1 ? "Person" : "Second person"}
        <select className="mt-0.5 h-11 w-full rounded-lg border border-[#D8D1C3] bg-white px-2 text-[#111827]" value={current} disabled={!canChange || fromStock} onChange={(e) => p.onPerson(row, slot, e.target.value)}>
          <option value="">No one yet</option>
          {current && !p.workers.some((w) => w.name === current) && <option value={current}>{current}</option>}
          {p.workers.map((w) => <option key={w.id} value={w.name}>{w.name}</option>)}
        </select>
      </label>
    );
  };
  const details: [string, string][] = ([
    ["Customer PO", row.customerPOId], ["Customer ref", row.customerRef], ["Customer SO", row.customerSO], ["State", row.customerState],
    ["Type", row.category], ["Part", row.wip], ["Gap", row.gap], ["Divan", row.divan], ["Leg", row.leg], ["Total height", row.totalHeight],
    ["Special order", row.specialOrder], ["On hold because", row.holdReason], ["Customer delivery", row.customerDeliveryDate ? p.fmtDate(row.customerDeliveryDate) : ""],
    ["Due date", !canChange && row.dueDate ? p.fmtDate(row.dueDate) : ""], ["Rack", !canChange || !p.racks ? row.rack : ""],
    ["Done on", done && row.completedDate ? p.fmtDate(row.completedDate) : ""], ["Work order", row.workOrderNo ?? ""], ["Layout", row.layout ?? ""],
    ["Sent to floor", row.distributedAt ? `Yes${row.distributedBy ? `, by ${row.distributedBy}` : ""}` : "Not yet"],
  ] as [string, string][]).filter(([, v]) => v);
  return (
    <article className="rounded-xl border border-[#E2DDD8] bg-white p-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="break-words text-[15px] font-bold text-[#1F1D1B]">{row.soId}</div>
          <div className="break-words text-[13px] text-[#6B7280]">{row.customerName}</div>
        </div>
        <div className="text-right">
          <div className={`text-[13px] font-bold ${done ? "text-[#1E6B3F]" : due.endsWith("late") ? "text-[#B42318]" : "text-[#374151]"}`}>{done ? "Done" : due}</div>
          <div className={`text-[13px] ${tone}`}>{state}</div>
        </div>
      </div>
      <div className="mt-1.5 break-words text-[13px] text-[#111827]">
        {[row.productCode || row.model, row.size, row.colour].filter(Boolean).join(" · ")} · Qty {row.qty}{row.piecesToCut > 1 ? ` (${row.piecesToCut} pieces)` : ""}
      </div>
      {blockedBy.length > 0 && <div className="mt-1 text-[13px] font-semibold text-[#8A6A12]">Waiting for {blockedBy.join(", ")} first</div>}
      {scanned && <div className="mt-1 text-[13px] font-semibold text-[#8A6A12]">{scanned}</div>}
      {fromStock ? <div className="mt-1 text-[13px] text-[#6B7280]">Taken from stock</div> : <div className="mt-2 flex gap-2">{person(1)}</div>}
      <div className="mt-2 flex gap-2">
        {row.poStatus === "ON_HOLD" && <span className="flex min-h-11 flex-1 items-center text-[13px] text-[#8A6A12]">{row.holdReason ? `On hold: ${row.holdReason}` : "On hold until the order is released"}</span>}
        {canChange && !fromStock && !done && <button type="button" className="min-h-11 flex-1 rounded-lg bg-[#6B5C32] text-sm font-bold text-white" onClick={() => p.onDone(row)}>Mark as done</button>}
        <button type="button" className="min-h-11 px-2 text-sm font-bold text-[#6B5C32]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Show less" : "Show all details"}</button>
        {/* On the right, clear of where "Mark as done" was pressed, so a second press does not take it back. */}
        {canChange && !fromStock && done && <button type="button" className={`${button} ml-auto`} onClick={() => p.onUndo(row)}>Undo done</button>}
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
            {details.map(([k, v]) => (
              <div key={k} className="min-w-0"><dt className="text-[11px] text-[#6B7280]">{k}</dt><dd className="break-words text-[13px] text-[#111827]">{v}</dd></div>
            ))}
          </dl>
          {!fromStock && <div className="flex">{person(2)}</div>}
          {canChange && (
            <label className="block text-[11px] text-[#6B7280]">
              Due date
              <input type="date" className={input} value={row.dueDate.slice(0, 10)} onChange={(e) => p.onDue(row, e.target.value)} />
            </label>
          )}
          {canChange && p.racks && (
            <label className="block text-[11px] text-[#6B7280]">
              Rack
              <select className={input} value={row.rack || ""} onChange={(e) => p.onRack(row, e.target.value)}>
                <option value="">No rack yet</option>
                {p.racks.map((r) => <option key={r.label} value={r.label}>{r.label}{r.occupied && r.label !== row.rack ? ` (${r.occupant || "used"})` : ""}</option>)}
              </select>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {canChange && <button type="button" className={button} onClick={() => p.onSent(row)}>{row.distributedAt ? "Take back Sent" : "Mark as sent to floor"}</button>}
            {(row.salesOrderId || row.consignmentOrderId) && <button type="button" className={button} onClick={() => p.onOpenOrder(row)}>Open the order</button>}
          </div>
        </div>
      )}
    </article>
  );
}

export function DeptPhone(p: Props) {
  const [choice, setChoice] = useState<DeptBucket | null>(null);
  const [shown, setShown] = useState(PAGE);
  // Cards marked done or taken back here stay in the list, so the tap can be seen.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const needle = p.search.trim().toLowerCase();
  const found = p.rows.filter((r) => !needle || [r.soId, r.salesOrderNo, r.customerName, r.productCode, r.model, r.colour, r.customerPOId, r.customerSO, r.workOrderNo, r.pic1].some((v) => v?.toLowerCase().includes(needle)));
  // Nothing read yet: a dash, never 0.
  const unknown = p.rows.length === 0 && (p.waiting || p.unread);
  const count = (b: DeptBucket) => found.filter((r) => inBucket(r, b, p.today)).length;
  // A search shows every match, finished ones too, until a tile is pressed.
  const bucket = choice ?? (needle ? null : count("late") ? "late" : "all");
  const list = found
    .filter((r) => !bucket || inBucket(r, bucket, p.today) || touched.has(r.id))
    .sort(bucket === "done" ? byDone : byDue);
  // Stickers and print under "More" follow what is listed, as they follow the sheet on the computer.
  const stickerRows = choice || needle ? list : found.filter(isOpenCard);
  const stickerIds = stickerRows.map((r) => r.id).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the ids say when the rows changed
  useEffect(() => p.onShown(stickerRows), [stickerIds]);
  const touch = (r: DeptRow) => setTouched((s) => new Set(s).add(r.id));
  const props: Props = { ...p, onDone: (r) => { touch(r); p.onDone(r); }, onUndo: (r) => { touch(r); p.onUndo(r); } };
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-5 gap-1.5" role="group" aria-label={`${p.name} jobs`}>
        {([["late", "Late"], ["today", "Due today"], ["hold", "On hold"], ["all", "All"], ["done", "Done"]] as const).map(([k, label]) => (
          <button key={k} type="button" aria-pressed={bucket === k} onClick={() => { setChoice(k); setShown(PAGE); setTouched(new Set()); }} className={`min-h-14 rounded-lg border px-0.5 text-center ${bucket === k ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#D8D1C3] bg-white text-[#374151]"}`}>
            <span className={`block text-lg font-bold ${k === "late" && bucket !== k && count(k) ? "text-[#B42318]" : ""}`}>{unknown ? "-" : count(k)}</span>
            <span className="block text-[11px] font-semibold">{label}</span>
          </button>
        ))}
      </div>
      <input type="search" className="h-11 w-full rounded-lg border border-[#D8D1C3] bg-white px-3 text-[#111827]" placeholder="Order, customer, model, person" aria-label="Search job cards" value={p.search} onChange={(e) => { p.onSearch(e.target.value); setChoice(null); setShown(PAGE); }} />
      {bucket === "done" && <div className="text-[13px] text-[#6B7280]">An order finished long ago is not listed. Search its number.</div>}
      {list.slice(0, shown).map((r) => <Card key={r.id} row={r} p={props} />)}
      {list.length > shown && <button type="button" className={`${button} w-full`} onClick={() => setShown((n) => n + PAGE)}>Show {Math.min(PAGE, list.length - shown)} more</button>}
      {list.length === 0 && <div className="py-8 text-center text-sm text-[#6B7280]">{p.waiting || p.unread || needle || p.rows.length === 0 ? p.emptyText : "No job cards here."}</div>}
    </div>
  );
}
