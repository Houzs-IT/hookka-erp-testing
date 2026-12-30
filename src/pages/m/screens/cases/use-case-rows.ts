// Loads the case list + the two bulk lists the desktop's pipeline derivation
// needs (delivery orders and production orders, both SCOPED to the cases' SV
// order ids, chunked at 100 — never the unscoped lists, see service-cases/index.tsx) and
// returns pipeline-derived rows. Same fetches, same cache keys as desktop.
import { useMemo } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { useOlderList } from "@/lib/use-older-list";
import { scopeUrls, useScopedRows } from "@/lib/use-scoped-rows";
import {
  indexBy,
  toRow,
  type CaseRow,
  type DeliveryOrderApi,
  type ProductionOrderApi,
  type ServiceCaseApi,
} from "./case-model";
import { useNow } from "./use-now";
import { useStageTargets } from "./use-stage-targets";

export const CASES_URL = "/api/service-cases";

export function useCaseRows(search = "") {
  const { data, loading, error } = useCachedJson<{ data?: ServiceCaseApi[]; nextCursor?: string | null }>(CASES_URL);
  const list = useOlderList<ServiceCaseApi>(CASES_URL, data, search);
  const cases = list.rows;
  const svIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of cases) for (const o of c.orders ?? []) if (o.isSv && o.id) ids.add(o.id);
    return ids;
  }, [cases]);
  const { rows: scopedPos, ready: posReady, failed: posFailed } = useScopedRows<ProductionOrderApi>(
    useMemo(() => scopeUrls("/api/production-orders?fields=minimal&include=jobCards&scope=", svIds), [svIds]),
  );
  const { rows: scopedDos, ready: dosReady, failed: dosFailed } = useScopedRows<DeliveryOrderApi>(
    useMemo(() => scopeUrls("/api/delivery-orders?fields=case-pipeline&scope=", svIds), [svIds]),
  );

  const now = useNow();
  const stageTargets = useStageTargets();
  const rows = useMemo<CaseRow[]>(() => {
    const dos = indexBy(scopedDos);
    const pos = indexBy(scopedPos);
    return cases.map((c) => toRow({ ...c, orders: c.orders ?? [], affectedProducts: c.affectedProducts ?? [] }, dos, pos, now, stageTargets.targets));
  }, [cases, scopedDos, scopedPos, now, stageTargets.targets]);

  return {
    rows,
    /** Show older / server search; `list.cut` = the rows are not all the cases. */
    list,
    loading: loading && !data,
    error: error && !data ? error : null,
    // Stage / ages are provisional until the delivery + production reads land.
    stageReady: posReady && dosReady,
    // A failed delivery / production read means stage and age may be incomplete — said so, never an endless "updating…".
    stageFailed: posFailed || dosFailed,
    /** Official stage targets: overdue exists only when status === "ready". */
    stageTargets,
    now,
  };
}
