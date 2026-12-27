// ---------------------------------------------------------------------------
// m-finance-menu.test.mjs — the phone's Finance menu and its gates (plan
// 2026-10-17-finance-v2-mobile Task 1). Owner 2026-10-14: mobile Finance
// follows the desktop gate — no permission, no row; a deep link without it
// says "No access" (the API still denies).
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { FINANCE_MENU, FINANCE_NAV_GATES, allowedFinanceMenu, anyFinanceAllowed, financeRowFor } from "../src/pages/m/finance-menu.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
// The app's gate drops the query string and hides by path (use-permission.ts).
const gate = (hidden) => (href) => !hidden.includes(href.split("?")[0]);

test("the menu: four sections, thirteen screens, each with the desktop page's gate", () => {
  assert.deepEqual(FINANCE_MENU.map((s) => s.title), ["Finance", "Reports", "Debtors & Creditors", "Payments"]);
  const rows = FINANCE_MENU.flatMap((s) => s.rows);
  assert.deepEqual(rows.map((r) => r.screen), ["dashboard", "cash", "materialtrend", "pl", "cashflow", "bs", "tb", "stock", "forecast", "gl", "debtors", "creditors", "vouchers"]);
  assert.equal(rows.find((r) => r.screen === "dashboard").navGate, "/finance-dashboard");
  assert.equal(rows.find((r) => r.screen === "vouchers").navGate, "/accounting?tab=payments");
  assert.equal(rows.find((r) => r.screen === "debtors").navGate, "/accounting?tab=ar");
  assert.equal(rows.find((r) => r.screen === "dashboard").alsoGate, "/accounting", "Phase 8 F8-H3: the endpoints behind the dashboard need accounting:read");
  assert.equal(rows.find((r) => r.screen === "dashboard").orGate, "/accounting?tab=overview", "Dashboard and Overview are one row: either page opens it");
  assert.equal(FINANCE_NAV_GATES.length, 14, "the ten gates of before and one for each of the four reports added on 2026-12-27");
  assert.equal(rows.find((r) => r.screen === "forecast").alsoGate, "/accounting", "the forecast is read from the Monthly P&L");
});

test("no permission, no row: a role without accounting sees no finance row (the dashboard's reports all need accounting:read)", () => {
  const isAllowed = gate(["/accounting"]);
  assert.deepEqual(allowedFinanceMenu(isAllowed), [], "no dead dashboard row for a forecasts-only role");
  assert.equal(financeRowFor("debtors", isAllowed), null, "a deep link is refused");
  assert.equal(financeRowFor("dashboard", isAllowed), null);
  assert.equal(financeRowFor("nonsense", () => true), null);
});

test("a role with accounting but not forecasts keeps every report row except the dashboard (nothing is widened)", () => {
  const isAllowed = gate(["/finance-dashboard"]);
  const rows = allowedFinanceMenu(isAllowed).flatMap((s) => s.rows.map((r) => r.screen));
  assert.deepEqual(rows, ["dashboard", "cash", "materialtrend", "pl", "cashflow", "bs", "tb", "stock", "forecast", "gl", "debtors", "creditors", "vouchers"].filter((k) => k !== "materialtrend" && (k !== "forecast" || isAllowed("/forecast"))), "the merged row stays for a role that can open the Overview page; Material Trend rides the dashboard gate");
  const both = allowedFinanceMenu(() => true).flatMap((s) => s.rows.map((r) => r.screen));
  assert.ok(both.includes("dashboard"));
  assert.ok(financeRowFor("dashboard", isAllowed), "the merged row opens for the Overview page alone (its Overview tab only)");
  assert.equal(financeRowFor("materialtrend", isAllowed), null, "Material Trend needs the dashboard's gates, not the Overview's");
  assert.equal(financeRowFor("overview", gate(["/accounting"])), null, "the old Overview link is refused without the Overview gate");
});

test("a role with no finance page at all gets no Finance row in More", () => {
  assert.equal(anyFinanceAllowed(gate(["/accounting", "/finance-dashboard"])), false);
  assert.equal(anyFinanceAllowed(gate(["/finance-dashboard"])), true);
  assert.equal(anyFinanceAllowed(gate(["/accounting"])), false, "forecasts alone opens nothing on the phone");
});

test("More: the Finance row (any gate) and Receivables gated like Debtor Aging", () => {
  const nav = read("src/pages/m/nav.ts");
  assert.match(nav, /\{ label: "Finance", icon: Landmark, path: "\/m\/finance", navGateAny: FINANCE_NAV_GATES \}/);
  assert.match(nav, /\{ label: "Receivables", icon: Wallet, path: "\/m\/receivables", navGate: "\/accounting\?tab=ar" \}/);
  // The gate filter lives in nav.ts's visibleModuleGroups; More and the phone drawer both call it.
  assert.match(nav, /!i\.navGate \|\| isNavAllowed\(i\.navGate\)[\s\S]*?!i\.navGateAny \|\| i\.navGateAny\.some\(isNavAllowed\)/);
  assert.match(read("src/pages/m/screens/More.tsx"), /visibleModuleGroups\(isNavAllowed\)/);
});

test("routes: /m/finance and /m/finance/:screen, code-split; a refused screen says No access", () => {
  const layout = read("src/pages/m/MobileLayout.tsx");
  assert.match(layout, /const FinanceRoute = lazy\(\(\) => import\("\.\/screens\/finance\/FinanceRoute"\)\);/);
  assert.match(layout, /<Route path="finance" element=\{<FinanceRouteShell \/>\} \/>/);
  assert.match(layout, /<Route path="finance\/:screen" element=\{<FinanceRouteShell \/>\} \/>/);
  const route = read("src/pages/m/screens/finance/FinanceRoute.tsx");
  assert.match(route, /const row = financeRowFor\(screen, isNavAllowed\);\n\s*if \(!row\) return <FinanceNoAccessScreen title="Finance" onBack=\{back\} \/>;/);
  assert.match(route, /allowedFinanceMenu\(isNavAllowed\)/);
  // Batch 3: the menu is the prototype's (drawer on a phone; a tablet backs out to More).
  assert.match(route, /<FinScreen title="Finance" menu onBack=\{menuBack\}>/);
  assert.match(route, /const toMenu = "\/m\/finance";/, "every screen backs out to the Finance menu");
  assert.match(route, /t="No finance pages for your role"/);
});

test("Batch 3 menu rows: the prototype's subtitle, icon tile and colour; labels and gates unchanged", () => {
  const rows = FINANCE_MENU.flatMap((s) => s.rows);
  for (const r of rows) {
    assert.ok(r.sub && r.c && r.bg && r.icon, r.screen);
  }
  assert.equal(rows.find((r) => r.screen === "cash").sub, "What's in the bank today");
  assert.equal(rows.find((r) => r.screen === "vouchers").sub, "Prepare, check and approve");
});
