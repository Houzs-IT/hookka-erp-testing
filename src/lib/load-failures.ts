// What the open page asked for and did not get. Fed by the one entry every request goes through (api-client.ts), shown
// by LoadNotice in both page shells, so a page that only draws an empty list still says that something is missing.

/** Asked by the page shell itself every minute or so (bell, badges, who is here), not by the page somebody opened. */
export const SHELL_READS =
  /^\/api\/(notifications|shell\/badges|presence|fe-rum|health|auth|assistant|dashboard\/overview\/missed-target|mcp-admin\/me\/approvals\/count|(meetings|it-support)\/unread-count|mail-center\/waiting-count)(\/|$)/;

/** A sticker or a sheet that was just scanned: its card on the worker phone says that no answer came, and offers to try again. */
const SCAN_READS = /^\/api\/worker\/(scan-lookup|work-order)$/;

const missing = new Map<string, number>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const cb of listeners) cb();
};

/** 0 = no answer at all. A refusal (no right, not found, wrong input) is an answer: the page has its own words for it. */
export const isLoadFailure = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/**
 * Requests that are asked again without anybody doing anything (cached-fetch.ts), under their abort signal: is a
 * failure with this status not worth telling yet? The one that ends the trying, or a second missed tick, is told.
 */
export const asksAgain = new WeakMap<AbortSignal, (status: number) => boolean>();

/** `path` without its question mark part: a list asked again with another filter replaces the answer that failed. */
export function noteRead(path: string, askedAt: number, status: number, signal?: AbortSignal | null): void {
  if (SHELL_READS.test(path) || SCAN_READS.test(path)) return;
  if (signal && isLoadFailure(status) && asksAgain.get(signal)?.(status)) return;
  const failedAt = missing.get(path);
  if (isLoadFailure(status)) {
    missing.set(path, performance.now());
    if (failedAt === undefined) tell();
  } else if (failedAt !== undefined && askedAt > failedAt) {
    missing.delete(path);
    tell();
  }
}

export function clearLoadFailures(): void {
  if (missing.size === 0) return;
  missing.clear();
  tell();
}

export function subscribeLoadFailures(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const hasLoadFailures = () => missing.size > 0;

/** For a dashboard panel whose numbers the server left out: the server's own reason is for IT, not for the reader. */
export const NUMBERS_NOT_LOADED =
  "These numbers could not be loaded. Reload in a minute. If it stays like this, you may not have the right to see them.";

/** A phone screen's own "Couldn't load …" message is an alert, so the shell's general line steps aside. */
export const failureRole = (text: string) => (/^(couldn.t|could not) /i.test(text) ? ("alert" as const) : undefined);
