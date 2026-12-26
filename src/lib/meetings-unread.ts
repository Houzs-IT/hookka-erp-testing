// The Meetings count on the menu (desktop sidebar and phone menus): invites,
// changes and cancellations not yet seen, from the Houzs IT Hub. Read with the
// other badges (shell-badges.ts).
import { refreshShellBadge, useShellBadges } from "./shell-badges";

/** Call after My meetings marked the updates read. */
export function refreshMeetingsUnread(): void {
  void refreshShellBadge("meetings");
}

export function useMeetingsUnread(): number {
  return useShellBadges().meetings;
}
