// The office reports finished pieces of one or more production orders of a
// department: how many of each line, on which date, by whom. Same rules as the
// phone. Orders go one after the other; one that fails keeps its counts.
import { Fragment, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { useCachedJson } from "@/lib/cached-fetch";
import { todayYmdMY } from "@/lib/utils";
import { isPickableWorker, workerCoversDept } from "@/lib/worker";
import { completeInRounds, type CompleteAnswer, type CompleteTotal } from "@/lib/work-order-complete";
import type { WorkOrderCompleteBody } from "@/lib/work-order-types";
import type { OrderDetail } from "./shared";

type Worker = { id: string; name: string } & Parameters<typeof isPickableWorker>[0] & Parameters<typeof workerCoversDept>[0];
const field = "h-9 rounded-md border border-[#D8D1C3] bg-white px-2 text-sm";

type Result = CompleteTotal & { orderNo: string };

/** `fill`: start with everything that is left, for whole orders at once. */
export function CompletePieces({ orders, fill, onClose, onSaved }: { orders: Pick<OrderDetail, "id" | "orderNo" | "dept" | "lines">[]; fill?: boolean; onClose: () => void; onSaved: () => void }) {
  const { toast } = useToast();
  const { data } = useCachedJson<{ data?: Worker[] }>("/api/workers");
  const [date, setDate] = useState(todayYmdMY());
  const [pic1, setPic1] = useState("");
  const [pic2, setPic2] = useState("");
  const [everyone, setEveryone] = useState(false);
  const all = () => Object.fromEntries(orders.flatMap((o) => o.lines.filter((l) => l.doneQty < l.qty).map((l) => [`${o.id}|${l.lineNo}`, String(l.qty - l.doneQty)])));
  // By order and line.
  const [qty, setQty] = useState<Record<string, string>>(() => (fill ? all() : {}));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(0);
  const [result, setResult] = useState<Result[]>([]);
  const ids = useRef(new Map<string, string>());

  const people = (data?.data ?? []).filter((w) => isPickableWorker(w, date || undefined) && (everyone || workerCoversDept(w, orders[0].dept))).sort((a, b) => a.name.localeCompare(b.name));
  const jobs = orders.map((o) => {
    const open = o.lines.filter((l) => l.doneQty < l.qty);
    return { o, open, lines: open.map((l) => ({ lineNo: l.lineNo, qty: Number(qty[`${o.id}|${l.lineNo}`] || 0) })).filter((l) => l.qty !== 0) };
  });
  const total = jobs.reduce((n, j) => n + j.lines.reduce((m, l) => m + l.qty, 0), 0);
  const wrong = jobs.some((j) => j.lines.some((l) => { const of = j.open.find((x) => x.lineNo === l.lineNo)!; return !Number.isInteger(l.qty) || l.qty < 0 || l.qty > of.qty - of.doneQty; }));

  async function save() {
    setBusy(true); setSaved(0); setResult([]);
    const who = { completedDate: date, pic1Id: pic1, pic2Id: pic2 || null };
    const results: Result[] = [];
    let before = 0;
    for (const { o, lines } of jobs) {
      if (!lines.length) continue;
      const out = await completeInRounds(lines, `${o.id}|${JSON.stringify(who)}`, ids.current, async (part, requestId) => {
        try {
          const body: WorkOrderCompleteBody = { requestId, ...who, lines: part };
          const res = await fetch(`/api/work-orders/${encodeURIComponent(o.id)}/complete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const j = (await res.json()) as CompleteAnswer;
          return res.ok ? j : { error: j.error ?? "Couldn't save." };
        } catch { return { error: "Network problem. Press Complete again: nothing is counted twice." }; }
      }, (n) => setSaved(before + n));
      before += out.completed;
      results.push({ ...out, orderNo: o.orderNo });
      setQty((q) => ({ ...Object.fromEntries(Object.entries(q).filter(([k]) => !k.startsWith(`${o.id}|`))), ...Object.fromEntries(out.left.map((l) => [`${o.id}|${l.lineNo}`, String(l.qty)])) }));
    }
    setBusy(false); setResult(results);
    if (before > 0) { toast.success(`${before} piece${before === 1 ? "" : "s"} completed.`); onSaved(); }
    if (results.every((r) => !r.error && r.refused.length === 0)) onClose();
  }

  const picker = (label: string, value: string, set: (v: string) => void, not: string, none: string) => (
    <label className="text-xs font-medium text-[#6B7280]">{label}
      <select value={value} disabled={busy} onChange={(e) => set(e.target.value)} className={`${field} mt-1 block w-52 text-[#1F1D1B]`}>
        <option value="">{none}</option>
        {people.filter((w) => w.id !== not).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
    </label>
  );
  return (
    <div className="space-y-3 rounded-md border border-[#C9A227] bg-[#FFF8E6] p-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs font-medium text-[#6B7280]">Completion date
          <input type="date" value={date} max={todayYmdMY()} disabled={busy} onChange={(e) => setDate(e.target.value)} className={`${field} mt-1 block text-[#1F1D1B]`} />
        </label>
        {picker("PIC 1", pic1, setPic1, pic2, "Select")}
        {picker("PIC 2", pic2, setPic2, pic1, "None")}
        <label className="flex h-9 items-center gap-1 text-xs text-[#6B7280]"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} />Show all departments</label>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setQty(all())}>Fill in all</Button>
      </div>
      <div className="max-h-80 overflow-auto">
        <table className="w-full min-w-[480px] text-sm"><tbody>{jobs.map(({ o, open }) => (
          <Fragment key={o.id}>
            {orders.length > 1 && <tr><td colSpan={3} className="pt-3 font-semibold text-[#6B5C32]">{o.orderNo}</td></tr>}
            {open.map((l) => { const key = `${o.id}|${l.lineNo}`; return (
              <tr key={key} className="border-t border-[#F0E3B8]">
                <td className="w-10 py-1.5">{l.lineNo}</td>
                <td className="py-1.5"><b className="font-medium">{l.wipCode}</b> <span className="text-[#6B7280]">{l.fabricCode}</span> <span className="text-xs font-medium text-[#9A3A2D]">{l.special}</span></td>
                <td className="w-44 text-right"><input type="number" min={0} max={l.qty - l.doneQty} disabled={busy} aria-label={`Finished pieces of ${o.orderNo} line ${l.lineNo}`} value={qty[key] ?? ""} onChange={(e) => setQty((q) => ({ ...q, [key]: e.target.value }))} className={`${field} w-20 text-right`} /> of {l.qty - l.doneQty} left</td>
              </tr>
            ); })}
          </Fragment>
        ))}</tbody></table>
      </div>
      {result.filter((r) => r.error || r.refused.length > 0).map((r) => (
        <div key={r.orderNo} className="rounded-md bg-[#FBF2F0] p-2 text-sm text-[#9A3A2D]">
          <b>{r.orderNo}: {r.completed} completed.{r.refused.length > 0 && ` ${r.refused.length} not completed:`}</b> {r.error}
          {r.refused.map((x, i) => <p key={i} className="text-xs">Line {x.lineNo}{x.poNo && `, ${x.poNo}`}: {x.reason}</p>)}
        </div>
      ))}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>Close</Button>
        <Button size="sm" disabled={busy || wrong || !total || !date || !pic1} onClick={() => void save()} className="bg-[#6B5C32] text-white hover:bg-[#5a4d2a]">{busy ? `Saving ${saved} of ${total}…` : `Complete ${total || ""} piece${total === 1 ? "" : "s"}`}</Button>
      </div>
    </div>
  );
}
