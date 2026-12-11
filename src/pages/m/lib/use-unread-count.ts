// useUnreadNotificationCount — the unread number the phone hamburger, the drawer and the tablet rail show (P13-7).
//
// One shared store: however many of those surfaces are mounted, there is ONE read of /api/notifications and ONE 60 s timer,
// and none of it runs while nothing is subscribed (the tablet has no hamburger, so only the rail reads it there).
// It counts "unread" with the same helpers as useNotificationFeed (src/lib/notifications-feed.ts), and a mark-read on the
// Updates screen broadcasts through subscribeNotifications, so the dot clears at once. A failed read keeps the last count:
// a dot that vanishes on a network blip would be a worse signal than a slightly old one.
import { useSyncExternalStore } from "react";
import {
  NOTIFICATIONS_URL,
  parseNotificationList,
  subscribeNotifications,
  unreadCount,
} from "@/lib/notifications-feed";

/** Same cadence as useNotificationFeed and the desktop bell. */
const POLL_MS = 60_000;

let count = 0;
let seq = 0;
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;

async function refresh(): Promise<void> {
  const mine = ++seq;
  try {
    const res = await fetch(NOTIFICATIONS_URL);
    if (!res.ok || mine !== seq) return;
    const next = unreadCount(parseNotificationList(await res.json()));
    if (mine !== seq || next === count) return;
    count = next;
    listeners.forEach((l) => l());
  } catch {
    /* keep the last count */
  }
}

function start(): () => void {
  void refresh();
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") void refresh();
  }, POLL_MS);
  const onVisible = () => {
    if (document.visibilityState === "visible") void refresh();
  };
  const unsub = subscribeNotifications(() => void refresh());
  window.addEventListener("focus", onVisible);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    window.clearInterval(timer);
    unsub();
    window.removeEventListener("focus", onVisible);
    document.removeEventListener("visibilitychange", onVisible);
    seq++; // drop an in-flight read
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) stop = start();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && stop) {
      stop();
      stop = null;
    }
  };
}

const getSnapshot = () => count;

export function useUnreadNotificationCount(): number {
  return useSyncExternalStore(subscribe, getSnapshot, () => 0);
}

/** "3 unread" label helper shared by the three surfaces so the wording and the 99+ cap match the Home bell. */
export function unreadBadgeText(n: number): string {
  return n > 99 ? "99+" : String(n);
}
