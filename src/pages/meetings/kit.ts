// The few pieces the Meetings page needs from the app, kept in one file so the other page files
// stay copies of the Houzs IT Hub's (frontend/src/pages/meetings, 2026-12-11), which Houzs ERP and
// The Conts share too:
//   api, openLoadedTab — kit-api.ts: JSON calls to /api/meetings (src/api/routes/meetings.ts); a
//                        refusal throws with the status and raw body (a 409 is a conflict), and a
//                        file opens in the tab only as png / jpeg / pdf.
//   TabStrip, DateField, RemovableChip — kit-ui.tsx: Hookka's own Tabs and inputs.
//   useMediaQuery, PHONE_QUERY, useIsDesktop, prefersReducedMotion — layout and motion in JS.
//   useRefreshMeetingsUnread — re-reads the menu's unread count (lib/meetings-unread.ts).
// CSRF needs nothing here: lib/api-client.ts patches window.fetch for every /api call.
import { useCallback, useSyncExternalStore } from "react";
import { refreshMeetingsUnread } from "@/lib/meetings-unread";
import { humanizeError } from "@/lib/humanize-error";

export { api, openLoadedTab } from "./kit-api";
export { DateField, RemovableChip, TabStrip } from "./kit-ui";

/** Joins class names (no merging, as in the hub, so a later class never silently drops an earlier one). */
export const cn = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export const errorText = (error: unknown, fallback?: string): string => (error instanceof Error ? humanizeError(error, fallback) : fallback ?? String(error));

// Tailwind's sm and lg breakpoints, for code that has to know the layout in JS.
export const PHONE_QUERY = "(max-width: 639px)";
const DESKTOP_QUERY = "(min-width: 1024px)";

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const mediaQueryList = window.matchMedia(query);
    mediaQueryList.addEventListener("change", onChange);
    return () => mediaQueryList.removeEventListener("change", onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

export const useIsDesktop = (): boolean => useMediaQuery(DESKTOP_QUERY);

export const prefersReducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export const useRefreshMeetingsUnread = (): (() => void) => refreshMeetingsUnread;

