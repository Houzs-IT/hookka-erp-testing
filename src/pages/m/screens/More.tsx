// More — the profile + grouped module menu at /m/more.
//
// Reskinned (Wave 4) 1:1 to the design source (Hookka ERP Mobile.dc.html — the
// `isMore` view). Since the 2026-10-12 phone nav shell the bottom bar has no
// More tab: phones reach the same content from the left NavDrawer, and this
// route stays for deep links and the tablet rail. The building blocks live in
// components/ModuleMenu.tsx so the two surfaces cannot drift apart.
import { useLocation, useNavigate } from "react-router-dom";
import {
  MobileHeader,
  InstallAppCard,
  ProfileCard,
  ThemeToggleCard,
  ModuleGroupList,
  DesktopAppLink,
  SignedInDevicesCard,
  ChangePasswordCard,
  PrivacyPolicyCard,
} from "../components";
import { visibleModuleGroups, withMenuBadges, withRoleGates } from "../nav";
import { useMenuBadges } from "../lib/use-menu-badges";
import { usePermissions } from "@/lib/use-permission";

export default function MobileMore() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { isNavAllowed, role } = usePermissions();
  const badges = useMenuBadges();

  return (
    <>
      <MobileHeader title="More" menu />
      <div style={{ padding: "12px 18px 0", display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 0 }}>
        <ProfileCard />
        <ThemeToggleCard />
        <ChangePasswordCard />
        <SignedInDevicesCard />
        <PrivacyPolicyCard />
        <InstallAppCard />
        <ModuleGroupList
          groups={withMenuBadges(withRoleGates(visibleModuleGroups(isNavAllowed), role), badges)}
          onSelect={(path) => navigate(path)}
          currentPath={pathname}
        />
        <DesktopAppLink />
      </div>
    </>
  );
}
