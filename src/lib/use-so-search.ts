// The order pickers' read: GET /api/sales-orders 20 at a time, searched on the
// server as the person types, instead of the whole list with every line.
import { useState } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { useDebounced } from "../pages/m/lib/use-debounced";

/** `value`, or the last one that was not null. */
export function useKept<T>(value: T | null): T | null {
  const [kept, setKept] = useState(value);
  if (value !== null && value !== kept) setKept(value);
  return value ?? kept;
}

/** `statuses` = the only ones the picker may offer; sent with the search so all 20 rows are usable.
 * `forCase`: number, customer and status only, for people who handle cases but may not open sales orders. */
export function soSearchUrl(search: string, statuses?: readonly string[] | null, limit = 20, forCase = false): string {
  const p = new URLSearchParams();
  if (forCase) p.set("fields", "case");
  if (search) p.set("search", search);
  if (statuses) p.set("statusIs", statuses.join(","));
  p.set("page", "1");
  p.set("limit", String(limit));
  return `/api/sales-orders?${p}`;
}

/**
 * `active` false = the picker is closed or on another source: nothing is read.
 * The last rows stay while the next search is on the way; a failed one says so
 * rather than leaving an older answer to be read as this one.
 */
export function useSoSearch<T>(active: boolean, search: string, statuses?: readonly string[] | null, forCase = false) {
  const typed = search.trim();
  const asked = useDebounced(typed);
  const res = useCachedJson<{ success?: boolean; data?: T[]; total?: number }>(active ? soSearchUrl(asked, statuses, 20, forCase) : null);
  const answer = res.data && res.data.success !== false ? res.data : null;
  const kept = useKept(answer);
  const failed = !answer && !res.loading && (!!res.error || res.data?.success === false);
  const shown = active && !failed ? kept : null;
  return {
    rows: shown?.data ?? null,
    total: shown?.total ?? 0,
    loading: active && !failed && (!answer || asked !== typed),
    failed,
  };
}
