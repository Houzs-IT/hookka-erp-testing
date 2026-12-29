// The orders of one Planning tab, for the computer's page and the phone's screen.
import { useMemo } from "react";
import { useCachedJson } from "./cached-fetch";
import { planningListUrl, unpackOrders, type PlanningPart } from "./planning-list";

/** Asked for from the moment `enabled` is true: a tab nobody opens costs nothing. */
export function usePlanningList<O>(part: PlanningPart, enabled = true, dept?: string | null) {
  const { data, loading, error, refresh } = useCachedJson<{ success?: boolean; data?: unknown }>(enabled ? planningListUrl(part, dept) : null);
  const orders = useMemo(() => unpackOrders<O>(part, data?.data), [part, data]);
  return { orders, reply: data, hasData: !!data?.data, loading: enabled && (loading || (!data && !error)), error, refresh };
}
