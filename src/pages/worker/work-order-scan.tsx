// The production order barcode on the phone. The order's own code lists its
// lines, a line's code fills in that line. The worker says how many are
// finished on one or many lines, and the server completes them in one go,
// earliest delivery first.
import { useEffect, useRef, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { useT, workerError } from "@/lib/worker-i18n";
import { completeInRounds, type CompleteAnswer } from "@/lib/work-order-complete";
import { NoticeCard, type Act } from "./scan-cards";
import { LostAnswer, whyLost } from "./lost";
import { countSaved } from "./dept-count-saves";
import { lostNotice, refusalNotice, sheetLostNotice, shortNotice, type Refused } from "./scan-notices";
import type { Result } from "./scan-types";
import { useUnsaved } from "@/lib/use-nav-guard";

type Line = { lineNo: number; wipCode: string; partName: string; sizeLabel: string; fabricCode: string; special?: string; qty: number; doneQty: number };
type Order = { orderNo: string; dept: string; deptName: string; lines: Line[]; lineNo: number | null; workers?: { id: string; name: string }[] };
type Done = { completed: number; refused: { lineNo: number; poNo: string; reason: string }[] };

/** Mount with key={code}: every scan starts fresh. */
export function WorkOrderScan({ code, next, onClose }: { code: string; next: Act; onClose: () => void }) {
  const t = useT();
  const [order, setOrder] = useState<Order | null>(null);
  const [qty, setQty] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unopened, setUnopened] = useState<Extract<Result, { kind: "notice" }> | null>(null);
  const [tries, setTries] = useState(0);
  const [done, setDone] = useState<Done | null>(null);
  // Kept until an answer arrives, so a retry is not counted twice.
  const ids = useRef(new Map<string, string>());
  const [pic2, setPic2] = useState("");
  const [saved, setSaved] = useState(0);
  useUnsaved(!!order && !done);

  useEffect(() => {
    let live = true;
    workerFetch(`/api/worker/work-order?code=${encodeURIComponent(code)}`)
      .then(async (res) => {
        if (res.status === 401 || res.status >= 500) throw new LostAnswer(res.status);
        const j = (await res.json()) as Refused & { data?: Order };
        if (!live) return;
        setUnopened(res.ok && j.data ? null : { kind: "notice", notice: refusalNotice(t, j) });
        if (!res.ok || !j.data) return;
        setOrder(j.data);
        const left = j.data.lines.filter((l) => l.doneQty < l.qty);
        const pick = j.data.lines.find((l) => l.lineNo === j.data!.lineNo) ?? (left.length === 1 ? left[0] : undefined);
        if (pick && pick.doneQty < pick.qty) setQty({ [pick.lineNo]: String(pick.qty - pick.doneQty) });
      })
      .catch((e: unknown) => { if (live) setUnopened({ kind: "notice", notice: sheetLostNotice(t, whyLost(e)) }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per scanned code
  }, [code, tries]);

  const open = (order?.lines ?? []).filter((l) => l.doneQty < l.qty);
  const num = (l: Line) => { const v = qty[l.lineNo]?.trim() ?? ""; return v === "" ? 0 : /^\d+$/.test(v) ? Number(v) : -1; };
  const tooMany = (l: Line) => num(l) < 0 || num(l) > l.qty - l.doneQty;
  const lines = open.filter((l) => num(l) > 0).map((l) => ({ lineNo: l.lineNo, qty: num(l) }));
  const total = lines.reduce((n, l) => n + l.qty, 0), wrong = open.some(tooMany);

  async function complete() {
    if (!lines.length || wrong) return;
    setBusy(true); setError(""); setSaved(0);
    const out = await completeInRounds(lines, `${code}|${pic2}`, ids.current, async (part, requestId) => {
      try {
        const res = await workerFetch("/api/worker/work-order/complete", { method: "POST", body: JSON.stringify({ code, lines: part, requestId, pic2Id: pic2 || null }) });
        if (res.status === 401 || res.status >= 500) throw new LostAnswer(res.status);
        const j = (await res.json()) as CompleteAnswer & Refused;
        if (res.ok) countSaved();
        return res.ok ? j : { error: shortNotice(refusalNotice(t, j)) };
      } catch (e) { return { error: `${lostNotice(t, whyLost(e)).title}\n${t("scan.notSavedTitle")}` }; }
    }, setSaved);
    setBusy(false);
    if (out.error) {
      setError(out.error);
      // What was saved is saved: show only what is left to report.
      if (out.completed > 0) {
        const got = (l: Line) => (lines.find((x) => x.lineNo === l.lineNo)?.qty ?? 0) - (out.left.find((x) => x.lineNo === l.lineNo)?.qty ?? 0) - out.refused.filter((r) => r.lineNo === l.lineNo).length;
        setOrder((o) => o && { ...o, lines: o.lines.map((l) => ({ ...l, doneQty: Math.min(l.qty, l.doneQty + Math.max(0, got(l))) })) });
        setQty(Object.fromEntries(out.left.map((l) => [l.lineNo, String(l.qty)])));
      }
      return;
    }
    setDone({ completed: out.completed, refused: out.refused });
  }

  if (unopened) {
    const again = unopened.notice.button === "again";
    return <NoticeCard t={t} notice={unopened.notice} onClose={onClose} main={again ? { label: t("scan.tryAgain"), onClick: () => { setUnopened(null); setTries((n) => n + 1); } } : next} />;
  }
  const close = <button type="button" onClick={onClose} className="min-h-11 w-full py-2 text-base font-semibold leading-relaxed text-[#5A5550]">{t(done ? "common.back" : "common.cancel")}</button>;
  return (
    <div className="space-y-3 rounded-xl border border-[#E2DDD8] bg-white p-4">
      {order && <p className="text-lg font-bold text-[#1F1D1B]">{order.orderNo} · {order.deptName}</p>}
      {error && <p role="status" className="whitespace-pre-line rounded-lg bg-[#FAEFCB] p-3 text-base font-semibold leading-relaxed text-[#5E420C]">{workerError(t, error)}</p>}
      {!order && <p className="text-base leading-relaxed text-[#5A5550]">{t("scan.oneMoment")}</p>}
      {done ? (
        <>
          {done.completed > 0 && <p className="flex items-center gap-2 text-lg font-semibold text-[#2A6B4A]"><CheckCircle2 className="h-6 w-6" />{t("scan.woDone").replace("{n}", String(done.completed))}</p>}
          {done.refused.length > 0 && (
            <div className="rounded-lg border border-[#E8D9A8] bg-[#FAEFCB] p-3 text-sm text-[#7A5B12]">
              <p className="font-semibold">{t("scan.woNotDone").replace("{n}", String(done.refused.length))}</p>
              {done.refused.map((r, i) => <p key={i} className="mt-1"><b>{r.poNo || `#${r.lineNo}`}</b> {workerError(t, r.reason)}</p>)}
            </div>
          )}
        </>
      ) : order && (open.length === 0 ? <p className="font-semibold text-[#2A6B4A]">{t("scan.woAllDone")}</p> : (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-medium text-[#1F1D1B]">{t("scan.woHowMany")}</p>
            {open.length > 1 && <button type="button" disabled={busy} onClick={() => setQty(Object.fromEntries(open.map((l) => [l.lineNo, String(l.qty - l.doneQty)])))} className="min-h-11 shrink-0 rounded-lg border border-[#3E6570] px-3 py-1 text-base font-semibold leading-relaxed text-[#3E6570]">{t("scan.woFillAll")}</button>}
          </div>
          {order.lines.map((l) => (
            <div key={l.lineNo} className="flex items-center justify-between gap-3 rounded-lg border border-[#E2DDD8] p-3">
              <span className="min-w-0 font-medium text-[#1F1D1B]">{l.wipCode}
                <span className="block text-xs font-normal text-[#5A5550]">{[l.sizeLabel, l.fabricCode].filter(Boolean).join(" · ")}{l.sizeLabel || l.fabricCode ? " · " : ""}{l.doneQty} / {l.qty}</span>
                {l.special && <span className="block text-sm font-semibold text-[#9A3A2D]">{l.special}</span>}
                {tooMany(l) && l.doneQty < l.qty && <span className="block text-xs font-normal text-[#9A3A2D]">{t("scan.woMax").replace("{n}", String(l.qty - l.doneQty))}</span>}
              </span>
              {l.doneQty >= l.qty ? <CheckCircle2 className="h-6 w-6 shrink-0 text-[#2A6B4A]" /> :
                <input type="number" inputMode="numeric" min={0} max={l.qty - l.doneQty} aria-label={`${t("scan.woHowMany")} ${l.wipCode}`} value={qty[l.lineNo] ?? ""} disabled={busy} onChange={(e) => setQty((q) => ({ ...q, [l.lineNo]: e.target.value }))} className="h-12 w-20 shrink-0 rounded-lg border border-[#D8D1C3] px-2 text-center text-xl font-bold tabular-nums" />}
            </div>
          ))}
          {(order.workers?.length ?? 0) > 0 && (
            <label className="block text-sm font-medium text-[#1F1D1B]">{t("scan.woSecond")}
              <select value={pic2} disabled={busy} onChange={(e) => setPic2(e.target.value)} className="mt-1 h-12 w-full rounded-lg border border-[#D8D1C3] bg-white px-3 text-base">
                <option value="">{t("scan.woAlone")}</option>
                {order.workers!.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </label>
          )}
          <button type="button" disabled={busy || !total || wrong} onClick={() => void complete()} className="h-14 w-full rounded-lg bg-[#3E6570] text-lg font-semibold text-white disabled:opacity-60">{busy ? (saved ? `${saved} / ${total}` : t("common.loading")) : `${t("scan.complete")}${total ? ` (${total})` : ""}`}</button>
        </>
      ))}
      {close}
    </div>
  );
}
