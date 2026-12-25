// Phase 6 D6-H2: phone menu, tabs and DIRECT URLs follow the server nav gate (nav-permissions.ts), tested with mocked roles.
// The hidden-prefix list is built by the SERVER's own hiddenNavPrefixes, and isNavAllowed is the client's rule
// (use-permission.ts), so a role here is seen exactly as the app sees it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hiddenNavPrefixes } from "../src/api/lib/nav-permissions.ts";
import { MORE_GROUPS, MOBILE_NAV_GATE, TABS, visibleTabs, visibleModuleGroups, withMenuBadges, mobileRouteDecision } from "../src/pages/m/nav.ts";
import { itUnreadCount } from "../src/lib/it-unread.ts";
import { navAllowed } from "../src/lib/nav-allowed.ts";

const allowedFor = (perms) => {
  const hidden = hiddenNavPrefixes(new Set(perms));
  return (href) => navAllowed(hidden, href);
};
const read = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");

// A salesperson: sales, delivery, customers, products, invoices; nothing else.
const SALES = ["sales-orders:read", "delivery-orders:read", "customers:read", "products:read", "invoices:read", "announcements:read", "notifications:read"];
const ADMIN = ["*"];
const NOBODY = ["notifications:read"];

test("every gated phone row maps to a desktop link that NAV_RESOURCE really guards", () => {
  for (const [seg, href] of Object.entries(MOBILE_NAV_GATE)) {
    assert.ok(hiddenNavPrefixes(new Set([])).some((p) => href === p || href.startsWith(`${p}/`)), `${seg} -> ${href} has a server gate`);
  }
});

test("a salesperson sees only their rows and tabs; an admin sees everything", () => {
  const sales = allowedFor(SALES);
  const labels = (ok) => visibleModuleGroups(ok).flatMap((g) => g.items.map((i) => i.label));
  const s = labels(sales);
  for (const l of ["Sales Orders", "Delivery Orders", "Invoices", "Customers", "Products", "Announcements"]) assert.ok(s.includes(l), l);
  for (const l of ["Employees", "Purchase Orders", "Suppliers", "Warehouse", "Production Orders", "R&D Projects", "Mail Center", "Service Cases"]) assert.ok(!s.includes(l), `${l} hidden`);
  assert.ok(s.includes("Meetings") && s.includes("IT Support"), "Meetings and IT Support are ungated on the desktop too");
  assert.deepEqual(visibleTabs(sales).map((t) => t.key), ["home", "sales", "products", "delivery"], "no Procurement tab");
  const admin = allowedFor(ADMIN);
  assert.deepEqual(visibleTabs(admin).map((t) => t.key), ["home", "sales", "products", "delivery", "procure"], "the owner's five");
  const only = (...hrefs) => (href) => hrefs.includes(href);
  assert.deepEqual(visibleTabs(only("/sales", "/products", "/production")).map((t) => t.key), ["home", "sales", "products", "production"], "the factory floor has its own tab");
  assert.deepEqual(visibleTabs(only("/procurement", "/warehouse")).map((t) => t.key), ["home", "procure", "warehouse"], "the store has its own tab");
  assert.ok(labels(admin).includes("Employees"));
});

test("direct URLs: allowed, denied and loading", () => {
  const sales = allowedFor(SALES), nobody = allowedFor(NOBODY), admin = allowedFor(ADMIN);
  const d = (path, ok, extra = {}) => mobileRouteDecision(path, { loading: false, isNavAllowed: ok, role: "STAFF", ...extra });
  assert.equal(d("/m/sales", sales), "allow");
  assert.equal(d("/m/sales/so-1", sales), "allow");
  assert.equal(d("/m/employees", sales), "denied", "typing /m/employees is refused");
  assert.equal(d("/m/employees/worker-1", sales), "denied");
  assert.equal(d("/m/procurement", sales), "denied");
  assert.equal(d("/m/suppliers", sales), "denied");
  assert.equal(d("/m/sales", nobody), "denied");
  assert.equal(d("/m/employees", admin), "allow");
  // ungated screens are always reachable
  for (const p of ["/m", "/m/", "/m/more", "/m/updates", "/m/meetings", "/m/it-support", "/m/not-a-screen"]) assert.equal(d(p, nobody), "allow", p);
  // loading: a gated screen waits (isNavAllowed fails open until the list arrives); an ungated one does not
  assert.equal(d("/m/employees", () => true, { loading: true }), "loading");
  assert.equal(d("/m/more", () => true, { loading: true }), "allow");
  // Finance row is gated by navGateAny; Dashboard by DASHBOARD_NAV_HREF is a menu row only (Home has its own screen)
  assert.equal(d("/m/finance", nobody), "denied");
  assert.equal(d("/m/finance", admin), "allow");
});

test("User Management is SUPER_ADMIN only, and waits while the role is unknown", () => {
  const ok = allowedFor(ADMIN);
  assert.equal(mobileRouteDecision("/m/usermgmt", { loading: false, isNavAllowed: ok, role: "SUPER_ADMIN" }), "allow");
  assert.equal(mobileRouteDecision("/m/usermgmt", { loading: false, isNavAllowed: ok, role: "MANAGER" }), "denied");
  assert.equal(mobileRouteDecision("/m/usermgmt", { loading: false, isNavAllowed: ok, role: null }), "loading");
  assert.equal(mobileRouteDecision("/m/usermgmt", { loading: true, isNavAllowed: ok, role: "SUPER_ADMIN" }), "loading");
});

test("RouteGuard wraps every /m route, the tab bar and the rail use the same gates", () => {
  assert.match(read("MobileLayout.tsx"), /<RouteGuard>\s*<Routes>[\s\S]*<\/Routes>\s*<\/RouteGuard>/);
  assert.match(read("components/BottomTabBar.tsx"), /visibleTabs\(isNavAllowed\)/);
  assert.match(read("components/LeftRail.tsx"), /withMenuBadges\(withRoleGates\(visibleModuleGroups\(isNavAllowed\), serverRole\), badges\)/);
  assert.match(read("nav.ts"), /MOBILE_NAV_GATE\["sales"\]/);
  assert.match(read("components/RouteGuard.tsx"), /role="alert"[\s\S]*Back to Home/);
});

test("menu badges: Meetings, Mail and IT carry their counts, capped at 99+, zero shows nothing", () => {
  const groups = MORE_GROUPS;
  const find = (gs, path) => gs.flatMap((g) => g.items).find((i) => i.path === path);
  const out = withMenuBadges(groups, { meetings: 2, mail: 120, it: 5 });
  assert.equal(find(out, "/m/meetings").badge, 2);
  assert.equal(find(out, "/m/mail-center").badge, "99+");
  assert.equal(find(out, "/m/it-support").badge, 5);
  assert.equal(find(out, "/m/sales").badge, undefined);
  assert.equal(withMenuBadges(groups, { meetings: 0, mail: 0, it: 0 }), groups);
  assert.equal(find(withMenuBadges(groups, { meetings: 0, mail: 3, it: 0 }), "/m/it-support").badge, undefined);
});

test("IT unread count parsing and the hook's polling / error rules", () => {
  assert.equal(itUnreadCount({ data: { unread: 3 } }), 3);
  assert.equal(itUnreadCount({ data: { unread: "4" } }), 4);
  for (const bad of [null, {}, { data: {} }, { data: { unread: -2 } }, { data: { unread: "x" } }]) assert.equal(itUnreadCount(bad), 0);
  const src = readFileSync(new URL("../src/lib/it-unread.ts", import.meta.url), "utf8");
  assert.match(src, /everyMinute\(BADGE_OFFSET_MS\.itSupport, /, "once a minute, in its own slot");
  assert.match(src, /visibilityState === "visible"/, "paused while hidden");
  assert.match(src, /if \(res\.ok\) unread = /, "a 502/503 keeps the last known count");
  assert.match(src, /if \(!enabled\) return;/);
});

test("Mail polling only runs for a role whose menu has Mail Center, after permissions loaded", () => {
  const src = read("lib/use-menu-badges.ts");
  assert.match(src, /useMailWaiting\(!loading && isNavAllowed\("\/mail-center"\)\)/);
  assert.match(src, /useItUnread\(!loading && isNavAllowed\("\/it-support"\)\)/);
});

test("a goods-receipt or purchase-invoice right alone gets into the phone's procurement screen", () => {
  for (const right of ["grn:read", "purchase-invoices:read"]) {
    const ok = allowedFor([right]);
    assert.equal(mobileRouteDecision("/m/procurement", { loading: false, isNavAllowed: ok, role: "STAFF" }), "allow", right);
    assert.ok(visibleTabs(ok).some((t) => t.key === "procure"), right);
    const rows = visibleModuleGroups(ok).flatMap((g) => g.items.map((i) => i.label));
    assert.ok(!rows.includes("Purchase Orders"), right);
    assert.equal(rows.includes("Goods Receipt"), right === "grn:read");
    assert.equal(rows.includes("Purchase Invoices"), right === "purchase-invoices:read");
  }
});
