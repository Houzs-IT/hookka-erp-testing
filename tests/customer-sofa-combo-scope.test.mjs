// ---------------------------------------------------------------------------
// customer-sofa-combo-scope.test.mjs — BUG-2026-11-30-630, -633, -637.
//
// 630: the customer's Sofa Combos panel (customers.tsx) lists company-wide
// (Master) rules next to the customer's own, with no scope shown, and its
// Delete / Edit acted on the Master rule — changing the combo price for EVERY
// customer. Deleting a customer rule removed only its newest dated version, so
// the previous price silently re-activated.
// 633: CustomerProductsPanel had no `key`, so the quotation model picker /
// Effective date carried over to the next customer.
// 637: the Export Quotation handler had no catch — failures were silent.
//
// UI component code without a DOM harness → source pins (repo idiom).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../src/pages/customers.tsx", import.meta.url), "utf8");
const dialog = readFileSync(
  new URL("../src/pages/maintenance/SofaComboHistoryDialog.tsx", import.meta.url),
  "utf8",
);
const panelStart = page.indexOf("function CustomerSofaCombosPanel(");
const panel = page.slice(panelStart, page.indexOf("function CustomerPriceHistoryDialog(", panelStart));

test("630: the panel shows a Scope column with Master / Customer badges", () => {
  assert.match(panel, />Scope<\/th>/);
  assert.match(panel, /Master\{overridden \? " · overridden" : ""\}/);
  assert.match(panel, /isMasterComboShadowed\(r, rules, customerId\)/,
    "overridden hint must use the shared SO ranking helper");
});

test("630: Master rows have no Delete button; delete refuses a Master group", () => {
  assert.match(panel, /\{isMaster \? \(\s*<span[\s\S]{0,600}Master combo cannot be deleted here/);
  assert.match(panel, /if \(!r\.customerId\) \{\s*toast\.error\(/);
  assert.match(panel, /onClick=\{\(\) => handleDelete\(g\)\}/);
});

test("630: deleting a customer rule removes ALL its dated versions, and says so", () => {
  assert.match(panel, /g\.rules\.filter\(\(x\) => x\.customerId === customerId\)\.map\(\(x\) => x\.id\)/);
  assert.match(panel, /for \(const id of ids\)/);
  assert.match(panel, /Only this customer is affected/);
});

test("630: editing a Master group from a customer panel creates a CUSTOMER rule", () => {
  assert.match(panel, /scopeCustomer=\{\{ id: customerId, name: customerName \}\}/);
  assert.match(dialog, /const masterFromCustomer = !!scopeCustomer && !seedRule\.customerId;/);
  assert.match(dialog, /customerId: masterFromCustomer \? scopeCustomer!\.id : seedRule\.customerId/);
  assert.match(dialog, /\{masterFromCustomer \? \(\s*<span/, "Master history rows lose their delete button");
});

test("633: CustomerProductsPanel remounts per customer", () => {
  assert.match(page, /<CustomerProductsPanel key=\{cust\.id\} customerId=\{cust\.id\}/);
});

test("637: Export / Email quotation failures surface a toast", () => {
  assert.match(page, /toast\.error\("Failed to generate the quotation PDF\. Please try again\."\)/);
  assert.match(page, /toast\.error\("Failed to email the quotation\. Please try again\."\)/);
});

test("a price kept from the company list is the customer's: own group, shown as such, and the company card stays apart", () => {
  assert.match(panel, /\(isMaster \|\| !!r\.fromCompany\) && isMasterComboShadowed/);
  const maintenance = readFileSync(new URL("../src/pages/maintenance/sofa-combos.tsx", import.meta.url), "utf8");
  // Batch Edit writes to every customer a card covers, so the company card may cover none.
  assert.match(maintenance, /e\.active\.customerId \? "customers" : "company"/);
});
