// ---------------------------------------------------------------------------
// phone-screens — which computer addresses have their own phone screen.
//
// ONE precise rule: a list page is named by its exact address, a record by its
// pattern. Every other address of the computer app (src/dashboard-routes.tsx)
// opens the full page inside the phone frame (layouts/DashboardLayout). A wide
// prefix rule is what sent /inventory/stock-take to /m/inventory, so there is
// none here: a new computer page opens on a phone without being listed.
//
// Pure and import-free, so the node tests load it directly.
// ---------------------------------------------------------------------------

/** Computer list page → phone screen. Exact addresses only. */
const LIST_SCREENS: Record<string, string> = {
  "/announcements": "/m/announcements",
  "/customers": "/m/customers",
  "/delivery": "/m/delivery",
  "/employees": "/m/employees",
  "/finance-dashboard": "/m/finance/dashboard",
  "/forecast": "/m/finance/forecast",
  "/inventory": "/m/inventory",
  "/invoices": "/m/invoices",
  "/it-support": "/m/it-support",
  "/mail-center": "/m/mail-center",
  "/meetings": "/m/meetings",
  "/notifications": "/m/updates",
  "/planning": "/m/planning",
  "/procurement": "/m/procurement",
  "/procurement/grn": "/m/procurement?sec=grn",
  "/procurement/pi": "/m/procurement?sec=pi",
  "/procurement/maintenance": "/m/suppliers",
  "/production": "/m/production",
  "/production/outsource-issue": "/m/outsource-issue",
  "/products": "/m/products",
  "/rd": "/m/rd",
  "/sales": "/m/sales",
  "/service-cases": "/m/servicecases",
  "/service-order": "/m/serviceorders",
  "/service-orders": "/m/serviceorders",
  "/settings/users": "/m/usermgmt",
  "/warehouse": "/m/warehouse",
  // Addresses older notices carry; the computer app has no such page.
  "/finance": "/m/finance",
  "/finance/invoices": "/m/invoices",
};

/** Computer record page → phone screen: [address pattern, phone path for the id]. */
const RECORD_SCREENS: [RegExp, (id: string) => string][] = [
  [/^\/sales\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/sales/${id}`],
  [/^\/delivery\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/delivery/${id}`],
  [/^\/invoices\/(?!(?:create|new|payments|supplier-payments|credit-notes|debit-notes|e-invoice|price-summary)$)([^/]+)$/, (id) => `/m/invoices/${id}`],
  [/^\/customers\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/customers/${id}`],
  [/^\/suppliers\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/suppliers/${id}`],
  [/^\/service-cases\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/servicecases/${id}`],
  [/^\/service-order\/create$/, () => "/m/serviceorders/sv/new"],
  [/^\/service-order\/([^/]+)\/edit$/, (id) => `/m/serviceorders/sv/${id}/edit`],
  [/^\/service-order\/(?!(?:create|new)$)([^/]+)$/, (id) => `/m/serviceorders/sv/${id}`],
  [/^\/service-orders\/([^/]+)$/, (id) => `/m/serviceorders/${id}`],
  [/^\/mail-center\/(?!(?:settings|admin|new)$)([^/]+)$/, (id) => `/m/mail-center/${id}`],
  [/^\/rd\/(?!maintenance$)([^/]+)$/, (id) => `/m/rd/${id}`],
  // Production order ids; the department pages and the scanners are words, not ids.
  [/^\/production\/(pord-[^/]+)$/, (id) => `/m/production/${id}`],
  [/^\/procurement\/grn\/(grn-[^/]+)$/, (id) => `/m/procurement/${id}`],
  [/^\/procurement\/pi\/(pi-[^/]+)$/, (id) => `/m/procurement/${id}`],
  [/^\/procurement\/(?!(?:create|new|reports|grn|pi|pricing|maintenance|in-transit)$)([^/]+)$/, (id) => `/m/procurement/${id}`],
];

/** Accounting is one address with tabs; these tabs have a phone screen. */
const ACCOUNTING_SCREENS: Record<string, string> = {
  overview: "/m/finance/overview",
  pl: "/m/finance/pl",
  cashflow: "/m/finance/cashflow",
  bs: "/m/finance/bs",
  dailycash: "/m/finance/cash",
  payments: "/m/finance/vouchers",
  ar: "/m/finance/debtors",
  ap: "/m/finance/creditors",
  tb: "/m/finance/tb",
  stock: "/m/finance/stock",
};

/** The phone screen for a computer address, or null when the full page is the screen. */
export function phoneScreenFor(pathname: string, search = ""): string | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  const q = new URLSearchParams(search);
  if (path === "/" || path === "/dashboard" || path === "/dashboard-experimental") {
    const tab = q.get("tab");
    const sub = q.get("sub");
    if (tab && /^[a-z]+$/.test(tab)) return `/m?view=${tab}${sub && /^[a-z-]+$/.test(sub) ? `&sub=${sub}` : ""}`;
    return "/m";
  }
  if (path === "/accounting") {
    const tab = q.get("tab") ?? "overview";
    const pv = q.get("pv");
    // "Pay this bill" (pay=) fills the AP payment form, which only the full page has.
    if (tab === "payments" && q.get("pay")) return null;
    if (tab === "payments" && pv && pv !== "." && pv !== "..") return `/m/finance/vouchers/${encodeURIComponent(pv)}`;
    // A link into one account's ledger keeps its account and dates.
    if (tab === "gl") {
      const keep = new URLSearchParams();
      for (const k of ["account", "from", "to"]) { const v = q.get(k); if (v) keep.set(k, v); }
      const kept = keep.toString(); // not keep.size: older iPhones lack it
      return `/m/finance/gl${kept ? `?${kept}` : ""}`;
    }
    return Object.prototype.hasOwnProperty.call(ACCOUNTING_SCREENS, tab) ? ACCOUNTING_SCREENS[tab] : null;
  }
  if (path === "/it-support") {
    const ticket = q.get("ticket");
    return ticket ? `/m/it-support?ticket=${encodeURIComponent(ticket)}` : "/m/it-support";
  }
  // Computer links that name one record in the query.
  const po = path === "/production" ? q.get("po") : null;
  if (po) return `/m/production/${encodeURIComponent(po)}`;
  const editId = path === "/customers" ? q.get("edit") : null;
  if (editId) return `/m/customers/${encodeURIComponent(editId)}`;
  // The price comparison is a tab of the computer's supplier page only.
  if (path === "/procurement/maintenance" && q.get("tab") && q.get("tab") !== "suppliers") return null;

  // The phone screen has the same two tabs, so a link keeps the one it names.
  const planTab = path === "/planning" ? q.get("tab") : null;
  if (planTab === "tracker" || planTab === "capacity") return `/m/planning?tab=${planTab}`;

  if (Object.prototype.hasOwnProperty.call(LIST_SCREENS, path)) return LIST_SCREENS[path];
  for (const [re, to] of RECORD_SCREENS) {
    const m = re.exec(path);
    if (m) return to(m[1]);
  }
  return null;
}

// ── Full pages ─────────────────────────────────────────────────────────────

/** First segment of every computer address, so a stored link to anything else is never followed. */
export const FULL_PAGE_SECTIONS = new Set([
  "accounting", "admin", "agents", "analytics", "announcements", "board-report", "bom", "cnc-templates",
  "consignment", "customers", "daily-report", "dashboard", "dashboard-b", "dashboard-experimental", "delivery",
  "delivery-returns", "delivery-test", "employees", "finance", "finance-dashboard", "forecast", "inventory",
  "invoices", "it-support", "kpi", "leads", "mail-center", "maintenance", "meetings", "notifications", "planning",
  "procurement", "production", "production-test", "products", "purchase-returns", "quality", "rd", "reports",
  "sales", "service-cases", "service-order", "service-orders", "settings", "setup-2fa", "suppliers", "warehouse",
]);

/** Added to a nav-trail entry that showed a full page on a phone, so Back may return to it. */
export const FULL_PAGE_MARK = "#full";

/** Router state that asks for the full page of an address that also has a phone screen. */
export const FULL_PAGE_STATE = { fullPage: true } as const;

export function asksFullPage(state: unknown): boolean {
  return (state as { fullPage?: unknown } | null | undefined)?.fullPage === true;
}

/** Addresses above a full page that are not pages themselves. */
const NOT_A_PAGE = new Set(["/admin", "/analytics", "/planning/dept", "/production/department"]);

/** Where Back goes from a full page that was opened cold: its list, else the menu. */
export function fullPageParent(pathname: string): string {
  const path = pathname.split("?")[0].split("#")[0].replace(/\/+$/, "");
  const product = /^\/products\/([^/]+)\/(?:bom|documents|costing|customers)$/.exec(path);
  if (product) return `/m/products/${product[1]}`;
  const segs = path.split("/").filter(Boolean);
  while (segs.length > 1) {
    segs.pop();
    const up = `/${segs.join("/")}`;
    if (!NOT_A_PAGE.has(up)) return up;
  }
  return "/m/more";
}
