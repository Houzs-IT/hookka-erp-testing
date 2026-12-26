// What this worker finished today, read when Scan opens and after each Complete.
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { workerFetch } from "@/layouts/WorkerLayout";
import { todayYmdMY } from "@/lib/utils";
import { ask, replyOrder, takeUnlessOlder } from "./reply-order";

export type TodaySnapshot = {
  completed: Array<{
    jobCardId: string;
    productCode: string;
    productName: string;
    departmentCode: string;
    estMinutes: number;
    /** This worker's share of the card, and how many of its pieces are theirs. */
    myMinutes?: number;
    piecesWorked?: number;
    totalPieces?: number;
    completedDate: string | null;
    wipLabel?: string;
    wipCode?: string;
    itemCategory?: string;
    sizeLabel?: string;
  }>;
  totals: {
    /** Full hours, OT included. Optional: an older cached response lacks it. */
    totalMinutes?: number;
    workedMinutes: number;
    overtimeMinutes?: number;
    productionMinutes: number;
    effProductionMinutes?: number;
    efficiencyPct: number;
    /** Helper / 杂工 (owner 2026-11-11): no personal efficiency, shown as "—". */
    isHelper?: boolean;
  };
};

const HistoryEnvelope = z.object({ success: z.boolean().optional(), data: z.unknown().optional() }).passthrough();

/** `today` stays null when it cannot be read: the scanner works without it. */
export function useToday() {
  const [today, setToday] = useState<TodaySnapshot | null>(null);
  const order = useRef(replyOrder());
  const loadToday = useCallback(async () => {
    const n = ask(order.current);
    try {
      const d = todayYmdMY();
      const res = await workerFetch(`/api/worker/history?from=${d}&to=${d}`);
      const j = HistoryEnvelope.parse(await res.json());
      if (j.success && takeUnlessOlder(order.current, n)) setToday(j.data as TodaySnapshot);
    } catch {
      /* the figures are an extra on this page */
    }
  }, []);
  /* eslint-disable react-hooks/set-state-in-effect -- read once when Scan opens; the state is set by the answer */
  useEffect(() => {
    void loadToday();
  }, [loadToday]);
  /* eslint-enable react-hooks/set-state-in-effect */
  return { today, loadToday };
}
