// The Mail Center count on the menu (Houzs parity row 13): open emails whose
// last word is the customer's, assigned to me or unassigned in my own mailbox.
// Read with the other badges (shell-badges.ts).
import { refreshShellBadge, useShellBadges } from "./shell-badges";

/**
 * Re-read the count now, after this person read, replied to, archived or trashed
 * an email (HK-0182: the badge waited for the next 1-minute poll).
 */
export function refreshMailWaiting(): Promise<void> {
  return refreshShellBadge("mail");
}

/** `enabled` false (no Mail Center access) = count 0. */
export function useMailWaiting(enabled: boolean): number {
  const n = useShellBadges().mail;
  return enabled ? n : 0;
}
