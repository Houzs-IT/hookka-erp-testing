// nav-trail — remembers the PATH of every history entry this tab has rendered, keyed by react-router's
// `history.state.idx`, so a "Back" button can tell what the previous entry really is.
//
// Why: `history.state.idx > 0` only says "there is an earlier entry in this tab". It does not say that entry is
// somewhere Back should go. Measured on the phone shell (Phase 12 B12-10) and reasoned for the rest:
//   • cold start / shared link / notification / bookmark / PWA launch → idx 0 (no earlier entry we can trust);
//   • a phone opening a desktop path (/sales/123) is redirected to /m/sales/123 with `replace`, but a desktop page
//     the user pushed before it leaves idx > 0 with a DESKTOP path as the previous entry; Back would land on that
//     path, which redirects straight forward again (a loop that looks like a dead button).
// With the trail the helper only calls navigate(-1) when the previous entry is a known in-app /m path.
//
// Pure + injectable storage so the node tests load it directly. No React and no router imports.
import { FULL_PAGE_MARK } from "../pages/m/lib/phone-screens.ts";

const KEY = "hookka.nav-trail.v1";

export type TrailStorage = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): TrailStorage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null; // storage blocked (private mode / sandbox)
  }
}

function read(store: TrailStorage | null): Record<string, string> {
  if (!store) return {};
  try {
    const raw = store.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Index react-router stores on every entry it creates; 0 for an entry it did not create (a fresh document). */
export function historyIdx(state: unknown): number {
  const idx = (state as { idx?: unknown } | null | undefined)?.idx;
  return typeof idx === "number" && Number.isFinite(idx) && idx >= 0 ? idx : 0;
}

/** Record the entry now showing. Entries AHEAD of it are stale (a push replaces them), so they are dropped. */
export function recordEntry(idx: number, pathname: string, store: TrailStorage | null = defaultStorage()): void {
  if (!store) return;
  try {
    const trail = read(store);
    for (const k of Object.keys(trail)) if (Number(k) > idx) delete trail[k];
    // A full page on a phone is recorded with a mark. A tab, filter or search change records the same
    // address again without it, and the mark must stay or Back stops returning to that page.
    if (trail[String(idx)] !== `${pathname}${FULL_PAGE_MARK}`) trail[String(idx)] = pathname;
    store.setItem(KEY, JSON.stringify(trail));
  } catch {
    /* storage full / blocked: Back then falls back to the module list, which is the safe side */
  }
}

/** Path of the entry before `idx`, or null when this tab never rendered it. */
export function previousEntry(idx: number, store: TrailStorage | null = defaultStorage()): string | null {
  if (idx <= 0) return null;
  const p = read(store)[String(idx - 1)];
  return typeof p === "string" && p ? p : null;
}
