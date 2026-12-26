// POST /api/delivery-orders/:id/revive — a wrongly cancelled DO comes back as
// a DRAFT under the same number (owner 2026-12-26). The flip IS the re-claim
// (the once-only-delivery guard counts items of non-cancelled DOs), so the
// route must pass the SAME composition validation + advisory-lock backstop a
// DO create uses, and refuse in plain words.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(new URL("../src/api/routes/delivery-orders.ts", import.meta.url), "utf8");
const ui = readFileSync(new URL("../src/pages/delivery/index.tsx", import.meta.url), "utf8");

function reviveBlock() {
  const i = route.indexOf('app.post("/:id/revive"');
  assert.ok(i > -1, "revive route exists");
  return route.slice(i, route.indexOf('app.post("/:id/reverse-to-dispatched"', i));
}

test("revive: gated to CANCELLED, RBAC update, plain-words refusal", () => {
  const b = reviveBlock();
  assert.match(b, /requirePermission\(c, "delivery-orders", "update"\)/);
  assert.match(b, /Only a cancelled delivery order can be revived/);
  // refusal routes the validator's own message, which names each PO -> DO
  assert.match(b, /Cannot revive \$\{existing\.doNo\}: \$\{comp\.error\}/);
});

test("revive: reuses the create-path composition guard AND its race backstop", () => {
  const b = reviveBlock();
  assert.match(b, /validateDoComposition\(c\.var\.DB, poIds, id\)/);
  assert.match(b, /pg_advisory_xact_lock\(hashtext\('do_po:' \|\| \?\)::bigint\)/);
  assert.match(b, /THEN 0 ELSE 1 END AS "poFree"/, "1/0 raise re-checks under the lock");
  // the flip is guarded so a double-click or race can't revive twice
  assert.match(b, /WHERE id = \? AND status = 'CANCELLED'/);
  // revive writes NO stock — the cancel already returned everything
  assert.ok(!/fg_units/.test(b), "revive must not touch fg_units");
  assert.ok(!/stock_movements/.test(b), "revive must not write stock movements");
  assert.match(b, /action: "revive"/);
});

test("UI: Revive as Draft appears for cancelled rows and calls the route", () => {
  assert.match(ui, /label: "Revive as Draft"/);
  const i = ui.indexOf('label: "Revive as Draft"');
  const b = ui.slice(i, i + 2600);
  assert.match(b, /\/revive`/);
  assert.match(b, /disabled: row\.status !== "CANCELLED"/);
  assert.match(b, /expect: \{ status: "DRAFT" \}/);
  // cancel copy no longer claims it cannot be undone
  assert.ok(!ui.includes("The DO stays on record as Cancelled. This cannot be undone."), "cancel copy updated");
  assert.match(ui, /Revive as Draft brings it back/);
});
