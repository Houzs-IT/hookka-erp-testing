
// ---------------------------------------------------------------------------
// "Today's problems" (owner 2026-10-17): management opens the dashboard every
// day to see what is wrong, so the things that need someone's action sit above
// the tabs on every tab, each one opening the tab that holds its detail. All
// read the small summary the page itself asks for (SUMMARY_FEED_URL, the
// counts are made on the server) — no extra request. A tile whose tab this role cannot open, or whose
// feed section is not available to it, is not shown.
// ---------------------------------------------------------------------------

import { memo } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { SUMMARY_FEED_URL } from "@/lib/dashboard-feed-urls";
import { FrameTiles } from "@/components/ui/frame-card";
import { TILE_NAMES, TONE, useProblemTiles } from "./use-problem-tiles";

function ProblemsStripImpl({ visibleTabs, onOpen }: { visibleTabs: readonly string[]; onOpen: (tab: string, sub?: string, anchor?: string) => void }) {
  const tiles = useProblemTiles(visibleTabs);
  // Same URL as the hook, so no extra request: only says whether it has answered.
  const { loading } = useCachedJson(SUMMARY_FEED_URL, 300, { retryStale: true });
  if (tiles.length === 0) {
    if (!loading) return null;
    return (
      <section aria-label="Today's problems" className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#6B5C32]">Today's problems</p>
        <FrameTiles labels={TILE_NAMES.filter((t) => visibleTabs.includes(t.tab)).map((t) => t.label)} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" />
      </section>
    );
  }
  return (
    <section aria-label="Today's problems" className="space-y-2">
      <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#6B5C32]">Today's problems</p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {tiles.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => onOpen(t.tab, t.sub, t.anchor)}
            className="min-w-0 rounded-xl bg-white p-3 text-left shadow-[0_1px_3px_rgba(0,0,0,0.08)] transition-shadow hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#6B5C32]"
            style={{ borderTop: `3px solid ${TONE[t.tone].bar}` }}
          >
            <p className="truncate text-xl font-bold tabular-nums" style={{ color: TONE[t.tone].value }}>{t.value}</p>
            <p className="truncate text-xs font-medium text-[#1F1D1B]">{t.label}</p>
            {t.note && <p className="text-[11px] text-[#6B7280]">{t.note}</p>}
            {t.hint && <p className="truncate text-[11px] text-[#9CA3AF]">{t.hint}</p>}
          </button>
        ))}
      </div>
    </section>
  );
}

// Memoised (dashboard memo pass, 2026-12-26): pure render-skip when props are
// unchanged — no visual or behavioural change.
export const ProblemsStrip = memo(ProblemsStripImpl);
