// ---------------------------------------------------------------------------
// m-service-orders-phase9.test.mjs — Phase 9 mobile fixes for Service Cases / Service Orders.
// Pure helpers + source pins. Desktop rules are the reference (cited per test).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { componentName, pickQtyText } from "../src/pages/m/screens/cases/repair-components.ts";
import { stageTargetsState } from "../src/pages/m/screens/cases/stage-targets-state.ts";
import { matchesCase, mytMonthKey, EMPTY_FILTERS } from "../src/pages/m/screens/cases/case-filters.ts";
import { blankHeader, blankLine, formBlockers, hydrateBaseModels } from "../src/pages/m/screens/orders/sv-form-model.ts";
import { EMPTY_SV_FILTERS, inChip, matchesSv, svFilterCount, toSvRow, SV_CHIPS } from "../src/pages/m/screens/orders/sv-list-model.ts";
import { CUSTOMER_SCOPED_ROLES, isCustomerScopedRole, svActionPlan } from "../src/pages/m/screens/orders/sv-actions.ts";

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");

// ---- F9-B1 / B3: damaged parts --------------------------------------------------------------------------------
test("componentName never returns a raw BOM key or an unresolved {TEMPLATE}", () => {
  const key = "5540-2A(RHF)::1::SOFA_CUSHION::{MODEL} -Back Cushion {SEAT_SIZE}";
  assert.equal(componentName({ key, label: "5540 -Back Cushion 28" }), "5540 -Back Cushion 28", "a resolved label is printed as-is (desktop prints label only)");
  assert.equal(componentName({ key, label: "" }), "-Back Cushion", "no label: the readable tail of the key, placeholders stripped");
  assert.equal(componentName({ key, label: key }), "-Back Cushion", "a label that IS the raw key is cleaned");
  for (const out of [componentName({ key, label: "" }), componentName({ key, label: key })]) {
    assert.doesNotMatch(out, /::|\{|\}/);
  }
  assert.equal(componentName({ key: "", label: "" }), "Component");
});

test("pickQtyText shows the picked qty even when it is 1, and 'of N' against the BOM count", () => {
  assert.equal(pickQtyText(1), "×1");
  assert.equal(pickQtyText(2, 2), "×2 of 2");
  assert.equal(pickQtyText(1, 2), "×1 of 2", "a pick of 1 from a ×2 part is distinguishable (the old text hid qty 1)");
  assert.equal(pickQtyText(1, 1), "×1");
  assert.equal(pickQtyText(0), "×1", "qty is clamped to >= 1 like desktop setQty");
});

test("SV detail and case sheets no longer print the raw component key", () => {
  assert.doesNotMatch(read("src/pages/m/screens/orders/SvOrderDetail.tsx"), />\{c\.key\}</);
  assert.match(read("src/pages/m/screens/orders/SvOrderDetail.tsx"), /componentName\(c\)/);
  assert.match(read("src/pages/m/screens/cases/CaseDetailScreen.tsx"), /DamagedPartTags/);
});

// ---- F9-B2: production stage label ---------------------------------------------------------------------------
test("SV card prints 'Fab Cut' (prettyDept), not the raw FAB_CUT token", () => {
  const src = read("src/pages/m/screens/orders/ServiceOrdersScreen.tsx");
  assert.match(src, /prettyDept\(prod\.dept\)/);
  assert.doesNotMatch(src, /prod\.dept \|\| "In progress"/);
});

// ---- F9-B5: live counters ------------------------------------------------------------------------------------
test("ages are not frozen at mount", () => {
  for (const f of ["src/pages/m/screens/cases/use-case-rows.ts", "src/pages/m/screens/cases/CaseDetailScreen.tsx"]) {
    assert.doesNotMatch(read(f), /useState\(\(\) => Date\.now\(\)\)/, f);
    assert.match(read(f), /useNow\(\)/, f);
  }
  const hook = read("src/pages/m/screens/cases/use-now.ts");
  assert.match(hook, /visibilitychange/);
  assert.match(hook, /useInterval/);
});

// ---- F9-B6 / O4: Malaysia time -------------------------------------------------------------------------------
test("'This month' is the Malaysia month, whatever the device timezone", () => {
  // 2026-10-31T17:00Z is 01:00 on 1 Nov in Malaysia; 'now' is 9 Nov MYT.
  const NOW = Date.parse("2026-11-09T04:00:00.000Z");
  assert.equal(mytMonthKey(Date.parse("2026-10-31T17:00:00.000Z")), "2026-11");
  assert.equal(mytMonthKey(Date.parse("2026-11-30T16:30:00.000Z")), "2026-12", "00:30 MYT on 1 Dec is December");
  const base = { status: "OPEN", sourceType: "SO", categoryCodes: [], department: "", stageIndex: 0, overdue: false, caseNo: "", customerName: "", orders: [] };
  const mk = (createdAt) => ({ ...base, createdAt });
  assert.ok(matchesCase(mk("2026-10-31T17:00:00.000Z"), "", { ...EMPTY_FILTERS, created: "month" }, NOW), "01:00 MYT on 1 Nov is November");
  assert.ok(!matchesCase(mk("2026-10-31T15:59:00.000Z"), "", { ...EMPTY_FILTERS, created: "month" }, NOW), "23:59 MYT on 31 Oct is October");
});

test("SV form default order date uses todayYmdMY, not the device's local day", () => {
  const src = read("src/pages/m/screens/orders/SvOrderForm.tsx");
  assert.match(src, /const todayIso = \(\) => todayYmdMY\(\)/);
  assert.doesNotMatch(src, /getFullYear\(\)/);
});

// ---- F9-B4: official overdue ---------------------------------------------------------------------------------
test("stage targets: ready only from a real read; a failed read is 'unavailable', never a guess", () => {
  assert.deepEqual(stageTargetsState({ data: { targets: { Opened: 2, Bogus: 5 } } }, false, false), { status: "ready", targets: { Opened: 2, Bogus: 5 } });
  assert.deepEqual(stageTargetsState({ data: { targets: {} } }, false, false), { status: "ready", targets: {} }, "no targets set is a valid ready state: nothing is overdue");
  assert.equal(stageTargetsState(null, true, false).status, "loading");
  assert.equal(stageTargetsState(null, false, true).status, "unavailable");
  assert.equal(stageTargetsState(null, false, false).status, "unavailable");
  assert.equal(stageTargetsState({ data: {} }, false, false).status, "unavailable");
});

test("no hardcoded 7-day overdue remains on mobile cases", () => {
  for (const f of ["case-model.ts", "ServiceCasesScreen.tsx", "CaseFilterSheet.tsx", "CaseDetailScreen.tsx"]) {
    const src = read(f === "ServiceCasesScreen.tsx" ? `src/pages/m/screens/${f}` : `src/pages/m/screens/cases/${f}`);
    assert.doesNotMatch(src, /AGED_DAYS|isAged|isStageAged|Open 7\+ days|>= 7\b/, f);
  }
  assert.match(read("src/pages/m/screens/ServiceCasesScreen.tsx"), /overdue status is unavailable/);
});

// ---- O2: sofa model validation (desktop create.tsx:1800) --------------------------------------------------------
const header = (p = {}) => ({ ...blankHeader("2026-11-10"), customerId: "c1", customerName: "Acme", hubId: "h1", hubName: "KL", ...p });
const sofa = (p = {}) => ({ ...blankLine(), productId: "p1", productCode: "5540-2A", productName: "Sofa", itemCategory: "SOFA", baseModel: "5540", sizeLabel: "28", fabricCode: "LN-005", quantity: 1, ...p });

test("a sofa line needs a model and a seat size; model is checked before seat size (desktop order)", () => {
  assert.deepEqual(formBlockers(header(), [sofa()]), []);
  assert.deepEqual(formBlockers(header(), [sofa({ baseModel: "" })]), ["Item 1: choose a model."]);
  assert.deepEqual(formBlockers(header(), [sofa({ baseModel: "", sizeLabel: "" })]), ["Item 1: choose a model.", "Item 1: choose a seat size."]);
  assert.deepEqual(formBlockers(header(), [{ ...sofa(), itemCategory: "BEDFRAME", baseModel: "" }]), [], "bedframes do not use a model");
});

test("hydrateBaseModels fills saved / copied sofa lines from the catalogue by id then code (create.tsx:521)", () => {
  const prods = [{ id: "p1", code: "5540-2A", baseModel: "5540" }, { id: "p2", code: "X", baseModel: "" }];
  const lines = [sofa({ baseModel: "" }), sofa({ productId: "", productCode: "5540-2A", baseModel: "" }), sofa({ productId: "p2", productCode: "X", baseModel: "" }), { ...sofa({ baseModel: "" }), itemCategory: "BEDFRAME" }];
  const out = hydrateBaseModels(lines, prods);
  assert.equal(out[0].baseModel, "5540");
  assert.equal(out[1].baseModel, "5540", "falls back to the product code");
  assert.equal(out[2].baseModel, "", "a catalogue product with no model stays blank (desktop blocks it too)");
  assert.equal(out[3].baseModel, "", "bedframes are untouched");
  const same = [sofa()];
  assert.equal(hydrateBaseModels(same, prods), same, "returns the same array when nothing changed");
});

// ---- O1 list: desktop filters + in-production bucket ------------------------------------------------------------------
test("SV list filters use the desktop predicates (order date, primary category, customer DD)", () => {
  const mk = (over) => toSvRow({ id: "1", companySOId: "SV-1", status: "CONFIRMED", companySODate: "2026-11-10T00:00:00Z", customerDeliveryDate: "2026-11-20", items: [{ itemCategory: "BEDFRAME", quantity: 1 }], ...over });
  const r = mk({});
  const f = (p) => ({ ...EMPTY_SV_FILTERS, ...p });
  assert.equal(r.category, "BEDFRAME");
  assert.equal(mk({ items: [{ itemCategory: "BEDFRAME" }, { itemCategory: "SOFA" }] }).category, "SOFA", "SOFA > BEDFRAME > ACCESSORY");
  assert.equal(mk({ items: [{ itemCategory: "ACCESSORY" }] }).category, "ACCESSORY");
  assert.ok(matchesSv(r, "", f({ dateFrom: "2026-11-10", dateTo: "2026-11-10" }), ""), "range is inclusive");
  assert.ok(!matchesSv(r, "", f({ dateFrom: "2026-11-11" }), ""));
  assert.ok(!matchesSv(r, "", f({ dateTo: "2026-11-09" }), ""));
  assert.ok(!matchesSv(r, "", f({ category: "SOFA" }), ""));
  assert.ok(matchesSv(r, "", f({ category: "BEDFRAME" }), ""));
  assert.ok(matchesSv(r, "", f({ ddFrom: "2026-11-20", ddTo: "2026-11-25" }), ""));
  assert.ok(!matchesSv(mk({ customerDeliveryDate: "" }), "", f({ ddFrom: "2026-11-01" }), ""), "no customer DD never matches a DD range");
  assert.equal(svFilterCount(f({ dateFrom: "2026-11-01", dateTo: "2026-11-30", category: "SOFA", ddTo: "2026-12-01" })), 3, "each group counts once");
});

test("In production chip is IN_PRODUCTION only (desktop KPI card); the other buckets are unchanged", () => {
  assert.ok(SV_CHIPS.some((c) => c.key === "IN_PRODUCTION"));
  assert.ok(inChip("IN_PRODUCTION", "IN_PRODUCTION"));
  assert.ok(!inChip("CONFIRMED", "IN_PRODUCTION"));
  assert.ok(inChip("CONFIRMED", "OUTSTANDING") && inChip("IN_PRODUCTION", "OUTSTANDING"), "Outstanding still includes it");
});

// ---- O9: Change customer must not be offered where the server always 403s ----------------------------------------------
test("Change customer is hidden for row-scoped roles only; nothing is widened", () => {
  const all = { update: true, confirm: true, create: true, del: true, deliveryCreate: true, invoiceCreate: true, caseCreate: true };
  const keys = (perms) => svActionPlan({ status: "CONFIRMED", perms }).menu.map((m) => m.key);
  assert.ok(keys(all).includes("change-customer"), "unscoped roles keep it");
  assert.ok(!keys({ ...all, customerScoped: true }).includes("change-customer"));
  assert.ok(keys({ ...all, customerScoped: true }).includes("change-hub"), "the server does not block hub changes for scoped roles");
  assert.ok(!keys({ ...all, update: false }).includes("change-customer"), "no sales-orders:update, no action");
  assert.ok(isCustomerScopedRole("sales") && isCustomerScopedRole(" SALES "));
  assert.ok(!isCustomerScopedRole("ADMIN") && !isCustomerScopedRole(null) && !isCustomerScopedRole(undefined));
});

test("the mobile scoped-role set mirrors the server's SCOPED_ROLES", () => {
  const server = read("src/api/lib/customer-scope.ts");
  const m = server.match(/SCOPED_ROLES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, "server constant found");
  const serverRoles = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
  assert.deepEqual([...CUSTOMER_SCOPED_ROLES].sort(), serverRoles);
  // And the server really does gate PATCH /:id/customer on it, with the same permission mobile checks.
  const so = read("src/api/routes/sales-orders.ts");
  const i = so.indexOf('app.patch("/:id/customer"');
  assert.ok(i > 0);
  const body = so.slice(i, i + 400);
  assert.match(body, /requirePermission\(c, "sales-orders", "update"\)/);
  assert.match(body, /isCustomerScoped\(c\)/);
});

// ---- D9-3: Case -> SV hand-off ----------------------------------------------------------------------------------
test("the case page no longer says SV creation is unavailable, and still hands off with fromCase", () => {
  const src = read("src/pages/m/screens/cases/CaseDetailScreen.tsx");
  assert.doesNotMatch(src, /creation isn’t available yet/);
  assert.match(src, /SV_NEW_PATH\}\?fromCase=\$\{encodeURIComponent\(c\.id\)\}/);
  assert.match(src, /Nothing is saved until you save the order/);
});
