// Racks on the Scan screen: which rack a packed box goes on, and the list of
// boxes to stock in to one rack.
import { useEffect, useState } from "react";
import { Camera } from "lucide-react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { knownRacks, loadRacks } from "./racks";
import { fill } from "./scan-notices";
import type { T } from "./scan-types";
import type { useStockIn } from "./use-stock-in";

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
export function StockInPanel({ t, s, onScan }: { t: T; s: ReturnType<typeof useStockIn>; onScan: () => void }) {
  if (!s.rack) return null;
  const { name, items } = s.rack;
  const count = items.reduce((n, x) => n + x.qty, 0);
  return (
    <div className="space-y-3 rounded-xl border border-[#E8D9A8] bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-lg font-bold leading-relaxed text-[#1F1D1B]">{fill(t("scan.stockInTo"), { rack: name || "…" })}</p>
        <button type="button" onClick={s.close} className="min-h-11 shrink-0 rounded-lg border border-[#D8D2CC] px-3 text-sm font-semibold text-[#5A5550]">
          {t("common.exit")}
        </button>
      </div>
      <p className="text-base leading-relaxed text-[#5A5550]">{t("scan.stockInHow")}</p>
      <button type="button" data-main disabled={s.saving} onClick={onScan} className={`flex min-h-14 w-full items-center justify-center gap-2 rounded-xl border-2 border-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed disabled:opacity-60 ${items.length > 0 ? "text-[#3E6570]" : "bg-[#3E6570] text-white"}`}>
        <Camera className="h-6 w-6 shrink-0" />
        {t("scan.scanNext")}
      </button>
      {items.length > 0 && (
        <ul className="divide-y divide-[#EFEAE5]">
          {items.map((x) => (
            <li key={x.key} className="flex items-center justify-between gap-2 py-2 text-base">
              <span className="min-w-0 break-words">
                <b>{x.name}</b>
                <span className="block text-sm text-[#5A5550]">{x.orderNo ?? t("scan.loose")}</span>
              </span>
              <span className="shrink-0 font-bold tabular-nums">× {x.qty}</span>
            </li>
          ))}
        </ul>
      )}
      {s.note && <p role="status" className={`text-base font-semibold leading-relaxed ${s.note.bad ? "text-[#9A3A2D]" : "text-[#2A6B4A]"}`}>{s.note.text}</p>}
      {items.length > 0 && (
        <button type="button" disabled={s.saving} onClick={() => void s.save()} className="min-h-14 w-full rounded-xl bg-[#3E6570] px-4 py-2 text-lg font-bold leading-relaxed text-white active:bg-[#2F4E58] disabled:opacity-60">
          {s.saving ? t("scan.oneMoment") : fill(t("scan.stockIn"), { n: count })}
        </button>
      )}
    </div>
  );
}
