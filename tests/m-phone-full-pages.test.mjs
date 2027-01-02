// Every computer address opens on a phone: either its own /m screen (by exact address, records by pattern) or the full
// page inside the phone frame. The menu lists a full page only for people who may open it; Back never loops.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { phoneScreenFor, FULL_PAGE_SECTIONS, fullPageParent, FULL_PAGE_MARK } from "../src/pages/m/lib/phone-screens.ts";
import { noticeTarget, toMobilePath } from "../src/pages/m/lib/notification-links.ts";
import { mobileParent, resolveBack } from "../src/pages/m/lib/back-target.ts";
import { isCurrentRow, MORE_GROUPS, visibleModuleGroups, withRoleGates } from "../src/pages/m/nav.ts";
import { hiddenNavPrefixes } from "../src/api/lib/nav-permissions.ts";
import { CARD_FACTS, cardCells, repeatsBar, shortWord } from "../src/pages/m/lib/card-tables.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const ROUTES = [...new Set([...read("src/dashboard-routes.tsx").matchAll(/path: '(\/[^']*)'/g)].map((m) => m[1]))];
const sample = (route) => route.replace(/\/production\/:id$/, "/production/pord-1").replace(/\/procurement\/grn\/:id$/, "/procurement/grn/grn-1").replace(/\/procurement\/pi\/:id$/, "/procurement/pi/pi-1").replace(/:\w+/g, "x-1").replace(/\/\*$/, "/x-1");

// Route → phone screen. A route missing here opens the full page; adding one is a decision, not a prefix accident.
const PHONE = {
  "/dashboard": "/m", "/dashboard-experimental": "/m", "/sales": "/m/sales", "/sales/:id": "/m/sales/x-1",
  "/service-order": "/m/serviceorders", "/service-order/create": "/m/serviceorders/sv/new", "/service-order/:id": "/m/serviceorders/sv/x-1",
  "/service-order/:id/edit": "/m/serviceorders/sv/x-1/edit", "/production": "/m/production", "/production/outsource-issue": "/m/outsource-issue",
  "/production/:id": "/m/production/pord-1", "/delivery": "/m/delivery", "/delivery/:id": "/m/delivery/x-1", "/invoices": "/m/invoices",
  "/invoices/:id": "/m/invoices/x-1", "/procurement": "/m/procurement", "/procurement/:id": "/m/procurement/x-1",
  "/procurement/grn": "/m/procurement?sec=grn", "/procurement/grn/:id": "/m/procurement/grn-1", "/procurement/maintenance": "/m/suppliers",
  "/procurement/pi": "/m/procurement?sec=pi", "/procurement/pi/:id": "/m/procurement/pi-1", "/suppliers/:id": "/m/suppliers/x-1",
  "/inventory": "/m/inventory", "/products": "/m/products", "/customers": "/m/customers", "/employees": "/m/employees",
  "/warehouse": "/m/warehouse", "/accounting": "/m/finance/overview", "/planning": "/m/planning", "/service-cases": "/m/servicecases",
  "/service-cases/:id": "/m/servicecases/x-1", "/service-orders": "/m/serviceorders", "/service-orders/:id": "/m/serviceorders/x-1",
  "/rd": "/m/rd", "/rd/:id": "/m/rd/x-1", "/finance-dashboard": "/m/finance/dashboard", "/forecast": "/m/finance/forecast", "/notifications": "/m/updates",
  "/announcements": "/m/announcements", "/mail-center": "/m/mail-center", "/mail-center/:id": "/m/mail-center/x-1",
  "/settings/users": "/m/usermgmt", "/it-support": "/m/it-support", "/meetings": "/m/meetings",
};

test("every computer address has a phone screen or opens the full page", () => {
  assert.ok(ROUTES.length > 110, `read ${ROUTES.length} routes`);
  for (const route of ROUTES) {
    assert.equal(phoneScreenFor(sample(route)), PHONE[route] ?? null, route);
    assert.ok(FULL_PAGE_SECTIONS.has(route.split("/")[1]), `notices can open ${route}`);
  }
  for (const route of Object.keys(PHONE)) assert.ok(ROUTES.includes(route), `${route} is still a computer address`);
});

test("a prefix never claims a page: the look-alikes stay full pages", () => {
  for (const p of ["/inventory/stock-take", "/inventory/fabrics", "/production/fab-cut", "/invoices/price-summary", "/invoices/credit-notes", "/delivery-returns", "/delivery-returns/dr-1", "/planning/mrp", "/bom", "/procurement/create", "/procurement/grn/create", "/procurement/pi/create", "/sales/create", "/sales/x-1/edit", "/rd/maintenance", "/reports/daily", "/settings/ai-connector"]) {
    assert.equal(phoneScreenFor(p), null, p);
  }
  assert.equal(phoneScreenFor("/accounting", "?tab=journal"), null);
  assert.equal(phoneScreenFor("/accounting", "?tab=ap"), "/m/finance/creditors");
  assert.equal(phoneScreenFor("/accounting", "?tab=payments&pv=pv-9"), "/m/finance/vouchers/pv-9");
  assert.equal(phoneScreenFor("/procurement/maintenance", "?tab=price-comparison"), null);
  assert.equal(phoneScreenFor("/"), "/m");
});

test("a notice opens the phone screen, else the full page, and never an unsafe or unknown address", () => {
  assert.equal(noticeTarget("/sales/so-1"), "/m/sales/so-1");
  assert.equal(noticeTarget("/planning/mrp"), "/planning/mrp");
  assert.equal(noticeTarget("/delivery-returns/dr-1"), "/delivery-returns/dr-1");
  assert.equal(noticeTarget("/reports/daily?date=2026-01-02"), "/reports/daily?date=2026-01-02");
  for (const bad of ["//evil.example", "https://evil.example/x", "javascript:alert(1)", "/bom/../admin", "/login", "/worker/pay", "/nothing-here", "", null]) {
    assert.equal(noticeTarget(bad), null, String(bad));
  }
  assert.equal(toMobilePath("/planning/mrp"), null);
});

const allowedFor = (perms) => {
  const hidden = hiddenNavPrefixes(new Set(perms));
  return (href) => { const path = (href || "").split("?")[0]; return !hidden.some((p) => path === p || path.startsWith(`${p}/`)); };
};
const rows = (perms, role = "STAFF") => withRoleGates(visibleModuleGroups(allowedFor(perms)), role).flatMap((g) => g.items);

test("the phone menu has a way to every computer menu page", () => {
  const sidebar = read("src/components/layout/sidebar.tsx");
  const hrefs = [...new Set([...sidebar.matchAll(/(?:href: |href: \n\s*)"(\/[^"]*)"/g)].map((m) => m[1]))];
  assert.ok(hrefs.length > 90, `read ${hrefs.length} menu links`);
  const paths = new Set(MORE_GROUPS.flatMap((g) => g.items).map((i) => i.path));
  for (const href of hrefs) {
    if (href === "/production/orders") continue; // the row is switched on with the computer's (production-orders-switch)
    const [path, query] = href.split("?");
    const phone = phoneScreenFor(path, query ? `?${query}` : "");
    const reachable = phone ? [...paths].some((p) => phone === p || phone.startsWith(`${p.split("?")[0]}/`)) || ["/m", "/m/updates"].includes(phone) : paths.has(href);
    assert.ok(reachable, `${href} -> ${phone ?? "full page"} has no phone menu row`);
  }
});

test("a full page is listed only for people who may open it", () => {
  const paths = (perms, role) => rows(perms, role).map((i) => i.path);
  const sales = paths(["sales-orders:read", "invoices:read", "notifications:read"]);
  assert.ok(sales.includes("/invoices/price-summary"));
  for (const p of ["/planning/mrp", "/m/finance/tb", "/inventory/stock-take", "/production/fab-cut", "/quality", "/settings/email-reports", "/admin/change-history"]) assert.ok(!sales.includes(p), p);
  const buyer = paths(["scheduling:read", "mrp:read", "purchase-orders:read", "grn:read"]);
  assert.ok(buyer.includes("/planning/mrp") && buyer.includes("/m/procurement?sec=grn"));
  assert.ok(!buyer.includes("/m/procurement?sec=pi"));
  assert.ok(paths(["*"], "SUPER_ADMIN").includes("/admin/change-history"));
  assert.ok(!paths(["*"], "MANAGER").includes("/admin/change-history"));
  assert.ok(!paths(["*"], "SUPER_ADMIN").includes("/admin/health"), "System Health moved to IT Support");
});

test("Back from a full page: history when the last page was a phone page, else its list or the menu", () => {
  assert.equal(fullPageParent("/planning/mrp"), "/planning");
  assert.equal(fullPageParent("/planning/dept/framing"), "/planning");
  assert.equal(fullPageParent("/procurement/grn/create"), "/procurement/grn");
  assert.equal(fullPageParent("/consignment/cn-1/edit"), "/consignment/cn-1");
  assert.equal(fullPageParent("/products/p-1/bom"), "/m/products/p-1");
  assert.equal(fullPageParent("/admin/health"), "/m/more");
  assert.equal(fullPageParent("/quality"), "/m/more");
  assert.equal(mobileParent("/inventory/stock-take"), "/inventory");
  // a parent that is itself a computer address with a phone screen is redirected there, so it cannot come back here
  assert.equal(phoneScreenFor("/inventory"), "/m/inventory");
  assert.deepEqual(resolveBack({ idx: 2, previousPath: "/m/sales", pathname: "/quality" }), { kind: "history" });
  assert.deepEqual(resolveBack({ idx: 2, previousPath: `/quality${FULL_PAGE_MARK}`, pathname: "/m/sales/so-1" }), { kind: "history" });
  assert.deepEqual(resolveBack({ idx: 2, previousPath: "/login", pathname: "/quality" }), { kind: "replace", to: "/m/more" });
  assert.deepEqual(resolveBack({ idx: 0, previousPath: null, pathname: "/planning/mrp" }), { kind: "replace", to: "/planning" });
});

test("the computer shell shows a full page inside the phone frame, loaded only on a phone", () => {
  const layout = read("src/layouts/DashboardLayout.tsx");
  assert.match(layout, /const PhoneFrame = lazy\(\(\) => import\("@\/pages\/m\/MobileLayout"\)\)/);
  assert.doesNotMatch(layout, /import MobileLayout from/);
  assert.match(layout, /<SettingsNotSavedWatcher \/><Routes>\{DASHBOARD_ROUTE_ELEMENTS\}<\/Routes>/);
  assert.match(layout, /return to \? <Navigate to=\{to\} replace \/> : <PhoneFullPage \/>;/);
  const frame = read("src/pages/m/components/FullPageFrame.tsx");
  assert.match(frame, /data-theme="light"/);
  assert.match(frame, /onBack=\{\(\) => goBack\(\)\}/);
});

test("the menu marks the row of the page shown, and only that one", () => {
  assert.ok(isCurrentRow("/accounting?tab=tb", "/accounting?tab=tb"));
  assert.ok(!isCurrentRow("/accounting?tab=tb", "/accounting?tab=gl"));
  assert.ok(isCurrentRow("/bom", "/bom"));
  assert.ok(!isCurrentRow("/bom", "/bom/wip-times"), "BOM is not WIP Times");
  assert.ok(isCurrentRow("/m/sales", "/m/sales/so-1"));
});

test("a wide table reads as cards: a title, three more values, the rest behind a tap, empty values left out", () => {
  const cell = (text, label = "Column", hasControl = false) => ({ text, label, hasControl });
  assert.deepEqual(
    cardCells([cell("", "", true), cell("1", "#"), cell("", "Sent", true), cell("PO-1"), cell("Sunrise"), cell("—"), cell("12"), cell("RM 1,234.00"), cell("Open"), cell("", "Note"), cell("", "Supplier", true)]),
    ["tool", "empty", "tool", "title", "fact", "empty", "fact", "fact", "extra", "empty", "tool"],
  );
  assert.equal(CARD_FACTS, 4);
});

test("MRP on a phone opens on what is to order; the computer keeps showing all", () => {
  const mrp = read("src/pages/planning/mrp.tsx");
  assert.match(mrp, /const onlyShort = shortChoice \?\? \(phone && inTab\.some\(\(r\) => r\.wShort > EPS\)\);/);
  // one set of supplier and cover controls for both layouts
  assert.equal(mrp.split("supplierCell(r, l)").length, 3);
  assert.equal(mrp.split("coveredBy(r, l)").length, 3);
});

test("a number or a lane never titles a card", () => {
  const cell = (label, text) => ({ label, text, hasControl: false });
  assert.deepEqual(cardCells([cell("Score", "100"), cell("Supplier", "A Supplier"), cell("Overdue lines", "0")]), ["fact", "title", "fact"]);
  assert.deepEqual(cardCells([cell("Lane", "Bedframe"), cell("SO ID", "SO-1")]), ["fact", "title"]);
  assert.deepEqual(cardCells([cell("Qty", "3")]), ["title"]);
});

test("a page heading with a record number stays on a phone, the page's own name does not", () => {
  assert.equal(repeatsBar("Stock Adjustments"), true);
  assert.equal(repeatsBar("DO-2601-014"), false);
});

test("an icon button gets a short word", () => {
  assert.equal(shortWord("Actions — or right-click the row"), "Actions");
  assert.equal(shortWord("Delete view"), "Delete view");
  assert.equal(shortWord("Duplicate this whole row for a second time please"), "More");
  assert.equal(shortWord(""), "More");
});

test("a planning link keeps the tab it names", () => {
  assert.equal(phoneScreenFor("/planning", "?tab=tracker"), "/m/planning?tab=tracker");
  assert.equal(phoneScreenFor("/planning", "?tab=capacity"), "/m/planning?tab=capacity");
  assert.equal(phoneScreenFor("/planning"), "/m/planning");
});

test("the state of a row is on its card even when its column is late in the table", () => {
  const cell = (label, text) => ({ label, text, hasControl: false });
  assert.deepEqual(cardCells([cell("No", "PR-1"), cell("PI", "PI-1"), cell("Supplier", "Sunrise"), cell("Reason", "Torn"), cell("Status", "Open")]), ["title", "fact", "fact", "extra", "fact"]);
});

test("a document list is titled by the document number, not its kind", () => {
  const cell = (label, text) => ({ label, text, hasControl: false });
  assert.deepEqual(cardCells([cell("Kind", "INV"), cell("No.", "INV-1"), cell("Status", "Open")]), ["fact", "title", "fact"]);
});

test("a tab, filter or search change on a full page keeps Back going to where the person came from", async () => {
  const { recordEntry, previousEntry } = await import("../src/lib/nav-trail.ts");
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  recordEntry(0, "/m/more", store);
  recordEntry(1, "/accounting#full", store);
  // The router records the same address again, without the mark, on every search change.
  recordEntry(1, "/accounting", store);
  recordEntry(2, "/invoices/1#full", store);
  assert.equal(previousEntry(2, store), "/accounting#full");
  // Another address in the same entry takes its place.
  recordEntry(1, "/inventory", store);
  assert.equal(previousEntry(2, store), "/inventory");
  const layout = readFileSync(new URL("../src/layouts/DashboardLayout.tsx", import.meta.url), "utf8");
  assert.match(layout, /\[pathname, key\]\);/);
});

test("one press on a voided row of the audit log opens its details, it does not ask to restore", () => {
  assert.match(read("src/pages/accounting/tabs/AuditLogTab.tsx"), /onDoubleClick=\{\(r\) => \(phone \? setShown\(r\) : void unvoid\(r\)\)\}/);
});

test("a new line's card is headed by the item box, not by a quantity or a total", () => {
  const num = (label, text) => ({ label, text, hasControl: false });
  const kinds = cardCells([{ label: "Material", text: "", hasControl: true, hasBox: true }, num("Accepted", "0"), num("Line Total", "0.00")]);
  assert.deepEqual(kinds.slice(0, 2), ["title", "fact"]);
  assert.equal(cardCells([{ label: "Description", text: "", hasControl: true, hasBox: true }, num("Line Total", "0.00")])[0], "title");
  // A line whose item is already written keeps its words as the title, and a box elsewhere changes nothing.
  assert.equal(cardCells([num("PO No", "PO-1"), { label: "Qty", text: "", hasControl: true, hasBox: true }])[0], "title");
});

test("the invoice lists open with the list, their explanation behind the title's small i", () => {
  const src = read("src/pages/accounting/index.tsx");
  assert.doesNotMatch(src, /Everything owed (to us )?on paper in one list/);
  const nav = read("src/lib/finance-nav.ts");
  for (const tab of ["arinvoices", "apinvoices"]) assert.match(nav, new RegExp(`${tab}: \\{[^}]*Tick rows to print`));
  assert.ok(src.includes('<InfoNote label="How closing stock is used">'));
});
