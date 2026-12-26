// The phone Sales list read 50 orders at a time (GET /api/sales-orders?page=).
// Page 1 is a cached read; later pages are added under it. While a new question
// is on the way the last rows stay, and a page that fails is offered again.
import { useEffect, useMemo, useState } from "react";
import { cachedFetchJsonResult, subscribeInvalidation, useCachedJson } from "@/lib/cached-fetch";
import { useKept } from "@/lib/use-so-search";

export const SO_PAGE_SIZE = 50;

type Row = Record<string, unknown>;
type Page = { success?: boolean; data?: Row[]; total?: number };
type Extra = { url: string; rows: Row[]; pages: number; total: number; failed: boolean; busy: boolean };

const fresh = (url: string): Extra => ({ url, rows: [], pages: 1, total: 0, failed: false, busy: false });

/** `query` null = not in use (the screen is on the full list). */
export function useSoPages(query: string | null) {
  const url = query === null ? "" : `/api/sales-orders?${query ? `${query}&` : ""}page=`;
  const first = useCachedJson<Page>(query === null ? null : `${url}1&limit=${SO_PAGE_SIZE}`);
  const page1 = first.data && first.data.success !== false ? first.data : null;
  const shown = useKept(page1);
  const [extra, setExtra] = useState<Extra>(() => fresh(url));
  if (extra.url !== url) setExtra(fresh(url));
  const own = extra.url === url ? extra : fresh(url);

  // An edit drops the cached reads: page 1 is read again, and the later pages with it,
  // so a row changed further down is not left as it was (tablet: list beside the order).
  useEffect(
    () => (query === null ? undefined : subscribeInvalidation(`${url}1&limit=${SO_PAGE_SIZE}`, () => setExtra(fresh(url)))),
    [query, url],
  );

  const rows = useMemo(() => {
    if (!shown) return null;
    // Rows added above push a row onto the next page: keep its first copy.
    const seen = new Set<unknown>();
    return [...(shown.data ?? []), ...(page1 ? own.rows : [])].filter((r) => !seen.has(r.id) && !!seen.add(r.id));
  }, [shown, page1, own.rows]);

  const total = own.pages > 1 ? own.total : page1?.total ?? 0;
  const hidden = page1 && own.pages * SO_PAGE_SIZE < total ? total - (rows?.length ?? 0) : 0;
  // Page 1 of the question now asked failed: what is on screen (if anything) answers an older one.
  const firstFailed = !page1 && !first.loading && (!!first.error || first.data?.success === false);
  const failed = own.failed || firstFailed;

  const load = () => {
    const next = own.pages + 1;
    setExtra((e) => ({ ...e, busy: true, failed: false }));
    void cachedFetchJsonResult<Page>(`${url}${next}&limit=${SO_PAGE_SIZE}`).then((r) => {
      // An answer to a question no longer asked is dropped.
      setExtra((e) =>
        e.url !== url
          ? e
          : r.ok
            ? { ...e, busy: false, pages: next, total: r.data.total ?? 0, rows: [...e.rows, ...(r.data.data ?? [])] }
            : { ...e, busy: false, failed: true },
      );
    });
  };
  return {
    rows,
    hidden,
    failed,
    firstFailed,
    loading: first.loading,
    more: () => { if (!own.busy && !own.failed && hidden > 0) load(); },
    retry: () => { if (own.failed) load(); else first.refresh(); },
  };
}
