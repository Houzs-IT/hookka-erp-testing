// Navigation model for the mobile (phone) UI.
//
// - TABS: the 5 bottom-tab destinations (Home, Sales, Products, Delivery, Procurement).
// - MORE_GROUPS: the grouped module list shown in the phone NavDrawer and on
//   the /m/more screen. Each row routes to a module screen under /m/*.
//   NO QR-scan tab anywhere.
import { DASHBOARD_NAV_HREF } from "./screens/dashboard/dashboard-m-lib";
import {
  Home,
  ShoppingCart,
  Factory,
  ShoppingBag,
  Truck,
  Megaphone,
  Mail,
  Users,
  CalendarRange,
  Warehouse,
  Package,
  Receipt,
  UserSquare,
  Wrench,
  LifeBuoy,
  CalendarDays,
  UserPlus,
  Shapes,
  HardHat,
  Wallet,
  FlaskConical,
  LayoutDashboard,
  Landmark,
  PackageOpen,
  type LucideIcon,
} from "lucide-react";
import { FINANCE_NAV_GATES } from "./finance-menu";

export type TabKey = "home" | "sales" | "products" | "delivery" | "procure";

export type TabDef = {
  key: TabKey;
  label: string;
  icon: LucideIcon;
  /** Route this tab navigates to. */
  path: string;
  /** Other route prefixes that also light this tab up. */
  alsoActiveOn?: string[];
  /** Desktop href whose server nav gate also hides this tab (see MOBILE_NAV_GATE). */
  navGate?: string;
};

/**
 * Phase 6 D6-H2: the desktop menu link whose SERVER nav gate (navHidden, built from nav-permissions.ts NAV_RESOURCE) also guards
 * each phone screen, keyed by the first segment after /m/. A screen with no entry is ungated on the desktop too (Meetings and
 * IT Support: every login uses them; the legacy Service Orders list has no desktop NAV_RESOURCE row, so it is flagged for owner
 * review, not guessed). 3PL Providers is a tab of the desktop Delivery page, so it follows Delivery.
 */
export const MOBILE_NAV_GATE: Record<string, string> = {
  announcements: "/announcements",
  "mail-center": "/mail-center",
  sales: "/sales",
  delivery: "/delivery",
  logistics: "/delivery",
  invoices: "/invoices",
  customers: "/customers",
  servicecases: "/service-cases",
  serviceorders: "/service-order",
  production: "/production",
  products: "/products",
  warehouse: "/warehouse",
  rd: "/rd",
  procurement: "/procurement",
  suppliers: "/procurement/maintenance",
  employees: "/employees",
};

// Bottom-nav: 5 equal flat tabs (owner 2026-10-12 phone nav shell; Products
// added in the middle 2026-10-13): Home · Sales · Products · Delivery · Procurement.
// Products stays in the drawer too (redundant by design).
// The raised centre "More" button is gone — every other module now lives in
// the left drawer (NavDrawer), opened from the hamburger in the header.
// /m/more stays routable and renders the same menu content.
export const TABS: TabDef[] = [
  { key: "home", label: "Home", icon: Home, path: "/m" },
  { key: "sales", label: "Sales", icon: ShoppingCart, path: "/m/sales", navGate: MOBILE_NAV_GATE["sales"] },
  { key: "products", label: "Products", icon: Shapes, path: "/m/products", navGate: MOBILE_NAV_GATE["products"] },
  { key: "delivery", label: "Delivery", icon: Truck, path: "/m/delivery", navGate: MOBILE_NAV_GATE["delivery"] },
  { key: "procure", label: "Procurement", icon: ShoppingBag, path: "/m/procurement", navGate: MOBILE_NAV_GATE["procurement"], alsoActiveOn: ["/m/suppliers"] },
];

/** True when `pathname` is `base` itself or a route below it (segment match,
 * so /m/sales does not claim /m/salesxyz). */
function underPath(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

/** The bottom tab the current route belongs to, or null when the route is not
 * a tab destination (a drawer module, /m/more, …) — then no tab is lit. */
export function activeTabFor(pathname: string): TabKey | null {
  if (pathname === "/m" || pathname === "/m/") return "home";
  for (const t of TABS) {
    if (t.key === "home") continue;
    if ([t.path, ...(t.alsoActiveOn ?? [])].some((p) => underPath(pathname, p))) {
      return t.key;
    }
  }
  return null;
}


export type ModuleLink = {
  label: string;
  icon: LucideIcon;
  /** Route under /m/*. Phase 2 replaces placeholders with real screens. */
  path: string;
  /**
   * Optional red count badge (design source: e.g. an unread count on Mail /
   * Announcements). Left unset until a real count source is wired — we never
   * fabricate a number. // TODO: populate from unread mail / new announcements.
   */
  badge?: string | number;
  /**
   * Desktop href whose server-side nav gate (navHidden) also gates this row:
   * More hides the row when usePermissions().isNavAllowed(navGate) is false.
   */
  navGate?: string;
  /** Several desktop hrefs: the row shows when ANY of them is allowed (the
   *  Finance menu row — it opens a menu of screens, each gated on its own). */
  navGateAny?: string[];
  /** Shown only to SUPER_ADMIN — mirrors a desktop page wrapped in
   *  <RequireRole role="SUPER_ADMIN"> (User Management = /settings/users).
   *  Applied by withRoleGates(); hidden while the role is still unknown. */
  superAdminOnly?: boolean;
};

export type ModuleGroup = {
  title: string;
  items: ModuleLink[];
};

// Group order + items per dc12 design v12 More menu:
//   Overview → Sales & Customers → Service & Support → Production →
//   Warehouse & Procurement → People & Finance → System.
// Order is owner-exacting (the design source's grouping); icons match the
// dc12 lucide names (megaphone / mail / shopping-cart / users / truck /
// receipt / wrench / factory / calendar-days / shapes / warehouse / package
// / shopping-bag / building-2 / hard-hat / wallet / user-plus).
export const MORE_GROUPS: ModuleGroup[] = [
  {
    title: "Overview",
    items: [
      { label: "Dashboard", icon: LayoutDashboard, path: "/m/dashboard", navGate: DASHBOARD_NAV_HREF },
      { label: "Announcements", icon: Megaphone, path: "/m/announcements", navGate: MOBILE_NAV_GATE["announcements"] },
      { label: "Mail Center", icon: Mail, path: "/m/mail-center", navGate: MOBILE_NAV_GATE["mail-center"] },
    ],
  },
  {
    title: "Sales & Customers",
    items: [
      { label: "Sales Orders", icon: ShoppingCart, path: "/m/sales", navGate: MOBILE_NAV_GATE["sales"] },
      { label: "Delivery Orders", icon: Truck, path: "/m/delivery", navGate: MOBILE_NAV_GATE["delivery"] },
      { label: "Invoices", icon: Receipt, path: "/m/invoices", navGate: MOBILE_NAV_GATE["invoices"] },
      { label: "Customers", icon: Users, path: "/m/customers", navGate: MOBILE_NAV_GATE["customers"] },
    ],
  },
  {
    title: "Service & Support",
    items: [
      { label: "Service Cases", icon: Wrench, path: "/m/servicecases", navGate: MOBILE_NAV_GATE["servicecases"] },
      { label: "Service Orders", icon: Wrench, path: "/m/serviceorders", navGate: MOBILE_NAV_GATE["serviceorders"] },
    ],
  },
  {
    title: "Production",
    items: [
      { label: "Production Orders", icon: Factory, path: "/m/production", navGate: MOBILE_NAV_GATE["production"] },
      // Gated like the desktop /planning page (scheduling), Final Batch 5.
      { label: "Planning", icon: CalendarRange, path: "/m/planning", navGate: "/planning" },
      { label: "Outsource Work", icon: PackageOpen, path: "/m/outsource-issue", navGate: "/production/outsource-issue" },
      { label: "Products", icon: Shapes, path: "/m/products", navGate: MOBILE_NAV_GATE["products"] },
      { label: "Warehouse", icon: Warehouse, path: "/m/warehouse", navGate: MOBILE_NAV_GATE["warehouse"] },
      { label: "R&D Projects", icon: FlaskConical, path: "/m/rd", navGate: MOBILE_NAV_GATE["rd"] },
    ],
  },
  {
    title: "Warehouse & Procurement",
    items: [
      // Gated like the desktop /inventory page (inventory), Final Batch 5.
      { label: "Inventory", icon: Package, path: "/m/inventory", navGate: "/inventory" },
      { label: "Purchase Orders", icon: ShoppingBag, path: "/m/procurement", navGate: MOBILE_NAV_GATE["procurement"] },
      { label: "Suppliers", icon: UserSquare, path: "/m/suppliers", navGate: MOBILE_NAV_GATE["suppliers"] },
      { label: "3PL Providers", icon: Truck, path: "/m/logistics", navGate: MOBILE_NAV_GATE["logistics"] },
    ],
  },
  {
    title: "People & Finance",
    items: [
      { label: "Employees", icon: HardHat, path: "/m/employees", navGate: MOBILE_NAV_GATE["employees"] },
      // Finance v2 mobile: the Finance menu, shown when any of its screens is allowed.
      { label: "Finance", icon: Landmark, path: "/m/finance", navGateAny: FINANCE_NAV_GATES },
      // Gated like the desktop Debtor Aging it reads (owner 2026-10-14).
      { label: "Receivables", icon: Wallet, path: "/m/receivables", navGate: "/accounting?tab=ar" },
    ],
  },
  // System — owner 2026-06-28 design v12: User Management is a SUPER_ADMIN
  // tool, like the desktop /settings/users (RequireRole SUPER_ADMIN), so the
  // row is superAdminOnly (Final Batch 5). The screen is
  // src/pages/m/screens/usermgmt (invite-only on mobile).
  {
    title: "System",
    items: [
      { label: "User Management", icon: UserPlus, path: "/m/usermgmt", superAdminOnly: true },
      { label: "Meetings", icon: CalendarDays, path: "/m/meetings" },
      { label: "IT Support", icon: LifeBuoy, path: "/m/it-support" },
    ],
  },
];

/**
 * The module groups a user may see, optionally narrowed by a search query
 * (case-insensitive match on the row label or its group title). Rows with a
 * navGate follow the server's nav gate (navHidden); groups left empty drop out.
 * Shared by the More screen and the phone NavDrawer so both show the same list.
 */
export function visibleModuleGroups(
  isNavAllowed: (href: string) => boolean,
  query = "",
  groups: ModuleGroup[] = MORE_GROUPS,
): ModuleGroup[] {
  const q = query.trim().toLowerCase();
  return groups
    .map((g) => {
      // BOTH gates, or the ones that carry only `navGateAny` are never
      // filtered at all: `!i.navGate` is true for them, so the row shows to
      // everyone. Finance is exactly such a row (FINANCE_NAV_GATES), and
      // LeftRail has always checked both — this surface silently stopped
      // when the filter moved here out of screens/More.tsx.
      const allowed = g.items.filter(
        (i) =>
          (!i.navGate || isNavAllowed(i.navGate)) &&
          (!i.navGateAny || i.navGateAny.some(isNavAllowed)),
      );
      const groupHit = q !== "" && g.title.toLowerCase().includes(q);
      return {
        ...g,
        items: q === "" || groupHit
          ? allowed
          : allowed.filter((i) => i.label.toLowerCase().includes(q)),
      };
    })
    .filter((g) => g.items.length > 0);
}

/**
 * Drops rows marked superAdminOnly unless the server-reported role is
 * SUPER_ADMIN (null = still loading = hidden, like desktop RequireRole).
 * Wraps visibleModuleGroups(...) at every menu surface; groups left empty drop out.
 */
export function withRoleGates(groups: ModuleGroup[], role: string | null): ModuleGroup[] {
  if (role === "SUPER_ADMIN") return groups;
  return groups
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.superAdminOnly) }))
    .filter((g) => g.items.length > 0);
}

/** The phone menus' Meetings row carries the unread meeting updates (lib/meetings-unread.ts). */
export function withMeetingsBadge(groups: ModuleGroup[], unread: number): ModuleGroup[] {
  if (unread <= 0) return groups;
  return groups.map((g) => ({
    ...g,
    items: g.items.map((i) => (i.path === "/m/meetings" ? { ...i, badge: unread > 99 ? "99+" : unread } : i)),
  }));
}

export type MenuBadgeCounts = { meetings: number; mail: number; it: number };
const BADGE_PATHS: Record<string, keyof MenuBadgeCounts> = { "/m/meetings": "meetings", "/m/mail-center": "mail", "/m/it-support": "it" };

/** Phase 6 D6-M6: the phone menus' Meetings, Mail Center and IT Support rows carry the same counts as the desktop sidebar. */
export function withMenuBadges(groups: ModuleGroup[], counts: MenuBadgeCounts): ModuleGroup[] {
  if (counts.meetings <= 0 && counts.mail <= 0 && counts.it <= 0) return groups;
  return groups.map((g) => ({
    ...g,
    items: g.items.map((i) => {
      const key = BADGE_PATHS[i.path];
      const n = key ? counts[key] : 0;
      return n > 0 ? { ...i, badge: n > 99 ? "99+" : n } : i;
    }),
  }));
}

/** The bottom tabs this person may use (a tab whose desktop link is hidden for the role is dropped; Home always stays). */
export function visibleTabs(isNavAllowed: (href: string) => boolean): TabDef[] {
  return TABS.filter((t) => !t.navGate || isNavAllowed(t.navGate));
}

export type RouteDecision = "allow" | "loading" | "denied";

/**
 * Direct URL access (Phase 6 D6-H2): a typed or bookmarked /m/<screen> is checked with the SAME gate as its menu row. While the
 * permission set is still loading a gated screen waits ("loading"), because isNavAllowed fails open until the list arrives.
 * Screens with no gate (Home, Meetings, IT Support, More, Updates, ...) are always allowed. The API still refuses the data either
 * way; this only keeps a role off a screen it would see as a dead end.
 */
export function mobileRouteDecision(
  pathname: string,
  s: { loading: boolean; isNavAllowed: (href: string) => boolean; role: string | null },
): RouteDecision {
  const seg = pathname.replace(/^\/m\/?/, "").split("/")[0] ?? "";
  if (!seg) return "allow";
  if (seg === "usermgmt") return s.loading || s.role == null ? "loading" : s.role === "SUPER_ADMIN" ? "allow" : "denied";
  const items = MORE_GROUPS.flatMap((g) => g.items).filter((i) => i.path === `/m/${seg}`);
  const gate = MOBILE_NAV_GATE[seg] ?? items[0]?.navGate;
  const any = items[0]?.navGateAny;
  if (!gate && !any) return "allow";
  if (s.loading) return "loading";
  if (gate && !s.isNavAllowed(gate)) return "denied";
  if (any && !any.some(s.isNavAllowed)) return "denied";
  return "allow";
}
