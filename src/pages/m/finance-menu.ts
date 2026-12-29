// ---------------------------------------------------------------------------
// The phone's Finance menu (finance v2, design "Hookka Reports Mobile"):
// three sections, each row a read-only screen under /m/finance/:screen, gated
// exactly like its desktop page (owner 2026-10-14: no permission = no row; a
// deep link without permission shows "No access" and the API still denies).
// ---------------------------------------------------------------------------
import type { LucideIcon } from "lucide-react";
import { ArrowLeftRight, BookOpen, Boxes, FileCheck2, FileSpreadsheet, HandCoins, Landmark, LayoutDashboard, Package, Receipt, Scale, TrendingUp } from "lucide-react";

// "overview" is no longer a menu row: Dashboard and Overview are one screen with two tabs (Home Finance v1). The slug
// stays a valid deep link and opens that screen on its Overview tab.
export type FinanceScreen = "dashboard" | "cash" | "overview" | "materialtrend" | "pl" | "cashflow" | "bs" | "tb" | "stock" | "forecast" | "gl" | "debtors" | "creditors" | "vouchers";

/** The Overview tab's own page gate (the desktop Overview tab). */
export const OVERVIEW_GATE = "/accounting?tab=overview";

/** `sub`, `c` (icon colour) and `bg` (tile) are the Batch 3 prototype's menu row. */
export type FinanceRow = {
  screen: FinanceScreen; label: string; sub: string; icon: LucideIcon; c: string; bg: string; navGate: string;
  /** A second gate that must ALSO pass. The Finance Dashboard page is gated on forecasts, but every report behind it
   *  needs accounting:read (Phase 8, F8-H3): a role with only one of them saw a row that opened onto a 403. Requiring both
   *  only ever hides that dead row; it never shows a row to a role that could not see it before. */
  alsoGate?: string;
  /** An alternative gate: the row is allowed when `navGate` (+ `alsoGate`) passes OR this one does. Used by the merged
   *  Dashboard | Overview row so that a role who could open either page before still sees the row, and nobody sees it who
   *  could open neither. Each tab inside keeps its own gate (see `financeTabsFor`). */
  orGate?: string;
};

export const FINANCE_MENU: { title: string; rows: FinanceRow[] }[] = [
  {
    title: "Finance",
    rows: [
      { screen: "dashboard", label: "Finance Dashboard", sub: "Dashboard and Overview", icon: LayoutDashboard, c: "#6B5C32", bg: "#F4EFE6", navGate: "/finance-dashboard", alsoGate: "/accounting", orGate: OVERVIEW_GATE },
      { screen: "cash", label: "Daily Cash Position", sub: "What's in the bank today", icon: Landmark, c: "#2B5797", bg: "#E3EAF5", navGate: "/accounting?tab=dailycash" },
    ],
  },
  {
    title: "Reports",
    rows: [
      // Material Trend reads the Finance Dashboard's own payload, so it is gated exactly like the dashboard.
      { screen: "materialtrend", label: "Material Trend", sub: "Material cost vs plan, by month", icon: Package, c: "#6B4A6D", bg: "#F1E9F0", navGate: "/finance-dashboard", alsoGate: "/accounting" },
      { screen: "pl", label: "P&L", sub: "Profit and loss statement", icon: FileSpreadsheet, c: "#6B4A6D", bg: "#F1E9F0", navGate: "/accounting?tab=pl" },
      { screen: "cashflow", label: "Cash Flow", sub: "Money in and out by month", icon: ArrowLeftRight, c: "#3E6570", bg: "#E0EDF0", navGate: "/accounting?tab=cashflow" },
      { screen: "bs", label: "Balance Sheet", sub: "Assets, liabilities and equity", icon: Scale, c: "#85600F", bg: "#FAEFCB", navGate: "/accounting?tab=bs" },
      { screen: "tb", label: "Trial Balance", sub: "Every account's balance", icon: Scale, c: "#6B5C32", bg: "#F4EFE6", navGate: "/accounting?tab=tb" },
      { screen: "stock", label: "Stock Summary", sub: "Opening, bought, used and closing", icon: Boxes, c: "#4F7C3A", bg: "#EEF3E4", navGate: "/accounting?tab=stock" },
      // The forecast is read from the Monthly P&L (accounting:read); a role with the Forecast page alone keeps the full page.
      { screen: "forecast", label: "Forecast P&L", sub: "The months ahead beside the actual", icon: TrendingUp, c: "#3E6570", bg: "#E0EDF0", navGate: "/forecast", alsoGate: "/accounting" },
      { screen: "gl", label: "General Ledger", sub: "Entries behind any account", icon: BookOpen, c: "#2B5797", bg: "#E3EAF5", navGate: "/accounting?tab=gl" },
    ],
  },
  {
    title: "Debtors & Creditors",
    rows: [
      { screen: "debtors", label: "Debtor Aging", sub: "Who owes us, by month", icon: HandCoins, c: "#4F7C3A", bg: "#EEF3E4", navGate: "/accounting?tab=ar" },
      { screen: "creditors", label: "Creditor Aging", sub: "What we owe, by month", icon: Receipt, c: "#9A3A2D", bg: "#FBE7E3", navGate: "/accounting?tab=ap" },
    ],
  },
  {
    // The one screen that is not read-only: scan a bill into a draft voucher and walk it along the approval steps.
    title: "Payments",
    rows: [{ screen: "vouchers", label: "Payment Vouchers", sub: "Prepare, check and approve", icon: FileCheck2, c: "#6B5C32", bg: "#F4EFE6", navGate: "/accounting?tab=payments" }],
  },
];

/** Whether a role may open a row: its page gate, and its second gate when it has one. */
export const rowAllowed = (r: FinanceRow, isAllowed: (href: string) => boolean): boolean =>
  (isAllowed(r.navGate) && (!r.alsoGate || isAllowed(r.alsoGate))) || (!!r.orGate && isAllowed(r.orGate));

/** The tabs of the merged Dashboard | Overview screen a role may open — each keeps the gate its own page had. */
export function financeTabsFor(isAllowed: (href: string) => boolean): { dash: boolean; ov: boolean } {
  return { dash: isAllowed("/finance-dashboard") && isAllowed("/accounting"), ov: isAllowed(OVERVIEW_GATE) };
}

/** The menu as a role sees it: allowed rows only, empty sections dropped. */
export function allowedFinanceMenu(isAllowed: (href: string) => boolean) {
  return FINANCE_MENU.map((s) => ({ ...s, rows: s.rows.filter((r) => rowAllowed(r, isAllowed)) })).filter((s) => s.rows.length > 0);
}

/** Every gate in the menu — the More row shows when any one is allowed. */
export const FINANCE_NAV_GATES: string[] = [...new Set(FINANCE_MENU.flatMap((s) => s.rows.flatMap((r) => [r.navGate, ...(r.alsoGate ? [r.alsoGate] : []), ...(r.orGate ? [r.orGate] : [])])))];

/** Whether More shows the Finance row at all. */
export function anyFinanceAllowed(isAllowed: (href: string) => boolean): boolean {
  return FINANCE_MENU.some((s) => s.rows.some((r) => rowAllowed(r, isAllowed)));
}

/** The row for a screen slug, if it exists and the role may open it. */
export function financeRowFor(screen: string | undefined, isAllowed: (href: string) => boolean): FinanceRow | null {
  // The old Overview slug opens the merged screen, but only for a role that could open the Overview page.
  if (screen === "overview") {
    const dash = FINANCE_MENU[0].rows[0];
    return isAllowed(OVERVIEW_GATE) ? dash : null;
  }
  for (const s of FINANCE_MENU) for (const r of s.rows) if (r.screen === screen) return rowAllowed(r, isAllowed) ? r : null;
  return null;
}
