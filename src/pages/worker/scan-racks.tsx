// Racks on the Scan screen: which rack a packed box goes on, and the list of
// boxes to stock in to one rack.
import { useEffect, useState } from "react";
import { Camera, X } from "lucide-react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { fill, rackSaid } from "@/lib/scan/rack-said";
import { knownRacks, loadRacks } from "./racks";
import type { T } from "./scan-types";
import type { StockIn } from "./use-stock-in";

/** After a box is packed, or when its sticker is scanned again. Mount with key={jobCardId}. */
export function RackPicker({ t, jobCardId }: { t: T; jobCardId: string }) {
  const [racks, setRacks] = useState(knownRacks);
  const [listFailed, setListFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [rack, setRack] = useState("");
  const [state, setState] = useState<"" | "saving" | "saved" | "failed">("");

  useEffect(() => {
    let alive = true;
    void loadRacks().then((got) => {
      if (!alive) return;
      setRacks(got);
      setListFailed(got.length === 0);
    });
    return () => {
      alive = false;
    };
  }, [tries]);

  async function save() {
    setState("saving");
    try {
      const res = await workerFetch("/api/worker/packing-rack", {
        method: "POST",
        body: JSON.stringify({ jobCardId, rackingNumber: rack }),
      });
      const j = (await res.json()) as { success?: boolean };
      setState(res.ok && j.success ? "saved" : "failed");
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="mt-4 rounded-xl border border-[#D8D2CC] bg-white p-3 text-left text-[#1F1D1B]">
      {state === "saved" ? (
        <p className="text-lg font-bold leading-relaxed text-[#2A6B4A]">✓ {fill(t("scan.rackSaved"), { rack })}</p>
      ) : (
        <>
          <label className="block text-base font-bold leading-relaxed">
            {t("scan.chooseRack")}
            <span className="mt-1 flex gap-2">
              <select value={rack} onChange={(e) => setRack(e.target.value)} className="h-12 min-w-0 flex-1 rounded-lg border border-[#D8D2CC] bg-white px-2 text-base font-normal">
                <option value="">…</option>
                {racks.map((r) => (
                  <option key={r.rack} value={r.rack}>
                    {r.rack}
                    {r.occupied ? ` ${t("scan.rackInUse")}` : ""}
                  </option>
                ))}
              </select>
              <button type="button" disabled={!rack || state === "saving"} onClick={() => void save()} className="min-h-12 shrink-0 rounded-lg bg-[#3E6570] px-5 text-base font-bold text-white disabled:opacity-50">
                {state === "saving" ? "…" : t("common.save")}
              </button>
            </span>
          </label>
          {state === "failed" && <p role="alert" className="mt-2 text-base font-semibold leading-relaxed text-[#9A3A2D]">{t("scan.rackNotSaved")}</p>}
          {listFailed && (
            <button type="button" onClick={() => setTries((n) => n + 1)} className="mt-2 min-h-11 w-full rounded-lg border border-[#D8D2CC] px-3 py-2 text-base leading-relaxed text-[#9A3A2D]">
              {t("scan.rackListFail")}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Open from the scan of a rack's QR until Exit. */
export function StockInPanel({ t, stock, onScan }: { t: T; stock: StockIn; onScan: () => void }) {
  const { list, state } = stock;
  const { rack, next, boxes, saving, last } = state;
  const [leaving, setLeaving] = useState(false);
  if (!rack) return null;
  const news = last && rackSaid(t, last);
  const said = news && (
    <p role="status" className={`whitespace-pre-line text-base font-semibold leading-relaxed ${news.tone === "ok" ? "text-[#2A6B4A]" : news.tone === "no" ? "text-[#9A3A2D]" : "text-[#5E420C]"}`}>{news.text}</p>
  );

  // The next rack was scanned while boxes still wait for this one.
  if (next) {
    const names = { n: boxes.length, a: rack.name, b: next.name || "…" };
    return (
      <div role="alert" className="space-y-3 rounded-xl border border-[#E8D9A8] bg-[#FAEFCB] p-4 text-[#5E420C]">
        <p className="text-xl font-bold leading-relaxed">{fill(t("scan.rackAsk"), names)}</p>
        {said}
        <button type="button" data-main disabled={saving} onClick={() => void list.saveThenNext().then((went) => went && onScan())} className="min-h-14 w-full rounded-xl bg-[#7A5610] px-4 py-2 text-lg font-bold leading-relaxed text-white active:bg-[#5E420C] disabled:opacity-60">
          {saving ? t("scan.oneMoment") : fill(t("scan.rackAskSave"), names)}
        </button>
        <button type="button" disabled={saving} onClick={() => { list.moveToNext(); onScan(); }} className="min-h-14 w-full rounded-xl border-2 border-[#7A5610] bg-white px-4 py-2 text-lg font-bold leading-relaxed disabled:opacity-60">
          {fill(t("scan.rackAskMove"), names)}
        </button>
        <button type="button" disabled={saving} onClick={list.stay} className="min-h-11 w-full px-4 py-2 text-base font-semibold leading-relaxed disabled:opacity-60">
          {t("common.cancel")}
        </button>
      </div>
    );
  }

  const leave = () => {
    if (boxes.length > 0 && !leaving) return setLeaving(true);
    setLeaving(false);
    list.close();
  };
  return (
    <div className="space-y-3 rounded-xl border border-[#E8D9A8] bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-lg font-bold leading-relaxed text-[#1F1D1B]">{fill(t("scan.stockInTo"), { rack: rack.name || "…" })}</p>
        <button type="button" onClick={leave} className="min-h-11 shrink-0 rounded-lg border border-[#D8D2CC] px-3 text-sm font-semibold text-[#5A5550]">
          {t("common.exit")}
        </button>
      </div>
      {leaving && boxes.length > 0 && <p role="alert" className="text-base font-semibold leading-relaxed text-[#9A3A2D]">{fill(t("scan.rackLeave"), { n: boxes.length })}</p>}
      <p className="text-base leading-relaxed text-[#5A5550]">{t("scan.stockInHow")}</p>
      <button type="button" data-main disabled={saving} onClick={onScan} className={`flex min-h-14 w-full items-center justify-center gap-2 rounded-xl border-2 border-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed disabled:opacity-60 ${boxes.length > 0 ? "text-[#3E6570]" : "bg-[#3E6570] text-white"}`}>
        <Camera className="h-6 w-6 shrink-0" />
        {t("scan.scanNext")}
      </button>
      {boxes.length > 0 && (
        <ul className="divide-y divide-[#EFEAE5]">
          {[...boxes].reverse().map((x) => (
            <li key={x.key} className="flex items-center justify-between gap-2 py-2 text-base">
              <span className="min-w-0 break-words leading-relaxed">
                <b>{x.name || t("scan.batchChecking")}</b>
                {x.name && <span className="block text-sm text-[#5A5550]">{x.orderNo || t("scan.loose")}</span>}
                {x.from && <span className="block text-sm font-semibold text-[#7A5610]">{fill(t("scan.rackFrom"), { rack: x.from })}</span>}
              </span>
              <button type="button" disabled={saving} onClick={() => list.remove(x.key)} aria-label={t("common.cancel")} className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center text-[#8A8680] disabled:opacity-60">
                <X className="h-5 w-5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {said}
      {boxes.length > 0 && (
        <button type="button" disabled={saving} onClick={() => void list.save()} className="min-h-14 w-full rounded-xl bg-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed text-white active:bg-[#2F4E58] disabled:opacity-60">
          {saving ? t("scan.oneMoment") : fill(t("scan.stockIn"), { n: boxes.length })}
        </button>
      )}
    </div>
  );
}
