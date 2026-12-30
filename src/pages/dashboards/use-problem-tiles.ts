import { useEffect, useMemo, useRef } from "react";
import { cachedAt, invalidateCache, useCachedJson } from "@/lib/cached-fetch";
import { SHOWN_AGAIN_MAX_AGE_MS } from "@/lib/shown-again";
import { todayYmdMY } from "@/lib/utils";
import { deptName } from "./ops-floor-lib";
import { SUMMARY_FEED_URL } from "@/lib/dashboard-feed-urls";
import { LOW_EFF_PCT, type DashboardSummary } from "@/api/lib/dashboard-summary";

// "Today's problems" tiles — shared by the desktop strip (ProblemsStrip.tsx)
// and the phone (/m) strip so both say the same thing.
// The counts are worked out on the server (src/api/lib/dashboard-summary.ts); this
// file gives them their words and colours.
type Feed = { summary?: DashboardSummary | null };

export type Tone = "bad" | "warn" | "ok" | "info";
export type Tile = { key: string; tab: string; sub?: string; anchor?: string; value: string; label: string; hint?: string; tone: Tone; /** The day the tile was computed for (YYYY-MM-DD); "absent" and "eff" only. The phone Home opens the matching Employees drill on it. */ date?: string; /** Says why a tile shows an earlier day than today. */ note?: string };

export const TONE: Record<Tone, { bar: string; value: string }> = {
  bad: { bar: "#DC2626", value: "#B91C1C" },
  warn: { bar: "#C9A24B", value: "#9A7B2E" },
  ok: { bar: "#15803D", value: "#15803D" },
  info: { bar: "#6B5C32", value: "#1F1D1B" },
};

/** Every tile's name and tab, so the desktop strip can name them before the feed answers. */
export const TILE_NAMES = [
  { tab: "operations", label: "Production orders overdue" },
  { tab: "sales", label: "Customer sets overdue" },
  { tab: "people", label: "Not in" },
  { tab: "people", label: "Efficiency" },
  { tab: "service", label: "Service cases overdue" },
] as const;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function earlierDayNote(day: string, today: string): string | undefined {
  return day < today ? `(last working day ${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]})` : undefined;
}

/** The tiles, shared by the desktop strip and the phone (/m) strip so both say the same thing. */
// Four tiles only (owner 2026-10-17: "show overdue order, 几个人没来, 效率,
// service case overdue"): production orders overdue, people not in on the
// latest attendance day, that day's efficiency, service cases overdue. A fifth,
// customer sets overdue (sets not yet dispatched past the customer's date), was
// added 2026-11-05.
/**
 * "Today's problems" and the month list sit above the kept tabs and are always on
 * screen. Opening another tab reads them again when they are older than five
 * minutes, as the tab does with its own figures; the old ones stay meanwhile.
 * Invalidated, not refreshed: the page and the tiles each hold the answer.
 */
export function useSummaryRefresh(view: string | null): void {
  const last = useRef(view);
  useEffect(() => {
    if (last.current === view) return;
    last.current = view;
    const at = cachedAt(SUMMARY_FEED_URL);
    if (at !== null && Date.now() - at > SHOWN_AGAIN_MAX_AGE_MS) invalidateCache(SUMMARY_FEED_URL);
  }, [view]);
}

export function useProblemTiles(visibleTabs: readonly string[]): Tile[] {
  const { data } = useCachedJson<Feed>(SUMMARY_FEED_URL, 300, { retryStale: true });
  const summary = data?.summary;
  return useMemo<Tile[]>(() => {
    if (!summary) return [];
    const out: Tile[] = [];
    const late = summary.overdueOrders;
    if (late) {
      out.push({
        key: "overdue", tab: "operations", sub: "overview", anchor: "ops-overdue", value: String(late.live), label: "Production orders overdue",
        hint: [late.live && late.worstDept ? `most at ${deptName(late.worstDept)} (${late.worstCount})` : "", late.finished ? `+${late.finished} finished, not closed` : ""].filter(Boolean).join(" · ") || "none",
        tone: late.live ? "bad" : "ok",
      });
    }
    const sets = summary.overdueSets;
    if (sets) {
      out.push({
        key: "overdueSets", tab: "sales", anchor: "sales-overdue-sets", value: String(sets.totalSets), label: "Customer sets overdue",
        hint: sets.worst ? `most: ${sets.worst.customerName} (${sets.worst.sets}) · ${sets.totalOrders} orders` : "all dispatched",
        tone: sets.totalSets ? "bad" : "ok",
      });
    }
    const absent = summary.absent;
    if (absent) {
      out.push({
        key: "absent", tab: "people", anchor: "emp-attendance", date: absent.day, note: earlierDayNote(absent.day, todayYmdMY()), value: `${absent.count}`,
        label: `Not in · ${absent.day.slice(5)}`,
        hint: absent.count ? absent.names.join(", ") + (absent.count > 2 ? ` +${absent.count - 2}` : "") : `all ${absent.roster} in`,
        tone: absent.count ? "bad" : "ok",
      });
    }
    const e = summary.efficiency;
    if (e) {
      const eff = e.workingMinutes > 0 ? (e.productionMinutes / e.workingMinutes) * 100 : null;
      out.push({
        key: "eff", tab: "people", date: e.day, note: earlierDayNote(e.day, todayYmdMY()), value: eff == null ? "—" : `${eff.toFixed(0)}%`,
        label: `Efficiency · ${e.day.slice(5)}`,
        hint: `${e.low} worker${e.low === 1 ? "" : "s"} under ${LOW_EFF_PCT}%`,
        tone: eff == null ? "info" : eff >= 100 ? "ok" : eff >= 85 ? "warn" : "bad",
      });
    }
    const svc = summary.serviceOverdue;
    if (svc != null) {
      out.push({ key: "svc", tab: "service", sub: "overdue", value: String(svc), label: "Service cases overdue", tone: svc ? "bad" : "ok" });
    }
    return out.filter((t) => visibleTabs.includes(t.tab));
  }, [summary, visibleTabs]);
}

