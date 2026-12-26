// How many AI changes wait for this person's own Approve — the desktop top-bar
// badge and the phone header badge (owner 2026-12-16). Read with the other
// badges (shell-badges.ts), and again whenever an Approve / Reject happens here.
import { useShellBadges } from "@/lib/shell-badges";

export function useAiApprovalsCount(): number {
  return useShellBadges().aiApprovals;
}
