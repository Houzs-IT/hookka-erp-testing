// Stock in to a rack (#52): scan the rack's QR, then the packing stickers one
// after another, then one tap puts them all on that rack. The next rack can be
// scanned right after it. The list itself is lib/scan/rack-list.ts.
import { useCallback } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import type { Taken } from "@/lib/scan/feedback";
import { boxesToSend, type Box, type Post } from "@/lib/scan/rack-list";
import { useRackList } from "@/lib/scan/use-rack-list";
import { knownRacks, loadRacks } from "./racks";
import { useUnsaved } from "@/lib/use-nav-guard";

const nameIn = (racks: { id?: string; rack: string }[], id: string) => racks.find((r) => r.id === id)?.rack ?? "";

async function post(rackLocationId: string, boxes: Box[]): Promise<Post> {
  const res = await workerFetch("/api/worker/rack-bulk-stock-in", {
    method: "POST",
    body: JSON.stringify({ rackLocationId, items: boxesToSend(boxes) }),
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string; gone?: number[] };
  return { ok: res.ok && !!j.ok, error: j.code ?? (res.status >= 500 ? "" : j.error), gone: j.gone };
}

export function useStockIn(workerId: string) {
  const { list, state } = useRackList(`hookka.rackList.${workerId}`, post);
  useUnsaved(state.boxes.length > 0);

  /** The QR of a rack was read. */
  const open = useCallback(
    (rackId: string): Taken => {
      const known = nameIn(knownRacks(), rackId);
      const taken = list.open({ id: rackId, name: known });
      if (!known) {
        void loadRacks().then((racks) => {
          const name = nameIn(racks, rackId);
          if (name) list.name(rackId, name);
          else if (racks.length > 0) list.gone(rackId);
        });
      }
      return taken;
    },
    [list],
  );
  return { list, state, open };
}
export type StockIn = ReturnType<typeof useStockIn>;
