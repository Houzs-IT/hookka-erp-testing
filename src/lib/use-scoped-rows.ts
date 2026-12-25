// Rows for a set of ids, read in chunks of 100 ids. One hook for the desktop and
// phone Service Cases lists: last good rows stay when a reload fails, and the
// chunks are read again when a save invalidates them, like useCachedJson.
import { useEffect, useMemo, useState } from "react";
import { cachedFetchJsonResult, peekCache, subscribeInvalidation } from "@/lib/cached-fetch";

const CHUNK = 100;

/** `base` + the ids, sorted (stable cache keys), 100 per URL. No ids = no URL. */
export function scopeUrls(base: string, ids: Iterable<string>): string[] {
  const sorted = [...new Set([...ids].filter(Boolean))].sort();
  const urls: string[] = [];
  for (let i = 0; i < sorted.length; i += CHUNK) {
    urls.push(base + sorted.slice(i, i + CHUNK).map(encodeURIComponent).join(","));
  }
  return urls;
}

export type ScopedState<T> = { good: ReadonlyMap<string, T[]>; failed: ReadonlySet<string> };

/** One answer in: good rows replace, a failure keeps what was there (or the stored copy). */
export function settleScoped<T>(
  s: ScopedState<T>,
  url: string,
  r: { ok: boolean; data: { data?: T[] } | null },
): ScopedState<T> {
  const good = new Map(s.good);
  const failed = new Set(s.failed);
  if (r.ok) {
    good.set(url, r.data?.data ?? []);
    failed.delete(url);
  } else {
    if (!good.has(url) && r.data?.data) good.set(url, r.data.data);
    failed.add(url);
  }
  return { good, failed };
}

export function useScopedRows<T>(urls: string[]): { rows: T[]; ready: boolean; failed: boolean } {
  const [state, setState] = useState<ScopedState<T>>({ good: new Map(), failed: new Set() });
  const [tick, setTick] = useState(0);
  const key = urls.join("\n");

  useEffect(() => {
    let cancelled = false;
    for (const url of key ? key.split("\n") : []) {
      void cachedFetchJsonResult<{ data?: T[] }>(url).then((r) => {
        if (!cancelled) setState((s) => settleScoped(s, url, r));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [key, tick]);

  useEffect(() => {
    const offs = (key ? key.split("\n") : []).map((url) =>
      subscribeInvalidation(url, () => setTick((t) => t + 1)),
    );
    return () => offs.forEach((off) => off());
  }, [key]);

  return useMemo(() => {
    const list = key ? key.split("\n") : [];
    // Until the server answers, the stored copy paints at once, as useCachedJson does.
    const rowsOf = (url: string) => state.good.get(url) ?? peekCache<{ data?: T[] }>(url)?.data ?? null;
    return {
      rows: list.flatMap((url) => rowsOf(url) ?? []),
      ready: list.every((url) => rowsOf(url) !== null || state.failed.has(url)),
      failed: list.some((url) => state.failed.has(url)),
    };
  }, [key, state]);
}
