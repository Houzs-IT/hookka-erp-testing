// ---------------------------------------------------------------------------
// Visited-tab keep-alive (DASH-HOP-1, owner 2026-12-26: "hopping between
// dashboard tabs still shows loading").
//
// Switching tabs used to UNMOUNT the old view, so every hop re-ran the whole
// view from scratch (one long task per hop) and any panel whose data was not
// in the SWR cache flashed a skeleton. With KeepAlive, a view the user has
// VISITED stays mounted: the inactive ones are hidden with display:none (the
// `hidden` attribute) and FROZEN — a memo comparator skips every parent-driven
// re-render while inactive, so a hidden tab does zero render work and keeps
// its state, scroll, filters and charts for an instant switch-back. A cache
// clear that reaches a hidden tab is read when the tab is shown again.
//
// Shared by the desktop shell (dashboard-prototype.tsx) and the phone Home
// (m/screens/dashboard/HomeDashboard.tsx, which is what draws the dashboard on
// a phone) so both hop the same way. The
// KeepAlive component itself lives in ./KeepAlive.tsx (fast-refresh rule).
//
// What the freeze CANNOT stop: React context changes reach their consumers
// through a memo bail-out (by design). A hidden component that reads, say,
// useSearchParams still re-renders when the URL changes. TabHiddenContext
// tells such components they are hidden, so they can pause their polling
// (useTabHidden), hold their last on-screen value (useFrozenWhileHidden), or
// retry a dead load the moment they are shown again (useRevalidateOnShow).
// Figures older than five minutes are read again on show: lib/shown-again.ts.
// ---------------------------------------------------------------------------
import { createContext, useContext, useEffect, useRef, useState } from "react";

/** True while the dashboard tab holding this subtree is kept mounted but hidden. */
export const TabHiddenContext = createContext(false);

export function useTabHidden(): boolean {
  return useContext(TabHiddenContext);
}

/**
 * The tabs the user has actually opened this visit. Only these stay mounted —
 * unvisited tabs are never rendered up-front (memory). State, not a ref: the
 * render depends on it (react-hooks/refs).
 */
export function useVisitedTabs<K extends string>(active: K | null | undefined): ReadonlySet<K> {
  const [visited, setVisited] = useState<ReadonlySet<K>>(() => new Set(active ? [active] : []));
  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- visited-tab bookkeeping: guarded, fires once per first visit of a tab, then never again
    setVisited((v) => (v.has(active) ? v : new Set(v).add(active)));
  }, [active]);
  return visited;
}

/**
 * The live value while the tab is on screen; the last on-screen value while it
 * is kept hidden. For values read from shared context (e.g. the URL's ?sub=)
 * that would otherwise change under a hidden tab and make it re-render — or
 * unmount a sub-view — behind the user's back.
 */
export function useFrozenWhileHidden<T>(value: T): T {
  const hidden = useTabHidden();
  const [held, setHeld] = useState(value);
  useEffect(() => {
    if (hidden) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- trailing copy of the on-screen value; settles immediately, only read while the tab is hidden
    setHeld((prev) => (Object.is(prev, value) ? prev : value));
  }, [hidden, value]);
  return hidden ? held : value;
}

/**
 * Re-fetch the moment a kept-alive tab comes back on screen with nothing good
 * to show (`stale`: no data, or the last load failed). A freshly MOUNTED view
 * always fetches, so before keep-alive a hop away and back retried a dead
 * load; this keeps that behaviour without the remount. A tab whose data is
 * fine does nothing here — the hop stays zero-network, unless the figures are
 * older than five minutes (lib/shown-again.ts).
 */
export function useRevalidateOnShow(stale: boolean, refresh: () => void): void {
  const hidden = useTabHidden();
  const prev = useRef(hidden);
  useEffect(() => {
    const was = prev.current;
    prev.current = hidden;
    if (was && !hidden && stale) refresh();
  }, [hidden, stale, refresh]);
}
