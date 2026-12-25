// A department's job cards on a phone: late first, one card per job, "Mark as done" and the person on the card.
// Rows, saving and permissions come from the production page (index.tsx); this file only lays them out.
import { useState } from "react";
import { byDue, dueWords, inBucket, type DeptBucket } from "./dept-phone-rows";
import type { DeptRow } from "./types";

type Props = {
  name: string;
  rows: DeptRow[];
  today: string;
  emptyText: string;
  waiting: boolean;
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
    ["Due date", row.dueDate ? p.fmtDate(row.dueDate) : ""], ["Rack", row.rack], ["Work order", row.workOrderNo ?? ""], ["Layout", row.layout ?? ""],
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
      {fromStock ? <div className="mt-1 text-[13px] text-[#6B7280]">Taken from stock</div> : <div className="mt-2 flex gap-2">{person(1)}</div>}
      <div className="mt-2 flex gap-2">
        {row.poStatus === "ON_HOLD" && <span className="flex min-h-11 flex-1 items-center text-[13px] text-[#8A6A12]">{row.holdReason ? `On hold: ${row.holdReason}` : "On hold until the order is released"}</span>}
        {canChange && !fromStock && (done
          ? <button type="button" className={button} onClick={() => p.onUndo(row)}>Undo done</button>
          : <button type="button" className="min-h-11 flex-1 rounded-lg bg-[#6B5C32] text-sm font-bold text-white" onClick={() => p.onDone(row)}>Mark as done</button>)}
        <button type="button" className="min-h-11 px-2 text-sm font-bold text-[#6B5C32]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? "Show less" : "Show all details"}</button>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
            {details.map(([k, v]) => (
              <div key={k} className="min-w-0"><dt className="text-[11px] text-[#6B7280]">{k}</dt><dd className="break-words text-[13px] text-[#111827]">{v}</dd></div>
            ))}
          </dl>
          {!fromStock && <div className="flex">{person(2)}</div>}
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
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);
  // Cards marked done here stay in the list, so the tap can be seen and taken back.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const needle = q.trim().toLowerCase();
  const found = p.rows.filter((r) => !needle || [r.soId, r.customerName, r.productCode, r.model, r.colour, r.customerPOId, r.pic1].some((v) => v?.toLowerCase().includes(needle)));
  const count = (b: DeptBucket) => found.filter((r) => inBucket(r, b, p.today)).length;
  const bucket = choice ?? (count("late") ? "late" : "all");
  const list = found.filter((r) => inBucket(r, bucket, p.today) || (touched.has(r.id) && r.status === "COMPLETED")).sort(byDue);
  const props: Props = { ...p, onDone: (r) => { setTouched((s) => new Set(s).add(r.id)); p.onDone(r); } };
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-4 gap-1.5" role="group" aria-label={`${p.name} jobs`}>
        {([["late", "Late"], ["today", "Due today"], ["hold", "On hold"], ["all", "All"]] as const).map(([k, label]) => (
          <button key={k} type="button" aria-pressed={bucket === k} onClick={() => { setChoice(k); setShown(PAGE); }} className={`min-h-14 rounded-lg border px-1 text-center ${bucket === k ? "border-[#6B5C32] bg-[#6B5C32] text-white" : "border-[#D8D1C3] bg-white text-[#374151]"}`}>
            <span className={`block text-lg font-bold ${k === "late" && bucket !== k && count(k) ? "text-[#B42318]" : ""}`}>{count(k)}</span>
            <span className="block text-[11px] font-semibold">{label}</span>
          </button>
        ))}
      </div>
      <input type="search" className="h-11 w-full rounded-lg border border-[#D8D1C3] bg-white px-3 text-[#111827]" placeholder="Order, customer, model, person" aria-label="Search job cards" value={q} onChange={(e) => { setQ(e.target.value); setShown(PAGE); }} />
      {list.slice(0, shown).map((r) => <Card key={r.id} row={r} p={props} />)}
      {list.length > shown && <button type="button" className={`${button} w-full`} onClick={() => setShown((n) => n + PAGE)}>Show {Math.min(PAGE, list.length - shown)} more</button>}
      {list.length === 0 && <div className="py-8 text-center text-sm text-[#6B7280]">{p.waiting || p.rows.length === 0 ? p.emptyText : "No job cards here."}</div>}
    </div>
  );
}
