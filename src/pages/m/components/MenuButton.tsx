// MenuButton — the flat hamburger that opens the phone NavDrawer.
//
// Flat icon, no box (owner 2026-10-12 design). Renders only in phone mode,
// inside the NavDrawerProvider; on tablets the LeftRail is the navigation, so
// the button is absent and headers look exactly as before.
//
// P13-7: a small red dot on the glyph when there are unread notifications, so every screen shows it (before, only the
// Dashboard bell did). The dot is hidden on Home, which has its own bell with the count, and on Updates itself. The
// count comes from one shared read (lib/use-unread-count.ts); it is only subscribed while the button is on screen.
import { Menu } from "lucide-react";
import { useLocation } from "react-router-dom";
import { M } from "../theme";
import { useResponsiveLayout } from "../lib/responsive-layout";
import { NAV_DRAWER_ID, useNavDrawer, type NavDrawerControls } from "../lib/nav-drawer";
import { useUnreadNotificationCount } from "../lib/use-unread-count";

/** Screens that already show the unread count themselves (Home's bell, the Updates list). */
const OWN_COUNT_PATHS = new Set(["/m", "/m/", "/m/dashboard", "/m/updates"]);

export function MenuButton({ edge = -10 }: { edge?: number }) {
  const { mode } = useResponsiveLayout();
  const drawer = useNavDrawer();
  if (mode !== "phone" || !drawer) return null;
  return <PhoneMenuButton drawer={drawer} edge={edge} />;
}

function PhoneMenuButton({ drawer, edge }: { drawer: NavDrawerControls; edge: number }) {
  const unread = useUnreadNotificationCount();
  const { pathname } = useLocation();
  const showDot = unread > 0 && !OWN_COUNT_PATHS.has(pathname);
  return (
    <button
      type="button"
      onClick={drawer.open}
      aria-label={showDot ? `Open menu, ${unread} unread notification${unread === 1 ? "" : "s"}` : "Open menu"}
      aria-haspopup="dialog"
      aria-expanded={drawer.isOpen}
      aria-controls={NAV_DRAWER_ID}
      style={{
        position: "relative",
        width: 44,
        height: 44,
        // Pull the 44px target out to the gutter; the glyph stays centred in it
        // (same slot as the MobileHeader back arrow).
        marginLeft: edge,
        background: "none",
        border: "none",
        padding: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flex: "none",
        cursor: "pointer",
        color: M.raisin,
        WebkitTapHighlightColor: "transparent",
      }}
    >
      {/* 20px glyph (owner 2026-10-13: 24 read too large next to the 18px title). */}
      <Menu size={20} strokeWidth={1.9} />
      {showDot ? (
        <span
          aria-hidden="true"
          data-testid="menu-unread-dot"
          style={{ position: "absolute", top: 9, right: 9, width: 9, height: 9, borderRadius: "50%", backgroundColor: M.sevCritical, boxShadow: `0 0 0 2px ${M.paper}` }}
        />
      ) : null}
    </button>
  );
}
