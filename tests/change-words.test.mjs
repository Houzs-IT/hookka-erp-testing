// History reads as sentences, and nothing-to-nothing is not a change
// (owner 2026-12-25: 整套系统的 audit trail 很重要).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { amountWords, sentenceOf, withoutSen } from "../src/lib/change-words.ts";
import { changedFields } from "../src/api/lib/audit-diff.ts";
import { isNoopUpdate, emitAudit, buildAuditStatement } from "../src/api/lib/audit.ts";
import { historyEntry } from "../src/api/lib/mcp-change-history.ts";

const ev = (o) => ({ resource: "delivery-orders", action: "update", actorUserName: "Siti", ...o });

test("a sentence names who, what and the fields that matter, in words", () => {
  assert.equal(
    sentenceOf(ev({ before: { driverName: "", status: "DRAFT", zeta: 1 }, after: { driverName: "Ali", status: "LOADED", zeta: 2 } })),
    "Siti changed the delivery order: Status Pending Dispatch → Dispatched; Driver (empty) → Ali; Zeta 1 → 2",
  );
  assert.equal(
    sentenceOf(ev({ resource: "sales-orders", before: { totalSen: 145200 }, after: { totalSen: 186000 } })),
    "Siti changed the sales order: Total RM 1,452.00 → RM 1,860.00",
  );
  assert.equal(
    sentenceOf(ev({ resource: "sales-orders", before: { "Line 1 5531-2A.unitPriceSen": 45000 }, after: { "Line 1 5531-2A.unitPriceSen": 42000 } })),
    "Siti changed the sales order: Line 1 5531-2A unit price RM 450.00 → RM 420.00",
  );
  assert.equal(amountWords("Line 1 FABR.unitPrice", 163), "RM 1.63", "a goods receipt's price is in sen too");
  assert.equal(amountWords("paidAmount", 0), "RM 0.00");
  assert.equal(amountWords("quantity", 3), null);
  assert.equal(amountWords("totalSen", null), null);
  assert.equal(
    sentenceOf(ev({ resource: "sales-orders", action: "confirm", before: null, after: null })),
    "Siti confirmed the sales order",
  );
  assert.equal(
    sentenceOf(ev({ resource: "work-orders", action: "create", before: null, after: { orderNo: "PRD-2612-001" } })),
    "Siti created the production order PRD-2612-001",
  );
});

test("goods receipt and R&D amounts, unit price steps and foreign money", () => {
  for (const key of ["totalAmount", "actualCost", "shipping_cost_sen", "customs_duty_sen", "landed_cost_sen"]) {
    assert.equal(amountWords(key, 77000), "RM 770.00", key);
  }
  assert.equal(
    sentenceOf(ev({ resource: "grn", action: "arrival-update", before: { customs_duty_sen: 0 }, after: { customs_duty_sen: 3000 } })),
    'Siti recorded "arrival update" on the goods received note: Customs duty RM 0.00 → RM 30.00',
  );
  assert.deepEqual(["shipping_cost_sen", "customs_duty_sen", "landed_cost_sen", "unitPriceSen"].map(withoutSen), ["shipping_cost", "customs_duty", "landed_cost", "unitPrice"]);
  assert.equal(amountWords("Line 1 FABR.unitPrice", 162.5), "RM 1.625");
  assert.equal(amountWords("Line 1 FABR.unitPrice", 163.4), "RM 1.634");
  assert.equal(amountWords("foreignAmountSen", 145200), "1,452.00");
  assert.equal(amountWords("foreign_sen", 145200), "1,452.00");
});

test("no code, id, blob or empty-to-empty reaches the sentence", () => {
  const s = sentenceOf(ev({
    before: { driverId: "drv-1", remarks: null, items: "[1058 characters]", holdReason: "" },
    after: { driverId: "drv-2", remarks: "", items: "[1100 characters]", holdReason: null },
  }));
  assert.equal(s, "Siti changed the delivery order: Items changed");
  assert.equal(sentenceOf(ev({ actorUserName: null, action: "sync-minutes_now" })), 'Someone recorded "sync minutes now" on the delivery order');
});

test("a phone can keep figures out", () => {
  const s = sentenceOf(ev({ resource: "sales-orders", before: { paidAmount: 0 }, after: { paidAmount: 5 } }), { hide: new Set(["paidAmount"]) });
  assert.equal(s, "Siti changed the sales order");
});

test("the recorder: null, missing and '' are one value", () => {
  assert.deepEqual(changedFields({ holdReason: null, heldBy: "", a: 1 }, { holdReason: "", a: 1 }), { before: {}, after: {} });
});

test("an update that changed nothing writes no row", async () => {
  const same = { resource: "customers", resourceId: "c1", action: "update", before: { name: "A", notes: null }, after: { name: "A" } };
  assert.equal(isNoopUpdate(same), true);
  assert.equal(isNoopUpdate({ ...same, after: { name: "B" } }), false);
  assert.equal(isNoopUpdate({ ...same, action: "confirm" }), false);
  assert.equal(isNoopUpdate({ ...same, before: undefined, after: {} }), false);
  const c = { get: () => undefined, req: { header: () => undefined }, var: { DB: { prepare: () => { throw new Error("must not write"); } } } };
  await emitAudit(c, same);
  assert.equal(await buildAuditStatement(c, same), null);
});

test("the connector's change_history shows no nothing-to-nothing line", () => {
  const e = historyEntry({ action: "update", ts: "2026-12-25T00:00:00Z", before: { heldBy: "", status: "DRAFT", onlyBefore: "x" }, after: { heldBy: null, status: "CONFIRMED" } });
  assert.deepEqual(e.changes, [{ field: "status", from: "DRAFT", to: "CONFIRMED" }]);
});

test("record pages that had no history panel now have one", () => {
  for (const [file, resource] of [
    ["src/pages/customers.tsx", "customers"],
    ["src/pages/suppliers/detail.tsx", "suppliers"],
    ["src/pages/service-cases/detail.tsx", "service-cases"],
    ["src/pages/work-orders/detail.tsx", "work-orders"],
  ]) {
    assert.match(readFileSync(file, "utf8"), new RegExp(`<AuditHistoryPanel[^>]*resource="${resource}"`), file);
  }
});
