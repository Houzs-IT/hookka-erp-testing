// ===========================================================================
// LeftRail — Galaxy Fold / wide-landscape navigation column.
//
// Owner 2026-06-28 dc12 Fold variant: phones get the bottom tab bar; folds +
// landscape tablets get a 198px LEFT RAIL with sectioned module nav (mirrors
// the desktop sidebar shape). Saves a precious row of vertical pixels on the
// shorter fold viewport and matches the Fold design source 1:1.
//
// Sections + items match dc12 Fold's railDefs (lines 1384-1400). Active row
// = taupe pill with white text + icon. Account row pinned bottom (avatar +
// name + role + log-out).
//
// ADDITIVE: imported only by MobileLayout when the fold media query matches.
// ===========================================================================
import { type LucideIcon } from "lucide-react";
import {
  Bell,
  Home,
  LogOut,
  KeyRound,
  Moon,
  Sun,
  PanelLeftClose,
  PanelLeftOpen,
  Monitor,
  ShieldCheck,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { M } from "../theme";
import { useMobileThemeMode } from "../lib/theme-mode";
import { getCurrentUser, clearAuth } from "@/lib/auth";
import { setPreferDesktop } from "@/lib/prefer-desktop";
import { usePermissions } from "@/lib/use-permission";
import { isCurrentRow, visibleModuleGroups, withMenuBadges, withRoleGates, type ModuleGroup } from "../nav";
import { useMenuBadges } from "../lib/use-menu-badges";
import { unreadBadgeText, useUnreadNotificationCount } from "../lib/use-unread-count";
import { statusLabel } from "@/lib/status-labels";
import { PRIVACY_POLICY_URL } from "@/lib/privacy-policy";

type RailEntry =
  | { kind: "section"; label: string }
  | { kind: "item"; key: string; label: string; icon: LucideIcon; path: string; badge?: string | number };

const NOTIFICATIONS_PATH = "/m/updates";

// The rail lists the SAME modules as the phone drawer (the phone menu is the reference): everything below the pinned
// Workspace rows comes from MORE_GROUPS through the same gates and badges (see NavDrawer), so a module added to the phone
// menu appears here too and the two can never drift apart again. Home stays pinned because the phone has it as a tab;
// Notifications because tablets have no hamburger (P13-7).
function buildEntries(groups: ModuleGroup[]): RailEntry[] {
  const out: RailEntry[] = [
    { kind: "section", label: "Workspace" },
    { kind: "item", key: "home", label: "Home", icon: Home, path: "/m" },
    { kind: "item", key: NOTIFICATIONS_PATH, label: "Notifications", icon: Bell, path: NOTIFICATIONS_PATH },
  ];
  for (const g of groups) {
    out.push({ kind: "section", label: g.title });
    for (const it of g.items) out.push({ kind: "item", key: it.path, label: it.label, icon: it.icon, path: it.path, badge: it.badge });
  }
  return out;
}

function isActive(itemPath: string, pathname: string): boolean {
  if (itemPath === "/m") return pathname === "/m" || pathname === "/m/";
  return isCurrentRow(itemPath, pathname);
}

export function LeftRail({
  compact = false,
  onToggle,
}: {
  compact?: boolean;
  onToggle: () => void;
}) {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { isNavAllowed, role: serverRole } = usePermissions();
  const unread = useUnreadNotificationCount();
  const badges = useMenuBadges();
  const entries = buildEntries(withMenuBadges(withRoleGates(visibleModuleGroups(isNavAllowed), serverRole), badges));
  const user = getCurrentUser();
  const initials = (user?.displayName || "U")
    .split(" ")
    .map((s) => s[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  const displayName = user?.displayName || "User";
  // Best-effort role label — falls back to empty if not available.
  const role = (user as unknown as { role?: string } | null)?.role || "";

  return (
    <nav
      data-left-rail
      style={{
        width: compact ? 72 : 198,
        // Eases the auto-compact / manual toggle; --m-motion-standard is 0.01ms under
        // prefers-reduced-motion (theme-vars.css), so no extra media query is needed.
        transition: "width var(--m-motion-standard, 180ms) ease",
        flex: "none",
        height: "100dvh",
        background: "#F3EEE6",
        borderRight: "1px solid #E4DDD0",
        display: "flex",
        flexDirection: "column",
        // Bottom = 14px + home-indicator inset (folded into the shorthand so React
        // never sees padding + paddingBottom together when `compact` toggles).
        padding: compact
          ? "14px 8px calc(14px + env(safe-area-inset-bottom))"
          : "14px 11px calc(14px + env(safe-area-inset-bottom))",
        position: "sticky",
        top: 0,
      }}
    >
      {/* Brand logo tile (matches the ERP-mobile black-on-white app icon). */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          flexDirection: compact ? "column" : "row",
          gap: compact ? 8 : 9,
          justifyContent: compact ? "center" : "space-between",
          padding: compact ? "4px 0 8px" : "4px 0 12px 8px",
        }}
      >
        <span
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            background: M.raisin,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#fff",
            fontSize: 15,
            fontWeight: 800,
          }}
        >
          H
        </span>
        {compact ? null : (
          <span style={{ flex: 1, fontSize: 14, fontWeight: 700, color: M.raisin }}>
            Hookka
          </span>
        )}
        <button
          type="button"
          onClick={onToggle}
          aria-label={compact ? "Expand navigation rail" : "Collapse navigation rail"}
          aria-expanded={!compact}
          title={compact ? "Expand navigation rail" : "Collapse navigation rail"}
          style={{
            width: 44,
            height: 44,
            flex: "none",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 0,
            border: "none",
            background: "transparent",
            color: "#8A8270",
            cursor: "pointer",
            outline: "2px solid transparent",
            outlineOffset: 2,
            WebkitTapHighlightColor: "transparent",
          }}
          onMouseEnter={(event) => {
            event.currentTarget.style.color = "#5A5346";
          }}
          onMouseLeave={(event) => {
            event.currentTarget.style.color = "#8A8270";
          }}
          onFocus={(event) => {
            event.currentTarget.style.outlineColor = "#8A8270";
          }}
          onBlur={(event) => {
            event.currentTarget.style.outlineColor = "transparent";
          }}
        >
          {compact ? (
            <PanelLeftOpen size={18} strokeWidth={1.75} aria-hidden />
          ) : (
            <PanelLeftClose size={18} strokeWidth={1.75} aria-hidden />
          )}
        </button>
      </div>

      {/* Scrollable rail body — sections + items. */}
      <div
        className="scrollarea"
        style={{
          flex: 1,
          overflowY: "auto",
          overflowX: "hidden",
          minHeight: 0,
        }}
      >
        {entries.map((e, i) => {
          if (e.kind === "section") {
            if (compact) {
              return <div key={`sec-${i}`} aria-hidden style={{ height: i === 0 ? 4 : 10 }} />;
            }
            return (
              <div
                key={`sec-${i}`}
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  color: "#A89F8D",
                  textTransform: "uppercase",
                  letterSpacing: 0.5,
                  padding: "9px 10px 4px",
                }}
              >
                {e.label}
              </div>
            );
          }
          const act = isActive(e.path, `${pathname}${search}`);
          const Icon = e.icon;
          const badgeText = e.key === NOTIFICATIONS_PATH ? (unread > 0 ? unreadBadgeText(unread) : "") : e.badge ? String(e.badge) : "";
          return (
            <button
              key={e.key}
              onClick={() => navigate(e.path)}
              aria-label={badgeText ? `${e.label}, ${badgeText} unread` : e.label}
              title={compact ? e.label : undefined}
              style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
                gap: compact ? 0 : 11,
                justifyContent: compact ? "center" : "flex-start",
                minHeight: compact ? 44 : undefined,
                padding: compact ? "7px" : "7px 11px",
                borderRadius: 10,
                cursor: "pointer",
                marginBottom: 1,
                background: act ? M.taupe : "transparent",
                border: "none",
                width: "100%",
                textAlign: "left",
                fontFamily: "inherit",
                WebkitTapHighlightColor: "transparent",
              }}
            >
              <Icon
                size={18}
                strokeWidth={1.75}
                color={act ? "#fff" : "#8A8270"}
              />
              {compact ? null : <span
                style={{
                  fontSize: 13,
                  fontWeight: act ? 700 : 500,
                  color: act ? "#fff" : "#5A5346",
                }}
              >
                {e.label}
              </span>}
              {badgeText ? (
                <span
                  aria-hidden="true"
                  style={
                    compact
                      ? { position: "absolute", top: 4, left: "calc(50% + 3px)", minWidth: 16, height: 16, boxSizing: "border-box", padding: "0 4px", borderRadius: 999, background: M.sevCritical, color: "#fff", fontSize: 9.5, fontWeight: 700, lineHeight: "16px", textAlign: "center", boxShadow: `0 0 0 2px ${act ? M.taupe : M.paper}` }
                      : { marginLeft: "auto", minWidth: 20, height: 20, boxSizing: "border-box", padding: "0 6px", borderRadius: 999, background: M.sevCritical, color: "#fff", fontSize: 11, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", fontVariantNumeric: "tabular-nums" }
                  }
                >
                  {badgeText}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Tablets have no NavDrawer, so this is their route to the desktop app.
          The flag is set before the full-page navigation so the desktop shell's
          mobile gate lets this device through (BUG-2026-10-02-250). */}
      <DesktopAppRow compact={compact} />

      <a href="/change-password" aria-label="Change password" title={compact ? "Change password" : undefined} style={{ display: "flex", alignItems: "center", justifyContent: compact ? "center" : "flex-start", gap: 8, minHeight: 44, padding: compact ? "8px" : "8px 10px", textDecoration: "none", color: M.raisin, fontSize: 12, fontWeight: 600 }}>
        <KeyRound size={16} color={M.taupe} strokeWidth={1.9} aria-hidden="true" />
        {compact ? null : "Change password"}
      </a>

      <a href={PRIVACY_POLICY_URL.office} target="_blank" rel="noopener noreferrer" aria-label="Privacy policy" title={compact ? "Privacy policy" : undefined} style={{ display: "flex", alignItems: "center", justifyContent: compact ? "center" : "flex-start", gap: 8, minHeight: 44, padding: compact ? "8px" : "8px 10px", textDecoration: "none", color: M.raisin, fontSize: 12, fontWeight: 600 }}>
        <ShieldCheck size={16} color={M.taupe} strokeWidth={1.9} aria-hidden="true" />
        {compact ? null : "Privacy policy"}
      </a>

      {/* Dark/Light mode toggle — CHANGELOG: "Fold 版在左栏底部". */}
      <ThemeModeRow compact={compact} />

      {/* Account footer — avatar · name · role · log-out. */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: compact ? 6 : 10,
          flexDirection: compact ? "column" : "row",
          padding: compact ? "11px 0 4px" : "11px 10px 4px",
          marginTop: 8,
          borderTop: "1px solid #E4DDD0",
        }}
      >
        <span
          style={{
            width: 32,
            height: 32,
            borderRadius: "50%",
            background: M.taupe,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#fff",
            fontSize: 12,
            fontWeight: 700,
            flex: "none",
          }}
        >
          {initials}
        </span>
        {compact ? null : <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: 12,
              fontWeight: 700,
              color: M.raisin,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {displayName}
          </div>
          {role ? (
            <div style={{ fontSize: 10, color: M.muted }}>{statusLabel("role", role)}</div>
          ) : null}
        </div>}
        <button
          onClick={() => {
            clearAuth();
            // Browser-level redirect so RequireAuth re-evaluates against the
            // freshly-cleared cookie/session storage.
            window.location.href = "/login";
          }}
          aria-label="Log out"
          style={{
            background: "transparent",
            border: "none",
            cursor: "pointer",
            width: compact ? 44 : undefined,
            height: compact ? 44 : undefined,
            padding: 4,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            WebkitTapHighlightColor: "transparent",
          }}
        >
          <LogOut size={16} color="#9A3A2D" />
        </button>
      </div>
    </nav>
  );
}

function DesktopAppRow({ compact = false }: { compact?: boolean }) {
  return (
    <a
      href="/dashboard"
      onClick={() => setPreferDesktop(true)}
      aria-label="Open desktop app"
      title={compact ? "Open desktop app" : undefined}
      style={{
        display: "flex",
        alignItems: "center",
        gap: compact ? 0 : 8,
        justifyContent: compact ? "center" : "flex-start",
        minHeight: 44,
        padding: compact ? "8px" : "8px 10px",
        textDecoration: "none",
        WebkitTapHighlightColor: "transparent",
        marginTop: 4,
      }}
    >
      <span
        style={{
          width: 26,
          height: 26,
          borderRadius: 7,
          background: M.divider,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flex: "none",
        }}
      >
        <Monitor size={14} color={M.taupe} strokeWidth={1.9} />
      </span>
      {compact ? null : (
        <span style={{ flex: 1, fontSize: 12, color: M.raisin, fontWeight: 600 }}>
          Open desktop app
        </span>
      )}
    </a>
  );
}

function ThemeModeRow({ compact = false }: { compact?: boolean }) {
  const { mode, toggle } = useMobileThemeMode();
  return (
    <button
      onClick={toggle}
      aria-label={`Switch to ${mode === "dark" ? "light" : "dark"} mode`}
      style={{
        width: "100%",
        display: "flex",
        alignItems: "center",
        gap: compact ? 0 : 8,
        justifyContent: compact ? "center" : "flex-start",
        minHeight: 44,
        padding: compact ? "8px" : "8px 10px",
        background: "transparent",
        border: "none",
        cursor: "pointer",
        fontFamily: "inherit",
        WebkitTapHighlightColor: "transparent",
        marginTop: 4,
      }}
    >
      <span
        style={{
          width: 26,
          height: 26,
          borderRadius: 7,
          background: mode === "dark" ? "#2A2722" : "#FAEFCB",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          flex: "none",
        }}
      >
        {mode === "dark" ? (
          <Moon size={14} color="#D9BD7B" strokeWidth={1.9} />
        ) : (
          <Sun size={14} color="#9C6F1E" strokeWidth={1.9} />
        )}
      </span>
      {compact ? null : <span style={{ flex: 1, fontSize: 12, color: M.raisin, fontWeight: 600, textAlign: "left" }}>
        {mode === "dark" ? "Dark" : "Light"}
      </span>}
      {compact ? null : <span
        style={{
          width: 32,
          height: 18,
          borderRadius: 10,
          background: mode === "dark" ? M.taupe : M.hairline,
          position: "relative",
          flex: "none",
        }}
      >
        <span
          style={{
            position: "absolute",
            top: 2,
            left: mode === "dark" ? 16 : 2,
            width: 14,
            height: 14,
            borderRadius: "50%",
            background: "#fff",
            transition: "left .18s",
          }}
        />
      </span>}
    </button>
  );
}
