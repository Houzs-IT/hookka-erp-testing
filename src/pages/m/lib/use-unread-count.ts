// useUnreadNotificationCount — the unread number the phone hamburger, the drawer, the tablet rail and the Home bell show (P13-7).
//
// It is the server's count from the one badge read (src/lib/shell-badges.ts), so it is right however many rows a screen
// has loaded, and a mark-read on the Updates screen re-reads it at once. A failed read keeps the last count.
import { useShellBadges } from "@/lib/shell-badges";

export function useUnreadNotificationCount(): number {
  return useShellBadges().notifications.total;
}

/** "3 unread" label helper shared by the three surfaces so the wording and the 99+ cap match the Home bell. */
export function unreadBadgeText(n: number): string {
  return n > 99 ? "99+" : String(n);
}
