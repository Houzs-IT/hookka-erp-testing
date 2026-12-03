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
import { DASHBOARD_NAV_HREF } from "../screens/dashboard/dashboard-m-lib";
import { type LucideIcon } from "lucide-react";
import {
  LayoutDashboard,
  Home,
  ShoppingCart,
  Truck,
  Wallet,
  Wrench,
  Factory,
  Warehouse,
  ShoppingBag,
  HardHat,
  Megaphone,
  Mail,
  LogOut,
  Moon,
  Sun,
  PanelLeftClose,
  PanelLeftOpen,
  Landmark,
  Monitor,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";
import { M } from "../theme";
import { useMobileThemeMode } from "../lib/theme-mode";
import { getCurrentUser, clearAuth } from "@/lib/auth";
import { setPreferDesktop } from "@/lib/prefer-desktop";
import { usePermissions } from "@/lib/use-permission";
import { FINANCE_NAV_GATES } from "../finance-menu";
import { MOBILE_NAV_GATE } from "../nav";

type RailEntry =
  | { kind: "section"; label: string }
  // navGate: desktop href whose server nav gate also hides this row (as in nav.ts).
  | { kind: "item"; key: string; label: string; icon: LucideIcon; path: string; navGate?: string; navGateAny?: string[] };

// dc12 Fold railDefs — same order + section labels.
const ENTRIES: RailEntry[] = [
  { kind: "section", label: "Workspace" },
  // The merged dashboard is THE Dashboard since 2026-10-17 (owner 2026-10-24:
  // "为什么还是 prototype"); the /m start page is Home.
  { kind: "item", key: "dashboard-prototype", label: "Dashboard", icon: LayoutDashboard, path: "/m/dashboard", navGate: DASHBOARD_NAV_HREF },
  { kind: "item", key: "home", label: "Home", icon: Home, path: "/m" },
  { kind: "section", label: "Sales & Customers" },
  { kind: "item", key: "sales", label: "Sales Orders", icon: ShoppingCart, path: "/m/sales", navGate: MOBILE_NAV_GATE["sales"] },
  { kind: "item", key: "delivery", label: "Delivery Orders", icon: Truck, path: "/m/delivery", navGate: MOBILE_NAV_GATE["delivery"] },
  { kind: "item", key: "invoices", label: "Receivables", icon: Wallet, path: "/m/invoices", navGate: MOBILE_NAV_GATE["invoices"] },
  { kind: "item", key: "servicecases", label: "Service Cases", icon: Wrench, path: "/m/servicecases", navGate: MOBILE_NAV_GATE["servicecases"] },
  { kind: "section", label: "Operations" },
  { kind: "item", key: "production", label: "Production", icon: Factory, path: "/m/production", navGate: MOBILE_NAV_GATE["production"] },
  { kind: "item", key: "warehouse", label: "Warehouse", icon: Warehouse, path: "/m/warehouse", navGate: MOBILE_NAV_GATE["warehouse"] },
  { kind: "item", key: "procurement", label: "Procurement", icon: ShoppingBag, path: "/m/procurement", navGate: MOBILE_NAV_GATE["procurement"] },
  { kind: "section", label: "People & Comms" },
  { kind: "item", key: "employees", label: "Employees", icon: HardHat, path: "/m/employees", navGate: MOBILE_NAV_GATE["employees"] },
  { kind: "item", key: "finance", label: "Finance", icon: Landmark, path: "/m/finance", navGateAny: FINANCE_NAV_GATES },
  { kind: "item", key: "announcements", label: "Announcements", icon: Megaphone, path: "/m/announcements", navGate: MOBILE_NAV_GATE["announcements"] },
  { kind: "item", key: "mailcenter", label: "Mail Center", icon: Mail, path: "/m/mail-center", navGate: MOBILE_NAV_GATE["mail-center"] },
];

function isActive(itemPath: string, pathname: string): boolean {
  if (itemPath === "/m") return pathname === "/m" || pathname === "/m/";
  return pathname.startsWith(itemPath);
}

export function LeftRail({
  compact = false,
  onToggle,
}: {
  compact?: boolean;
  onToggle: () => void;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { isNavAllowed } = usePermissions();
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
        {ENTRIES.map((e, i) => {
          if (e.kind === "item" && e.navGate && !isNavAllowed(e.navGate)) return null;
          if (e.kind === "item" && e.navGateAny && !e.navGateAny.some(isNavAllowed)) return null;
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
          const act = isActive(e.path, pathname);
          const Icon = e.icon;
          return (
            <button
              key={e.key}
              onClick={() => navigate(e.path)}
              aria-label={e.label}
              title={compact ? e.label : undefined}
              style={{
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
            </button>
          );
        })}
      </div>

      {/* Tablets have no NavDrawer, so this is their route to the desktop app.
          The flag is set before the full-page navigation so the desktop shell's
          mobile gate lets this device through (BUG-2026-10-02-250). */}
      <DesktopAppRow compact={compact} />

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
            <div style={{ fontSize: 10, color: M.muted }}>{role}</div>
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
