// ---------------------------------------------------------------------------
// so-items-locked.test.mjs — HK-0207. Once an SO is confirmed (status
// IN_PRODUCTION) its items can't be added, removed or changed; the delivery
// date and prices stay editable. The PUT refuses a production-line change on
// any order past DRAFT / PENDING, and every edit screen stops sending items.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { soItemsLocked, SO_ITEMS_LOCKED_ERROR } from "../src/api/lib/so-production-fields.ts";

const read = (p) => readFileSync(p, "utf8");

test("items are open on DRAFT / PENDING and locked from confirm on", () => {
  for (const s of ["DRAFT", "PENDING", "draft"]) assert.equal(soItemsLocked(s), false, s);
  for (const s of ["CONFIRMED", "IN_PRODUCTION", "ON_HOLD", "READY_TO_SHIP", "SHIPPED", "DELIVERED", "INVOICED", "CLOSED", "CANCELLED"]) {
    assert.equal(soItemsLocked(s), true, s);
  }
  assert.equal(soItemsLocked("IN_PRODUCTION", true), false, "service orders are not covered");
  assert.equal(soItemsLocked("IN_PRODUCTION", false), true);
  // HK-0210: the note must name the customer PO number as still editable.
  assert.match(SO_ITEMS_LOCKED_ERROR, /customer PO number, delivery dates, reference and notes can still be changed/);
});

test("PUT: a line change on a locked order is refused before any write; price-only changes are not lines", () => {
  const src = read("src/api/routes/sales-orders.ts");
  const put = src.slice(src.indexOf('app.put("/:id"'));
  const computed = put.indexOf("productionLinesChanged = soProductionLinesChanged(oldItems, newItems)");
  const guard = put.indexOf("if (productionLinesChanged && soItemsLocked(existing.status, storedRow.isServiceOrder ?? storedRow.is_service_order))");
  const write = put.indexOf("await c.var.DB.batch(statements)");
  assert.ok(computed > 0 && guard > computed && guard < write, "guard sits after the diff and before the write batch");
  assert.match(put.slice(guard, guard + 400), /SO_ITEMS_LOCKED_ERROR, reason: "items_locked" \}, 409/);
});

test("PATCH /:id/dates is untouched by the lock (delivery date stays editable)", () => {
  const src = read("src/api/routes/sales-orders.ts");
  const dates = src.slice(src.indexOf('app.patch("/:id/dates"'), src.indexOf('app.patch("/:id/prices"'));
  assert.ok(dates.length > 0);
  assert.doesNotMatch(dates, /soItemsLocked/);
});

test("edit-eligibility checks job cards for CONFIRMED too", () => {
  const src = read("src/api/routes/sales-orders.ts");
  const get = src.slice(src.indexOf('app.get("/:id/edit-eligibility"'), src.indexOf('app.post("/:id/override-edit-lock"'));
  assert.match(get, /if \(so\.status === "DRAFT"\) \{/);
  assert.doesNotMatch(get, /so\.status === "DRAFT" \|\| so\.status === "CONFIRMED"\) \{\s*return c\.json\(\{\s*success: true,\s*editable: true/);
});

test("desktop and mobile edit screens lock the lines and send no items on a locked order", () => {
  const desk = read("src/pages/sales/edit.tsx");
  assert.match(desk, /\.\.\.\(soItemsLocked\(order\?\.status, isServiceOrderMode\) \? \{\} : \{ items: itemsForServer \}\)/);
  assert.match(desk, /<fieldset disabled=\{itemsLocked\}/);
  assert.match(desk, /\{itemsLocked && \(\s*<p className="text-sm text-\[#6B7280\]">\s*\{SO_ITEMS_LOCKED_ERROR\}/, "desktop shows the shared note");
  assert.match(desk, /\{!itemsLocked && \(\s*<Button variant="outline" size="sm" onClick=\{addItem\}>/);

  const sheet = read("src/pages/m/screens/so/SoEditSheet.tsx");
  assert.match(sheet, /const itemsLocked = soItemsLocked\(doc\.status, doc\.isServiceOrder\)/);
  assert.match(sheet, /itemsLocked \? head : \{ \.\.\.head, items: lines \}/);
  assert.match(sheet, /<fieldset disabled=\{itemsLocked\}/);

  const form = read("src/pages/m/config/forms.ts");
  assert.match(form, /lineItems: itemsLocked \? undefined : SO_LINE/);
  assert.match(form, /\.\.\.\(itemsLocked \? \{\} : \{ items: soEditItemsBody/);
});
