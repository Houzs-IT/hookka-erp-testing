// Stock in to one rack (#52): scan the rack's QR, then the packing stickers one
// by one, then one tap puts them all on that rack.
import { useCallback, useEffect, useRef, useState } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import { workerError } from "@/lib/worker-i18n";
import { knownRacks, loadRacks } from "./racks";
import { fill } from "./scan-notices";
import type { T } from "./scan-types";

/** `poId` = an order of ours; without it a loose item with a printed name. */
export type StockInItem = { key: string; name: string; productCode: string; poId?: string; orderNo?: string };
type Open = { rackId: string; name: string; items: (StockInItem & { qty: number })[] };

const nameIn = (racks: { id?: string; rack: string }[], id: string) => racks.find((r) => r.id === id)?.rack;

/** `onUnknown` = the rack's QR was read, but no rack of ours has that id. */
export function useStockIn(t: T, onUnknown: () => void) {
  const [rack, setRack] = useState<Open | null>(null);
  const [note, setNote] = useState<{ text: string; bad?: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  // The scan handler is made once and reads the rack as it is now.
  const now = useRef(rack);
  useEffect(() => {
    now.current = rack;
  }, [rack]);

  const isOpen = useCallback(() => now.current !== null, []);
  const open = useCallback((rackId: string) => {
    setNote(null);
    const before = now.current;
    const name = nameIn(knownRacks(), rackId) ?? "";
    setRack((r) => (r?.rackId === rackId ? r : { rackId, name, items: r?.items ?? [] }));
    if (name) return;
    void loadRacks().then((racks) => {
      const found = nameIn(racks, rackId);
      if (found) setRack((r) => (r?.rackId === rackId ? { ...r, name: found } : r));
      else if (racks.length > 0) {
        // The rack that was open before, with what was scanned for it.
        setRack((r) => (r?.rackId === rackId ? before : r));
        onUnknown();
      }
    });
  }, [onUnknown]);
  const add = useCallback((item: StockInItem) => {
    setNote(null);
    setRack((r) => {
      if (!r) return r;
      const same = r.items.some((x) => x.key === item.key);
      return { ...r, items: same ? r.items.map((x) => (x.key === item.key ? { ...x, qty: x.qty + 1 } : x)) : [...r.items, { ...item, qty: 1 }] };
    });
  }, []);
  const close = useCallback(() => {
    setNote(null);
    setRack(null);
  }, []);
  const tell = useCallback((text: string) => setNote({ text, bad: true }), []);

  async function save() {
    if (!rack || rack.items.length === 0) return;
    setSaving(true);
    setNote(null);
    const failed = t("scan.stockInFail");
    try {
      const res = await workerFetch("/api/worker/rack-bulk-stock-in", {
        method: "POST",
        body: JSON.stringify({
          rackLocationId: rack.rackId,
          items: rack.items.map((x) => ({ productCode: x.productCode, productName: x.name, productionOrderId: x.poId, qty: x.qty })),
        }),
      });
      const j = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string };
      if (res.ok && j.ok) {
        const n = rack.items.reduce((sum, x) => sum + x.qty, 0);
        setNote({ text: `✓ ${fill(t("scan.stockInDone"), { n, rack: rack.name })}` });
        setRack({ ...rack, items: [] });
      } else {
        const gone = j.code === "RACK_GONE" ? t("scan.notFoundTitle") : "";
        setNote({ text: gone || (res.status >= 500 ? failed : workerError(t, j.error, failed)), bad: true });
      }
    } catch {
      setNote({ text: failed, bad: true });
    } finally {
      setSaving(false);
    }
  }

  return { rack, note, saving, isOpen, open, add, close, tell, save };
}
