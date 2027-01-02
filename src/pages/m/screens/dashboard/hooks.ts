// Hooks every /m dashboard tab uses. A tab needs nothing else to get data.
import { useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { useTodayMY, useOnNewDay } from "@/lib/use-today";
import { invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import { SUMMARY_FEED_URL } from "@/lib/dashboard-feed-urls";
import { monthsForPicker, opensOnToday, rollPeriod, type Period } from "../../../dashboards/dashboard-shared-lib";
import { LEGACY, TAB_SUBS } from "../../../dashboards/dashboard-url-state-lib";
import { useFrozenWhileHidden } from "../../../dashboards/keep-alive";
import { readPeriod, resolvePeriod, writePeriod } from "./dashboard-m-lib";
import type { DashboardFeed } from "./types";

/**
 * What the period picker needs, from the small summary cut of the dashboard feed
 * (the same request as the desktop page's). `months` = months that actually have
 * sales plus the current month, oldest → newest (same list the desktop PeriodPicker is driven by).
 */
export function useDashboardFeed() {
  const r = useCachedJson<DashboardFeed>(SUMMARY_FEED_URL, 300, { retryStale: true });
  const feed = r.data;
  const today = useTodayMY();
  const months = useMemo(
    () => monthsForPicker(feed?.meta?.monthsWithSales ?? feed?.meta?.months ?? [], today),
    [feed, today],
  );
  return { feed, months, latestDay: feed?.summary?.latestDay ?? "", loading: r.loading, error: r.error, refresh: r.refresh };
}

/**
 * The selected period, held in the URL search params (mode / month / from / to
 * / day) so refresh and Back keep the place. `period` is RESOLVED: a bare URL
 * opens on today (on the plain month for the Overview and Sales tabs), an
 * unset or unknown month becomes the newest month with data (Operations › Floor Live opens on today, as the desktop does). Pass it straight to
 * `inPeriod` / `inFocus`. `setPeriod` REPLACES history (Back does not step
 * through every month tap).
 */
export function useDashboardPeriod(months: string[], tab?: string, sub?: string) {
  const [params, setParams] = useSearchParams();
  const raw = useMemo(() => readPeriod(params), [params]);
  const today = useTodayMY();
  const period = useMemo(() => resolvePeriod(raw, months, today, opensOnToday(tab) || (tab === "operations" && sub === "floor")), [raw, months, today, tab, sub]);
  const setPeriod = useCallback(
    (p: Period) => setParams((prev) => writePeriod(prev, p), { replace: true, preventScrollReset: true }),
    [setParams],
  );
  // Left open over midnight: today's figures, and the new month when it is the 1st.
  useOnNewDay((was, now) => {
    invalidateCachePrefix("/api/dashboard/", { byTimer: true });
    const next = rollPeriod(raw, was, now);
    if (next !== raw) setPeriod(next);
  });
  return { period, setPeriod };
}

/**
 * The current tab's sub-tab, held in `?sub=` — the same param and the same
 * keys (TAB_SUBS) as the desktop page, so a link means the same on both. An
 * unknown or missing value resolves to the tab's first sub-tab. `setSub`
 * pushes history (Back walks sub-tabs).
 */
export function useDashboardSub(tab: string) {
  const [params, setParams] = useSearchParams();
  const subs = TAB_SUBS[tab] ?? [];
  // A retired sub-tab (e.g. people:departments) opens where desktop sends it.
  const legacy = LEGACY[`${tab}:${params.get("sub")}`];
  const want = legacy?.[0] === tab ? legacy[1] : params.get("sub");
  const liveSub = subs.find((s) => s.key === want)?.key ?? subs[0]?.key ?? "";
  // Kept-alive hidden tab (DASH-HOP-1): ?sub= belongs to the ACTIVE tab, and a
  // URL change reaches this hook even through the freeze. Hold the last
  // on-screen sub while hidden, or another tab's ?sub= writes would flip this
  // tab's sub-page (and unmount e.g. Floor Live) behind the user's back.
  const sub = useFrozenWhileHidden(liveSub);
  const setSub = useCallback(
    (key: string) => setParams((prev) => { const n = new URLSearchParams(prev); n.set("sub", key); return n; }),
    [setParams],
  );
  return { sub, setSub, subs };
}
