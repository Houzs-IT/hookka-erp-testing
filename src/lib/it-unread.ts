// The IT Support count on the menus: tickets with replies or status changes the
// person has not seen, from the Houzs IT Hub. Read with the other badges
// (shell-badges.ts), which keeps the last known number while the hub is down.
import { useShellBadges } from "./shell-badges";

/** `enabled` false = count 0 (the menu has no IT Support row for this person). */
export function useItUnread(enabled = true): number {
  const n = useShellBadges().it;
  return enabled ? n : 0;
}
