// The IT Support count on the menu (the phone menus; the desktop sidebar keeps its own copy of this poll): tickets with
// replies or status changes the person has not seen, from the Houzs IT Hub through /api/it-support/unread-count. One shared
// request a minute for the whole app, paused while the tab is hidden, same shape as meetings-unread.ts / mail-waiting.ts.
// A badge is a nudge, not a fact the page depends on: when the hub is not connected (503) or down (502), or the request fails,
// the LAST KNOWN count stays (as the desktop sidebar does) instead of dropping to 0.
import { useEffect, useState } from "react";

/** The count in the relay's answer ({ data: { unread } }), never negative or garbage. */
export function itUnreadCount(body: unknown): number {
  const n = Number((body as { data?: { unread?: unknown } } | null)?.data?.unread);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

let unread = 0;
let fetchedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<(n: number) => void>();

function load(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && Date.now() - fetchedAt < 15_000) return Promise.resolve();
  inflight = fetch("/api/it-support/unread-count", { credentials: "include" })
    .then(async (res) => { if (res.ok) unread = itUnreadCount(await res.json()); })
    .catch(() => { /* keep the last known count */ })
    .finally(() => { listeners.forEach((l) => l(unread)); fetchedAt = Date.now(); inflight = null; });
  return inflight;
}

let timer: number | undefined;
const onVisible = () => { if (document.visibilityState === "visible") void load(); };

/** `enabled` false = no requests, count 0 (the menu has no IT Support row for this person). */
export function useItUnread(enabled = true): number {
  const [n, setN] = useState(unread);
  useEffect(() => {
    if (!enabled) return;
    listeners.add(setN);
    if (listeners.size === 1) {
      // eslint-disable-next-line no-restricted-syntax -- one timer shared by every subscriber, owned by the module, not one component
      timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(true); }, 60_000);
      document.addEventListener("visibilitychange", onVisible);
    }
    void load();
    return () => {
      listeners.delete(setN);
      if (listeners.size === 0) { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); }
    };
  }, [enabled]);
  return enabled ? n : 0;
}
