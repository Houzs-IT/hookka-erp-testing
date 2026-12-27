// The way past a capped list (src/api/lib/older-list.ts): "Show older" adds the
// next 500 under the page's own read, and the search box asks the server.
import { useEffect, useMemo, useState } from "react";
import { cachedFetchJsonResult, subscribeInvalidation, useCachedJson } from "@/lib/cached-fetch";
import { useDebounced } from "../pages/m/lib/use-debounced";
import { unionById, withParam } from "./older-rows";

export type ListReply<T> = { success?: boolean; data?: T[]; nextCursor?: string | null };

// One empty list for all: a new one each render would make `rows` new each render.
const NONE: never[] = [];

type Later<T> = { key: string; run: number; rows: T[]; next: string | null; busy: boolean; failed: boolean };

/** `url` with its first reply, and the older pages added under it. */
function useLaterPages<T extends { id: string }>(url: string | null, first: ListReply<T> | null) {
  const start = first?.nextCursor ?? null;
  // A first page that now ends somewhere else starts the older ones again.
  const key = `${url}|${start}`;
  const [run, setRun] = useState(0);
  const [held, setHeld] = useState<Later<T>>({ key, run, rows: NONE, next: start, busy: false, failed: false });
  const own = held.key === key && held.run === run ? held : { key, run, rows: NONE as T[], next: start, busy: false, failed: false };
  // So does a save: a record further down may be the one that changed.
  useEffect(() => (url ? subscribeInvalidation(url, () => setRun((n) => n + 1)) : undefined), [url]);

  const rows = useMemo(() => unionById(first?.data ?? NONE, own.rows), [first, own.rows]);
  const more = () => {
    if (!url || !own.next || own.busy) return;
    const asked: Later<T> = { ...own, busy: true, failed: false };
    setHeld(asked);
    void cachedFetchJsonResult<ListReply<T>>(withParam(url, "before", own.next)).then((r) => {
      setHeld((h) => {
        if (h.key !== asked.key || h.run !== asked.run) return h;
        if (!r.ok) return { ...h, busy: false, failed: true };
        return { ...h, busy: false, rows: [...h.rows, ...(r.data.data ?? [])], next: r.data.nextCursor ?? null };
      });
    });
  };
  return { rows, next: own.next, busy: own.busy, failed: own.failed, more };
}

/**
 * `url` is the address the page already reads and `first` its reply. While the
 * list is not cut nothing else is read and `rows` is that reply's rows.
 * `alwaysAsk`: a page with no search of its own, which needs the server's
 * answer whether the list is cut or not.
 */
export function useOlderList<T extends { id: string }>(
  url: string,
  first: ListReply<T> | null,
  search = "",
  { alwaysAsk = false }: { alwaysAsk?: boolean } = {},
) {
  const main = useLaterPages<T>(url, first);
  const cut = main.next !== null;
  const typed = search.trim();
  const asked = useDebounced(typed, 300);
  const searchUrl = (cut || alwaysAsk) && asked.length >= 2 ? withParam(url, "q", asked) : null;
  const res = useCachedJson<ListReply<T>>(searchUrl);
  const answer = searchUrl && res.data && res.data.success !== false ? res.data : null;
  const found = useLaterPages<T>(searchUrl, answer);

  const searching = searchUrl !== null && typed.length >= 2;
  const rows = useMemo(() => (searching ? unionById(main.rows, found.rows) : main.rows), [searching, main.rows, found.rows]);
  const active = searching ? found : main;
  return {
    /** Everything held: the loaded pages, plus what the search found. */
    rows,
    /** Only what the server found for the search; null when it was not asked. */
    found: searching ? found.rows : null,
    cut,
    /** The server has answered and `found` is the whole answer. */
    foundAll: searching && !!answer && asked === typed && found.next === null,
    searchPending: searching && (!answer || asked !== typed),
    searchFailed: searching && !answer && !res.loading && (!!res.error || res.data?.success === false),
    hasOlder: active.next !== null,
    loadingOlder: active.busy,
    olderFailed: active.failed,
    showOlder: active.more,
  };
}
