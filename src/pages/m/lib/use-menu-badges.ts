// The three counts the phone menus show (Meetings, Mail Center, IT Support), each read with the desktop sidebar's own request
// and cadence. Mail polls only for someone whose menu has Mail Center AND only after the permission set has loaded (the poll
// also drives the Mail Center's server-side retry / delivery refresh, so it must not run for a role that cannot see the row).
import { useMeetingsUnread } from "@/lib/meetings-unread";
import { useMailWaiting } from "@/lib/mail-waiting";
import { useItUnread } from "@/lib/it-unread";
import { usePermissions } from "@/lib/use-permission";
import type { MenuBadgeCounts } from "../nav";

export function useMenuBadges(): MenuBadgeCounts {
  const { isNavAllowed, loading } = usePermissions();
  const meetings = useMeetingsUnread();
  const mail = useMailWaiting(!loading && isNavAllowed("/mail-center"));
  const it = useItUnread(!loading && isNavAllowed("/it-support"));
  return { meetings, mail, it };
}
