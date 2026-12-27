// Stock in to a rack (#52): scan the rack's QR, then the packing stickers one
// after another, then one tap puts them all on that rack. The next rack can be
// scanned right after it. The list itself is lib/scan/rack-list.ts.
import { useCallback } from "react";
import { workerFetch } from "@/layouts/WorkerLayout";
import type { Taken } from "@/lib/scan/feedback";
import { boxesToSend, type Box, type Post, type RackEvent } from "@/lib/scan/rack-list";
import { useRackList } from "@/lib/scan/use-rack-list";
import type { Said } from "@/lib/scan/words";
import { workerError } from "@/lib/worker-i18n";
import { knownRacks, loadRacks } from "./racks";
import { fill } from "./scan-notices";
import type { T } from "./scan-types";

const nameIn = (racks: { id?: string; rack: string }[], id: string) => racks.find((r) => r.id === id)?.rack ?? "";

async function post(rackLocationId: string, boxes: Box[]): Promise<Post> {
  const res = await workerFetch("/api/worker/rack-bulk-stock-in", {
    method: "POST",
    body: JSON.stringify({ rackLocationId, items: boxesToSend(boxes) }),
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string; error?: string; gone?: number[] };
  return { ok: res.ok && !!j.ok, error: j.code ?? (res.status >= 500 ? "" : j.error), gone: j.gone };
}

/** What just happened with the rack, in the worker's words. */
export function rackSaid(t: T, e: RackEvent): Said {
  switch (e.what) {
    case "added":
      return { tone: "ok", text: [`✓ ${e.name}`, e.from && fill(t("scan.rackFrom"), { rack: e.from })].filter(Boolean).join("\n") };
    case "already":
      return { tone: "again", text: [t("scan.batchAlready"), e.name].filter(Boolean).join("\n") };
    case "here":
      return { tone: "again", text: `${fill(t("scan.rackHere"), { rack: e.from })}\n${e.name}` };
    case "saved":
      return { tone: "ok", text: `✓ ${fill(t("scan.stockInDone"), { n: e.n, rack: e.rack })}\n${t("scan.rackNext")}` };
    case "failed":
      return { tone: "no", text: e.error === "RACK_GONE" ? t("scan.notFoundTitle") : workerError(t, e.error, t("scan.stockInFail")) };
    case "boxGone":
      return { tone: "no", text: [t("scan.rackBoxGone"), ...e.names].join("\n") };
    case "unknown":
      return { tone: "no", text: `${t("scan.notFoundTitle")}\n${t("scan.notFoundBody")}` };
    case "noRack":
      return { tone: "no", text: t("scan.notFoundTitle") };
    case "full":
      return { tone: "no", text: t("scan.rackFull") };
    case "noLine":
      return { tone: "no", text: `${t("scan.noLineTitle")}\n${t("scan.rackNoLine")}` };
  }
}

export function useStockIn(workerId: string) {
  const { list, state } = useRackList(`hookka.rackList.${workerId}`, post);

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
