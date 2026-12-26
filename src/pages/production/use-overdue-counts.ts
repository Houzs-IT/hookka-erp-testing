// The overdue chips' own clock. They used to be asked again with the sheet every
// 8 s, although the figures behind them move slowly. Now: once a minute while the
// tab is in front, at once when it comes back after more than a minute, and
// shortly after the viewer's own save.
import { useCallback, useEffect, useRef } from "react";
import { subscribeInvalidation, useCachedJson } from "../../lib/cached-fetch";
import { useInterval } from "../../lib/scheduler";

export const OVERDUE_EVERY_MS = 60_000;
// Several cells edited in a row are one question, asked when the typing stops.
export const OVERDUE_AFTER_SAVE_MS = 4_000;
// Every question after a save makes the server recount, so somebody saving a cell
// every few seconds asks no oftener than this.
export const OVERDUE_APART_MS = 20_000;
// After a failed answer: a chip that reads 0 must not stand for a whole minute.
export const OVERDUE_RETRY_MS = 8_000;
// The database proxy keeps a plain read for up to 75 s and a write does not clear
// it (C29), so until then an ordinary question could bring back the figure from
// before the save.
const FRESH_FOR_MS = 90_000;
const LOOK_EVERY_MS = 2_000;

export function useOverdueCounts<T>(url: string | null) {
  const askedAt = useRef(0);
  const dueAt = useRef(0);
  const freshUntil = useRef(0);

  // Runs at every question, whatever caused it (opening, another department, a
  // save's cache clearing), so the minute always counts from the last one.
  const askWith = useCallback(() => {
    const now = Date.now();
    askedAt.current = now;
    dueAt.current = now + OVERDUE_EVERY_MS;
    return now < freshUntil.current ? "fresh=1" : "";
  }, []);
  const { data, refresh, failure, isFetching } = useCachedJson<T>(url, 300, { askWith });

  // Asking again would cancel a recount that is still running.
  useInterval(() => {
    if (url && Date.now() >= dueAt.current && !isFetching()) refresh();
  }, LOOK_EVERY_MS);

  useEffect(() => {
    if (failure) dueAt.current = Math.min(dueAt.current, Date.now() + OVERDUE_RETRY_MS);
  }, [failure]);

  /** The viewer's own save has landed. */
  const afterOwnSave = useCallback(() => {
    const now = Date.now();
    freshUntil.current = now + FRESH_FOR_MS;
    const afterSave = Math.max(now + OVERDUE_AFTER_SAVE_MS, askedAt.current + OVERDUE_APART_MS);
    dueAt.current = Math.min(afterSave, askedAt.current + OVERDUE_EVERY_MS);
  }, []);

  // The batch saves clear the saved lists; useCachedJson asks again by itself.
  useEffect(() => {
    if (!url) return;
    return subscribeInvalidation(url, () => {
      freshUntil.current = Date.now() + FRESH_FOR_MS;
    });
  }, [url]);

  return { data, refresh, afterOwnSave };
}
