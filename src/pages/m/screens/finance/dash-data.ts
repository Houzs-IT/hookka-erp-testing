// The Finance Dashboard's period data (hook), shared by the Dashboard body and the tabs that host it.
import { useOnNewDay } from "@/lib/use-today";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import { dashPeriods } from "@/lib/finance-chart-look";
import { phoneDashMonths } from "./m-finance-lib";
import type { DashFullRow } from "./DashSections";

type DashResp = { success?: boolean; error?: string; data?: { rows: DashFullRow[] } };

export type DashMode = "m" | "q";

/** The Dashboard's period data, read once by whoever hosts the Dashboard body (the screen's tabs, or Home): the monthly
 *  payload (and the quarterly one when asked), the periods that have happened, and the figures' freshness. */
export function useDashPeriods(mode: DashMode, pick: string | null, enabled = true) {
  const quarter = mode === "q";
  // retryStale: when the server first answers with its older copy (e.g. right after a Forecast save), keep it up with
  // "Updating…" and ask again until the new figures arrive (owner 2026-11-10; src/lib/stale-refresh.ts).
  const month = useCachedJson<DashResp>(enabled ? "/api/accounting/dashboard?granularity=month&periods=12" : null, undefined, { retryStale: true });
  const qtr = useCachedJson<DashResp>(enabled && quarter ? "/api/accounting/dashboard?granularity=quarter&periods=8" : null, undefined, { retryStale: true });
  // Left open over midnight: the new month is in the server's list, not in the one kept here.
  useOnNewDay(() => invalidateCachePrefix("/api/accounting/dashboard", { byTimer: true }));
  const cur = quarter ? qtr : month;
  const rows = cur.data?.success ? cur.data.data?.rows ?? [] : [];
  const monthRows = month.data?.success ? month.data.data?.rows ?? [] : [];
  // The periods shown: the last four that have happened.
  const periods = quarter ? dashPeriods(rows, { span: 12, granularity: "quarter", explicit: false }) : phoneDashMonths(rows);
  const at = pick === null ? -1 : periods.findIndex((p) => p.key === pick);
  const sel = at >= 0 ? at : periods.length - 1;
  return { ...cur, quarter, rows, monthRows, periods, sel, url: quarter ? "/api/accounting/dashboard?granularity=quarter&periods=8" : "/api/accounting/dashboard?granularity=month&periods=12" };
}

