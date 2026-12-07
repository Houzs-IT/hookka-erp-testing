// One credit note knocks off several invoices of one customer
// (owner 2026-12-07 「一张cn 可能knock off多张」).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { autoCnLines, cnInvoiceLabel, isAutoCnLines, parseCnAllocations, planCnAllocations } from "../src/lib/cn-allocation-plan.ts";
import { foldCnRowsByNote } from "../src/api/lib/cn-allocations.ts";

const inv = (id, extra = {}) => ({ id, invoiceNo: `INV-${id}`, customerId: "c1", status: "SENT", totalSen: 10000, paidAmount: 0, ...extra });
const invoices = [inv("a"), inv("b", { paidAmount: 4000 }), inv("x", { customerId: "c2" }), inv("d", { status: "DRAFT" }), inv("z", { status: "CANCELLED" })];

test("parseCnAllocations: none, bad shapes, good list", () => {
  assert.equal(parseCnAllocations(undefined), null);
  assert.ok("error" in parseCnAllocations("x"));
  assert.ok("error" in parseCnAllocations([{ invoiceId: "", amountSen: 1 }]));
  assert.ok("error" in parseCnAllocations([{ invoiceId: "a", amountSen: 1.5 }]));
  assert.ok("error" in parseCnAllocations([{ invoiceId: "a", amountSen: 0 }]));
  assert.deepEqual(parseCnAllocations([{ invoiceId: "a", amountSen: "300" }]), [{ invoiceId: "a", amountSen: 300 }]);
});

test("a split across two invoices that adds up is planned", () => {
  const r = planCnAllocations([{ invoiceId: "a", amountSen: 7000 }, { invoiceId: "b", amountSen: 6000 }], invoices, 13000, { checkIssued: true });
  assert.deepEqual(r, { parts: [{ invoiceId: "a", invoiceNo: "INV-a", amountSen: 7000 }, { invoiceId: "b", invoiceNo: "INV-b", amountSen: 6000 }] });
  assert.equal(cnInvoiceLabel(r.parts), "INV-a, INV-b");
});

test("the planner refuses a bad split", () => {
  const p = (allocs, total = 13000, checkIssued = true) => planCnAllocations(allocs, invoices, total, { checkIssued });
  assert.match(p([]).error, /at least one/);
  assert.match(p([{ invoiceId: "a", amountSen: 1 }, { invoiceId: "a", amountSen: 1 }]).error, /twice/);
  assert.match(p([{ invoiceId: "a", amountSen: 1 }, { invoiceId: "x", amountSen: 1 }]).error, /same customer/);
  assert.match(p([{ invoiceId: "nope", amountSen: 1 }]).error, /not found/);
  assert.match(p([{ invoiceId: "d", amountSen: 13000 }]).error, /draft/);
  assert.match(p([{ invoiceId: "z", amountSen: 13000 }]).error, /cancelled/);
  // b has 60.00 uncollected
  assert.match(p([{ invoiceId: "a", amountSen: 6000 }, { invoiceId: "b", amountSen: 7000 }]).error, /uncollected/);
  assert.match(p([{ invoiceId: "a", amountSen: 6000 }, { invoiceId: "b", amountSen: 6000 }]).error, /must match/);
  // A draft note may name a draft invoice.
  assert.ok("parts" in p([{ invoiceId: "d", amountSen: 5000 }], 5000, false));
});

test("statement lines show a split note once, at its whole total", () => {
  const rows = [
    { noteNumber: "CN-1", invoiceId: "a", totalAmount: 7000 },
    { noteNumber: "CN-1", invoiceId: "b", totalAmount: 6000 },
    { noteNumber: "CN-2", invoiceId: "a", totalAmount: 100 },
  ];
  const out = foldCnRowsByNote(rows);
  assert.equal(out.length, 2);
  assert.equal(out.find((r) => r.noteNumber === "CN-1").totalAmount, 13000);
});

test("pins: per-invoice readers use the allocation view", () => {
  const files = [
    "src/api/lib/lock-helpers.ts",
    "src/api/lib/invoice-print-extras.ts",
    "src/api/lib/aging-as-at.ts",
    "src/api/routes/invoices.ts",
    "src/api/routes/accounting.ts",
  ];
  for (const f of files) assert.match(readFileSync(f, "utf8"), /CN_PER_INVOICE_SQL/, f);
  const routes = readFileSync("src/api/routes/credit-notes.ts", "utf8");
  assert.match(routes, /planCnAllocations/);
  assert.match(routes, /cnAllocationStatements/);
  const page = readFileSync("src/pages/invoices/credit-notes.tsx", "utf8");
  assert.match(page, /data-cn-invoice-picker/);
  // Knock-off table like a supplier payment: CN Amount + Full per invoice.
  assert.match(page, /data-cn-alloc-amount=""/);
  assert.match(page, />Full<\/th>/);
  assert.match(page, /const payloadItems = itemsBlank\n\s+\? autoCnLines\(reason,/);
  assert.match(page, /allocOk = activeAllocs\.length > 0 && overBalance\.length === 0 && \(itemsBlank \|\| postedTotal === knockOffSen\)/);
});

test("blank details: one line per invoice; Edit recognises them", () => {
  const parts = [{ invoiceNo: "INV-2612-016", amountSen: 50000 }, { invoiceNo: "INV-2612-008", amountSen: 12345 }];
  const lines = autoCnLines("RETURN", parts);
  assert.deepEqual(lines, [
    { description: "Return — INV-2612-016", quantity: 1, unitPriceSen: 50000 },
    { description: "Return — INV-2612-008", quantity: 1, unitPriceSen: 12345 },
  ]);
  assert.equal(autoCnLines("PRICE_ADJUSTMENT", parts)[0].description, "Price Adjustment — INV-2612-016");
  assert.equal(isAutoCnLines("RETURN", parts, lines), true);
  assert.equal(isAutoCnLines("DAMAGE", parts, lines), false, "reason changed: no longer the auto text");
  assert.equal(isAutoCnLines("RETURN", parts, [{ description: "Sofa leg", quantity: 1, unitPriceSen: 50000 }]), false);
  assert.equal(isAutoCnLines("RETURN", parts, []), false);
});
