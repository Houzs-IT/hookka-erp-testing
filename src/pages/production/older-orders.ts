// "Show older": finished, transferred and cancelled orders under the open ones,
// newest first, a page a click. The pages are read once and kept: only the open
// list is polled. What the operator changes in an older row is kept here too, or
// the next poll would bring back the row as it was loaded.
import { useCallback, useEffect, useRef, useState } from "react";
import { useInterval } from "../../lib/scheduler";
import type { ProductionOrder } from "./types";

export const OLDER_PAGE = 500;
const REREAD_AT_ONCE = 100;
const REREAD_RETRY_MS = 8_000;
const FINISHED = new Set<string>(["COMPLETED", "TRANSFERRED", "CANCELLED"]);

/** The open orders first. An order in both lists shows once, as the open list has it. */
export function withOlder<T extends { id: string }>(open: T[], older: T[]): T[] {
  if (older.length === 0) return open;
  const ids = new Set(open.map((o) => o.id));
  return [...open, ...older.filter((o) => !ids.has(o.id))];
}

/** The older orders held by the page. */
export function createOlderBook<T extends { id: string; status: string }>() {
  let rows = new Map<string, T>();
  let next: string | null = null;
  let seen = new Map<string, T>();
  let open: { url: string; rows: T[]; ids: Set<string> } | null = null;
  const gone = new Set<string>();
  return {
    rows: (): T[] => [...rows.values()],
    has: (id: string) => rows.has(id),
    next: () => next,
    addPage(page: T[], cursor: string | null) {
      for (const o of page) rows.set(o.id, o);
      next = cursor;
    },
    /** The rows on screen: an older one that changed there replaces the loaded one. */
    keepEdits(shown: T[]) {
      const now = new Map<string, T>();
      for (const o of shown) {
        now.set(o.id, o);
        if (rows.has(o.id) && seen.get(o.id) !== o) rows.set(o.id, o);
      }
      seen = now;
    },
    /** A new copy of the open list. Whatever left it since the last copy is read again:
     *  an order cancelled now belongs among the older ones, above the pages read so far. */
    openList(url: string, list: T[]) {
      if (open?.rows === list) return;
      const ids = new Set(list.map((o) => o.id));
      if (open?.url === url) for (const id of open.ids) if (!ids.has(id)) gone.add(id);
      for (const id of ids) gone.delete(id);
      open = { url, rows: list, ids };
    },
    gone: () => [...gone],
    /** The answer for some orders that had left the open list. */
    reread(asked: string[], found: T[]) {
      for (const id of asked) gone.delete(id);
      const late = found.filter((o) => FINISHED.has(o.status));
      if (late.length > 0) rows = new Map([...late.map((o) => [o.id, o] as const), ...[...rows].filter(([id]) => !late.some((o) => o.id === id))]);
      return late.length;
    },
  };
}

type Reply = { success?: boolean; data?: ProductionOrder[]; nextCursor?: string | null };

async function ask(url: string, signal?: AbortSignal): Promise<Reply & { data: ProductionOrder[] }> {
  const res = await fetch(url, { signal });
  const body = res.ok ? ((await res.json()) as Reply) : null;
  if (body?.success !== true || !Array.isArray(body.data)) throw new Error(`older orders: ${res.status}`);
  return { ...body, data: body.data };
}

/**
 * `query` is the list's address with its filters and without a page; null = off.
 * Another query starts again with its own first page.
 */
export function useOlderOrders(query: string | null, openUrl: string | null, openRows: ProductionOrder[] | null, shown: ProductionOrder[]) {
  const book = useRef<ReturnType<typeof createOlderBook<ProductionOrder>>>(null!);
  if (book.current === null) book.current = createOlderBook();
  const running = useRef<AbortController | null>(null);
  const rereading = useRef(false);
  const lastOpen = useRef<{ url: string; rows: ProductionOrder[] } | null>(null);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<"loading" | "more" | "failed" | "all">("loading");

  const showMore = useCallback(async () => {
    if (!query || running.current) return;
    const mine = new AbortController();
    running.current = mine;
    const into = book.current;
    setState("loading");
    const from = into.next();
    try {
      const page = await ask(`${query}&history=1&limit=${OLDER_PAGE}${from ? `&before=${encodeURIComponent(from)}` : ""}`, mine.signal);
      if (running.current !== mine) return;
      into.addPage(page.data, page.nextCursor ?? null);
      setVersion((n) => n + 1);
      setState(page.nextCursor ? "more" : "all");
    } catch (err) {
      if (running.current !== mine) return;
      console.error("[older orders] load failed", err);
      setState("failed");
    } finally {
      if (running.current === mine) running.current = null;
    }
  }, [query]);

  useEffect(() => {
    book.current = createOlderBook();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the pages of the former query leave the screen
    setVersion((n) => n + 1);
    void showMore();
    return () => {
      running.current?.abort();
      running.current = null;
    };
  }, [showMore]);

  const rereadGone = useCallback(async () => {
    const into = book.current;
    if (!query || rereading.current || into.gone().length === 0) return;
    rereading.current = true;
    try {
      while (book.current === into && into.gone().length > 0) {
        const ids = into.gone().slice(0, REREAD_AT_ONCE);
        const { data } = await ask(`${query}&scope=${ids.map(encodeURIComponent).join(",")}`);
        if (into.reread(ids, data) > 0 && book.current === into) setVersion((n) => n + 1);
      }
    } catch (err) {
      console.error("[older orders] read again failed", err); // the timer below tries again
    } finally {
      rereading.current = false;
    }
  }, [query]);

  useEffect(() => {
    if (!openUrl || !openRows) return;
    // For one render after the address changed, the rows are still the former list's.
    if (lastOpen.current?.rows === openRows && lastOpen.current.url !== openUrl) return;
    lastOpen.current = { url: openUrl, rows: openRows };
    if (!query) return;
    book.current.openList(openUrl, openRows);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- it sets state only after the server's answer
    void rereadGone();
  }, [query, openUrl, openRows, rereadGone]);
  useInterval(() => void rereadGone(), query ? REREAD_RETRY_MS : null);

  useEffect(() => {
    book.current.keepEdits(shown);
  }, [shown, query]);

  return {
    state,
    /** Goes up when `rows()` changes for another reason than an edit on screen. */
    version,
    rows: useCallback(() => book.current.rows(), []),
    has: useCallback((id: string) => book.current.has(id), []),
    showMore,
  };
}
