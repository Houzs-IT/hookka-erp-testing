// ===========================================================================
// useNotificationFeed — the /m read of the notification rows (Updates →
// Notifications). Built on the shared desktop feed helpers
// (src/lib/notifications-feed.ts) so a mark-read on either surface broadcasts
// to the other. The unread number is the server's (shell-badges.ts), never a
// count of the loaded rows.
//
// Differences from the desktop bell, on purpose:
//   • A failed load is an ERROR, not an empty list (`loadNotifications()`
//     returns [] on failure, which would print "No notifications").
//   • A rejected mark-read is rolled back and reported (`ok === false`), so
//     the badge never claims a read the server refused.
//   • It also re-reads when the page becomes visible again: an installed iOS
//     web app resumes without a window focus event.
//
// NOT real-time: rows are read on mount, on focus / resume, after any
// mark-read, and when the minute's badge read shows the unread rows changed.
// ===========================================================================
import { useCallback, useEffect, useRef, useState } from "react";
import type { Notification } from "@/types";
import {
  markAllNotificationsRead,
  markNotificationsRead,
  notificationsUrl,
  parseNotificationList,
  subscribeNotifications,
} from "@/lib/notifications-feed";
import { useShellBadges } from "@/lib/shell-badges";

type LoadResult = { ok: true; items: Notification[] } | { ok: false };

async function loadFeed(url: string): Promise<LoadResult> {
  try {
    const res = await fetch(url);
    if (!res.ok) return { ok: false };
    return { ok: true, items: parseNotificationList(await res.json()) };
  } catch {
    return { ok: false };
  }
}

export type NotificationFeed = {
  items: Notification[];
  /** Real unread count, loaded or not. 0 → no dot, no badge. */
  unread: number;
  /** True until the first load settles. */
  loading: boolean;
  /** The last load failed. With `loaded`, the list shown is the previous one. */
  error: boolean;
  /** At least one load has succeeded. */
  loaded: boolean;
  /** A longer or wider list was asked for and has not arrived yet. */
  pending: boolean;
  /** The server has older rows than the ones loaded. */
  hasOlder: boolean;
  refresh: () => void;
  /** Mark these ids read. Resolves false (and restores them) if the server refused. */
  markRead: (ids: string[]) => Promise<boolean>;
  /** Every unread row on the server, loaded or not. */
  markAllRead: () => Promise<boolean>;
};

export function useNotificationFeed(limit: number | "all"): NotificationFeed {
  const url = notificationsUrl(limit);
  const { notifications, loaded: counted } = useShellBadges();
  const changed = `${notifications.total}|${notifications.latest}`;
  const [shownUrl, setShownUrl] = useState("");
  const [items, setItems] = useState<Notification[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // Only the newest request may write state: a slow focus refetch must not
  // overwrite the fresher read that follows a mark-read.
  const seq = useRef(0);

  const refresh = useCallback(() => {
    const mine = ++seq.current;
    void loadFeed(url).then((r) => {
      if (mine !== seq.current) return;
      if (r.ok) {
        setItems(r.items);
        setShownUrl(url);
        setLoaded(true);
        setError(false);
      } else {
        setError(true);
      }
      setLoading(false);
    });
  }, [url]);

  useEffect(() => {
    const requests = seq;
    refresh();
    const unsub = subscribeNotifications(refresh);
    const onFocus = () => refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      unsub();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      requests.current++; // drop any in-flight result
    };
  }, [refresh]);

  // Phase 6 D6-M6: a notice that arrives while the app stays open shows up too. The first reading is only remembered.
  const seenChange = useRef<string | null>(null);
  useEffect(() => {
    if (!counted) return;
    const was = seenChange.current;
    seenChange.current = changed;
    if (was !== null && was !== changed) refresh();
  }, [changed, counted, refresh]);

  const markRead = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return true;
      const target = new Set(ids);
      setItems((prev) => prev.map((n) => (target.has(n.id) ? { ...n, isRead: true } : n)));
      // On success this broadcasts, and every mounted feed (this one included) re-reads.
      const ok = await markNotificationsRead(ids);
      if (!ok) {
        setItems((prev) => prev.map((n) => (target.has(n.id) ? { ...n, isRead: false } : n)));
        refresh();
      }
      return ok;
    },
    [refresh],
  );

  return {
    items,
    unread: notifications.total,
    loading,
    error,
    loaded,
    pending: !error && shownUrl !== url,
    hasOlder: limit !== "all" && items.length >= limit,
    refresh,
    markRead,
    markAllRead: markAllNotificationsRead,
  };
}
