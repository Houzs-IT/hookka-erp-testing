// ---------------------------------------------------------------------------
// report-loader.ts — one load of a finance report for the choice on screen.
//
// Every load ends: figures, or a reason in plain words. "Still working…" after
// 8 s, a failure for no answer / an unreadable page / success:false, and the
// shared schedule for a copy the server is rebuilding (stale-refresh.ts).
// Cancelling (the choice changed) drops any answer still on its way. Nothing
// retries after a failure: the reader presses Try again.
// ---------------------------------------------------------------------------
import { NO_STALE_RUN, STALE_RETRY_DELAYS_MS, planStaleRetry, staleCopyOf } from "./stale-refresh";

export const SLOW_AFTER_MS = 8_000;

export type ReportEvent<T> =
  | { type: "slow" }
  /** `updating`: asking again shortly. `behind`: stopped asking and the copy is still old. */
  | { type: "data"; data: T; builtAt: string | null; updating: boolean; behind: boolean }
  | { type: "error"; message: string };

type Body = { success?: boolean; data?: unknown; error?: unknown; builtAt?: unknown; stale?: unknown };

export function loadReport<T>(url: string, on: (e: ReportEvent<T>) => void): () => void {
  let cancelled = false;
  let run = NO_STALE_RUN;
  let again: ReturnType<typeof setTimeout> | undefined;
  let slow: ReturnType<typeof setTimeout> | undefined;
  const fail = (message: string) => { if (!cancelled) on({ type: "error", message }); };
  const ask = async () => {
    // eslint-disable-next-line no-restricted-syntax -- not a hook; cleared below and on cancel
    slow = setTimeout(() => on({ type: "slow" }), SLOW_AFTER_MS);
    try {
      let res: Response;
      try {
        res = await fetch(url);
      } catch (e) {
        const late = /abort|timeout/i.test((e as { name?: string } | null)?.name ?? "");
        return fail(late ? "The server took too long to answer." : "Could not reach the server.");
      }
      let body: Body;
      try {
        body = (await res.json()) as Body;
      } catch {
        return fail(`The server could not answer (error ${res.status}).`);
      }
      if (cancelled) return;
      if (!body?.success || !body.data) {
        return fail(typeof body?.error === "string" && body.error ? body.error : `The server could not answer (error ${res.status}).`);
      }
      const tries = run.tries;
      const next = planStaleRetry(run, body);
      run = next.run;
      on({
        type: "data",
        data: body.data as T,
        builtAt: typeof body.builtAt === "string" ? body.builtAt : null,
        updating: next.retryInMs !== null,
        behind: next.retryInMs === null && tries >= STALE_RETRY_DELAYS_MS.length && staleCopyOf(body) !== null,
      });
      // eslint-disable-next-line no-restricted-syntax -- not a hook; cleared on cancel
      if (next.retryInMs !== null) again = setTimeout(() => void ask(), next.retryInMs);
    } finally {
      clearTimeout(slow);
    }
  };
  void ask();
  return () => {
    cancelled = true;
    clearTimeout(slow);
    clearTimeout(again);
  };
}

/** "25 Dec, 14:32" (Malaysia time); "" when unreadable. */
export function reportStamp(iso: string | null | undefined): string {
  const ms = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}
