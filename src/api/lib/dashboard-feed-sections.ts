// GET /api/dashboard/prototype?sections=a,b — the feed cut down to the sections
// a caller shows (BUG-2026-12-24-862: the phone Home downloaded all 6.6 MB).
// `summary` is not a section of the feed: it is worked out from it here
// (dashboard-summary.ts), for what every tab shows whichever sections it reads.
import { buildDashboardSummary, type SummaryFeed } from "./dashboard-summary";

// What every reader of the feed needs whichever sections it asked for.
const ENVELOPE = ["success", "meta", "availability", "stale"];

/**
 * The feed with only the named top-level sections, beside the envelope.
 * `sections` is the raw query value: no names in it = the feed itself, and a
 * name the feed does not have is ignored.
 */
export function pickFeedSections(feed: Record<string, unknown>, sections: string | undefined): Record<string, unknown> {
  const names = (sections ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) return feed;
  const keep = new Set([...ENVELOPE, ...names]);
  const out = Object.fromEntries(Object.entries(feed).filter(([key]) => keep.has(key)));
  if (keep.has("summary")) out.summary = buildDashboardSummary(feed as SummaryFeed);
  return out;
}
