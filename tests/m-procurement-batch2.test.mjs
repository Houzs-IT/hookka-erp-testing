// ---------------------------------------------------------------------------
// m-procurement-batch2.test.mjs — mobile PO / GRN / PI / Supplier parity with desktop
// (BUG-2026-12-03-713 .. 722). Made-up data. Desktop is the source of truth, so every
// rule below is the desktop's: detail.tsx canCloseShort / submitCancel / saveEdits,
// PurchaseInvoiceDetail.tsx breakdown + unit cell, grn-detail.tsx columns, suppliers/detail.tsx.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const src = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");
const m = await import(src("src/pages/m/lib/procurement-mobile.ts"));
const sup = await import(src("src/pages/m/screens/suppliers/sup-lib.ts"));

const grn = (status) => ({ id: "g", status });
const item = (q, r) => ({ quantity: q, receivedQty: r });

// ---- P-M4: Close PO ---------------------------------------------------------------------------------------------------
test("Close PO is offered on CONFIRMED / PARTIAL_RECEIVED with or without a posted GRN (desktop canCloseShort)", () => {
  const confirmedNoGrn = m.poActions({ status: "CONFIRMED", items: [item(10, 0)] }, [], []);
  assert.ok(confirmedNoGrn.menu.includes("CLOSE"), "billed from the PO, no GRN: still closable");
  assert.ok(confirmedNoGrn.menu.includes("CANCEL"), "no posted GRN: Cancel stays");
  const partialPosted = m.poActions({ status: "PARTIAL_RECEIVED", items: [item(10, 4)] }, [grn("POSTED")], []);
  assert.ok(partialPosted.menu.includes("CLOSE"));
  assert.ok(!partialPosted.menu.includes("CANCEL"), "a posted GRN replaces Cancel with Close, as before");
  assert.equal(m.poActions({ status: "RECEIVED", items: [item(10, 10)] }, [grn("POSTED")], []).primary, "CLOSE");
  for (const st of ["DRAFT", "SUBMITTED", "CLOSED", "CANCELLED"]) {
    assert.ok(!m.poActions({ status: st, items: [item(10, 0)] }, [], []).menu.includes("CLOSE"), `${st} cannot be closed`);
  }
});

test("Close PO body = desktop submitCancel: status CLOSED + '[CLOSED date: reason]' appended to the notes", () => {
  assert.deepEqual(m.poCloseBody("", "  Supplier will not deliver the rest  ", "2026-12-03"), {
    status: "CLOSED",
    notes: "[CLOSED 2026-12-03: Supplier will not deliver the rest]",
  });
  assert.equal(m.poCloseBody("first", "Nothing more is coming", "2026-12-03").notes, "first\n[CLOSED 2026-12-03: Nothing more is coming]");
  assert.equal(m.cancelReasonError("too short"), "Reason must be at least 10 characters", "same 10-character rule as Cancel");
  assert.equal(m.poCancelBody("", "Wrong supplier chosen", "2026-12-03").notes, "[CANCELLED 2026-12-03: Wrong supplier chosen]", "Cancel unchanged");
});

test("the recorded closure reason is read back from the notes (last [CLOSED …] wins)", () => {
  assert.equal(m.poStatusReason("[CLOSED 2026-12-03: Supplier short-shipped]", "CLOSED"), "Supplier short-shipped");
  assert.equal(m.poStatusReason("a\n[CLOSED 2026-11-01: old]\nb\n[CLOSED 2026-12-03: newest]", "CLOSED"), "newest");
  assert.equal(m.poStatusReason("[CANCELLED 2026-12-03: nope here]", "CLOSED"), "");
  assert.equal(m.poStatusReason("", "CLOSED"), "");
});

test("PoDetail: Close on a part-received PO opens the reason sheet; the banner reuses the existing Banner", () => {
  const SRC = read("src/pages/m/screens/procurement/PoDetail.tsx");
  assert.match(SRC, /k === "CLOSE" && \["CONFIRMED", "PARTIAL_RECEIVED"\]\.includes\(s\(po, "status"\)\)\) return setCloseOpen\(true\)/);
  assert.match(SRC, /mode="close"/);
  assert.match(SRC, /\(closing \? poCloseBody : poCancelBody\)\(/);
  assert.match(SRC, /<Banner tone="neutral" icon=\{Lock\} title="Closed\.">/);
});

// ---- P-M5: stale PO edit ------------------------------------------------------------------------------------------------
test("PO edit sends expectedUpdatedAt like desktop saveEdits, and omits it when the PO has none", () => {
  const lines = [{ id: "l1", supplierId: "s", supplierName: "S", rmCode: "A", rmDescription: "A", supplierSku: "", quantity: 1, unitPriceSen: 100, unit: "PCS", moq: 0, receivedQty: 0 }];
  const body = m.poEditBody(lines, { expectedDate: "", notes: "", expectedUpdatedAt: "2026-12-03T01:00:00.000Z" });
  assert.equal(body.expectedUpdatedAt, "2026-12-03T01:00:00.000Z");
  assert.ok(!("expectedUpdatedAt" in m.poEditBody(lines, { expectedDate: "", notes: "" })));
  assert.match(read("src/pages/m/screens/procurement/PoForm.tsx"), /expectedUpdatedAt: s\(mode\.po, "updatedAt", "updated_at"\)/);
});

// ---- Timeline ---------------------------------------------------------------------------------------------------------------
const stateOf = (steps) => Object.fromEntries(steps.map((x) => [x.label, x.state]));
test("PO timeline: closed short shows Fully Received as skipped; closed after full receipt shows it done", () => {
  const short = stateOf(m.poFlowSteps({ status: "CLOSED", items: [item(10, 4)] }));
  assert.equal(short["Partially Received"], "done");
  assert.equal(short["Fully Received"], "skipped");
  assert.equal(short.Closed, "current");
  const nothing = stateOf(m.poFlowSteps({ status: "CLOSED", items: [item(10, 0)] }));
  assert.equal(nothing["Partially Received"], "skipped");
  assert.equal(nothing["Fully Received"], "skipped");
  const full = stateOf(m.poFlowSteps({ status: "CLOSED", items: [item(10, 10), item(5, 5)] }));
  assert.equal(full["Fully Received"], "done");
  assert.equal(full["Partially Received"], "done");
  // Every other status is the plain flow.
  assert.deepEqual(m.poFlowSteps({ status: "CONFIRMED", items: [] }), m.flowSteps(m.PO_FLOW, "CONFIRMED"));
  assert.deepEqual(m.poFlowSteps({ status: "RECEIVED", items: [item(1, 1)] }), m.flowSteps(m.PO_FLOW, "RECEIVED"));
});

test("Timeline draws no step numbers on pending steps; skipped steps get a dash; PO / GRN / PI all use it", () => {
  const PARTS = read("src/pages/m/screens/procurement/parts.tsx");
  assert.ok(!/: i \+ 1\}/.test(PARTS), "the step number is gone");
  assert.match(PARTS, /skipped \? <Minus /);
  assert.match(PARTS, /aria-label=\{skipped \?/);
  assert.match(read("src/pages/m/screens/procurement/PoDetail.tsx"), /steps=\{poFlowSteps\(po\)\}/);
  assert.match(read("src/pages/m/screens/procurement/GrnDetail.tsx"), /steps=\{flowSteps\(GRN_FLOW, status\)\}/);
  assert.match(read("src/pages/m/screens/procurement/PiDetail.tsx"), /steps=\{flowSteps\(PI_FLOW, piFlowStatus\(raw\)\)\}/);
});

// ---- Summary tiles: desktop maths -----------------------------------------------------------------------------------
test("Outstanding Qty = desktop totalOutstandingQty (quantity, not lines; RECEIVED / CANCELLED left out); noise rounded away", () => {
  const list = [
    { status: "DRAFT", items: [item(10, 0)] },
    { status: "CLOSED", items: [item(10, 4)] },
    { status: "RECEIVED", items: [item(10, 10)] },
    { status: "CANCELLED", items: [item(99, 0)] },
    { status: "CONFIRMED", items: [item(0.1, 0), item(0.2, 0)] },
  ];
  assert.equal(m.poOutstandingQtyTotal(list), 10 + 6 + 0.3);
  assert.equal(m.poOutstandingQtyTotal([{ status: "CONFIRMED", items: [item(138754.9839, 0)] }]), 138754.9839);
  assert.equal(m.poOutstandingQtyTotal([]), 0);
  const PARTS = read("src/pages/m/screens/procurement/parts.tsx");
  assert.match(PARTS, /"Outstanding Qty"/);
  assert.ok(!/Outstanding lines/.test(PARTS));
});

// ---- URL-kept list state --------------------------------------------------------------------------------------------------
test("search / chip / options live in the URL on the PO-GRN-PI list, the Suppliers list and the supplier tab", () => {
  assert.match(read("src/pages/m/screens/procurement/ProcurementScreen.tsx"), /const \[q, setQ\] = useUrlViewState<string>\("q", ""\)/);
  const LIST = read("src/pages/m/screens/suppliers/SuppliersScreen.tsx");
  assert.match(LIST, /useUrlViewState<Chip>\("chip", "all"\)/);
  assert.match(LIST, /useUrlViewState<string>\("q", ""\)/);
  assert.match(LIST, /useUrlViewState<Draft>\("opt", DEFAULT_DRAFT\)/);
  assert.match(LIST, /search: location\.search/, "opening a supplier carries the list's params");
  const DET = read("src/pages/m/screens/suppliers/SupplierDetailScreen.tsx");
  assert.match(DET, /useUrlViewState<Tab>\("tab", "info"\)/);
  assert.match(DET, /useUrlViewState<string>\("pq", ""\)/);
  assert.match(DET, /p\.delete\("tab"\);\s*p\.delete\("pq"\)/, "Back to the list drops only the detail's own params");
});

// ---- GRN detail -----------------------------------------------------------------------------------------------------------
test("GRN line shows Ordered / Received / Accepted / Rejected and the rejection reason (desktop columns)", () => {
  const a = m.grnLineSpec({ orderedQty: 10, receivedQty: 10, acceptedQty: 8, rejectedQty: 2, rejectionReason: "Torn", invoicedQty: 8 }, "RM 5.00");
  assert.equal(a, "Ordered 10 · Received 10 · Accepted 8 · Rejected 2 · RM 5.00 / unit · Invoiced 8 · Reason: Torn");
  const b = m.grnLineSpec({ orderedQty: 4, receivedQty: 4, acceptedQty: 4, rejectedQty: 0, rejectionReason: "stale" }, "RM 1.00");
  assert.equal(b, "Ordered 4 · Received 4 · Accepted 4 · Rejected 0 · RM 1.00 / unit", "no reason shown when nothing was rejected");
  assert.match(read("src/pages/m/screens/procurement/GrnDetail.tsx"), /grnLineSpec\(it, money\(n\(it, "unitPrice"\)\)\)/);
  assert.match(read("src/pages/m/screens/procurement/GrnDetail.tsx"), /k="Supplier DO No\."/, "Supplier DO No. stays on the overview");
});

// ---- PI detail ------------------------------------------------------------------------------------------------------------
test("PI breakdown = desktop: header subtotal / tax win, else goods lines + per-line tax + legacy TAX line", () => {
  const withDiscount = {
    subtotalSen: 9000, taxSen: 540,
    items: [
      { lineType: "STOCKED", lineTotalSen: 5400, discountSen: 600, taxSen: 324 },
      { lineType: "STOCKED", lineTotalSen: 3600, discountSen: 400, taxSen: 216 },
    ],
  };
  assert.deepEqual(m.piBreakdown(withDiscount), { gross: 10000, discount: 1000, subtotal: 9000, tax: 540, total: 9540 });
  const legacy = {
    items: [
      { lineType: "STOCKED", lineTotalSen: 10000 },
      { lineType: "TAX", lineTotalSen: 600 },
    ],
  };
  assert.deepEqual(m.piBreakdown(legacy), { gross: 10000, discount: 0, subtotal: 10000, tax: 600, total: 10600 });
  const perLine = { items: [{ lineType: "STOCKED", lineTotalSen: 2000, taxSen: 120 }] };
  assert.equal(m.piBreakdown(perLine).tax, 120);
});

test("PI line unit = desktop: uom || poUnit, and 'for N <PO unit>' only when billed in another unit", () => {
  assert.deepEqual(m.piLineUnit({ uom: "BOTTLE", poUnit: "TIN", poQty: 6 }), { unit: "BOTTLE", forText: "for 6 TIN" });
  assert.deepEqual(m.piLineUnit({ uom: "", poUnit: "TIN" }), { unit: "TIN", forText: "" });
  assert.deepEqual(m.piLineUnit({ uom: "PCS" }), { unit: "PCS", forText: "" });
  assert.deepEqual(m.piLineUnit({}), { unit: "", forText: "" });
  const SRC = read("src/pages/m/screens/procurement/PiDetail.tsx");
  assert.match(SRC, /piLineUnit\(it\)\.unit/);
  assert.match(SRC, /title="Amount breakdown"/);
});

test("PI payments link to their voucher only when the voucher is readable and found by its number", () => {
  const SRC = read("src/pages/m/screens/procurement/PiDetail.tsx");
  assert.match(SRC, /hasPermission\("accounting", "read"\) && !!financeRowFor\("vouchers", isNavAllowed\)/, "both gates of /m/finance/vouchers");
  assert.match(SRC, /canOpenPv && payments\.length \? "\/api\/accounting\/payment-vouchers" : null/, "no read without the permission");
  assert.match(SRC, /pvIdByNo\.get\(s\(pay, "paymentNo", "payment_no"\)\)/, "matched on the unique voucher number, else a plain row");
  assert.match(SRC, /\/m\/finance\/vouchers\/\$\{encodeURIComponent/);
});

// ---- Supplier detail ------------------------------------------------------------------------------------------------------
test("supplier TIN / SST Reg. No. / Bank & account no. are read from the row and shown read-only", () => {
  const row = { id: "s1", code: "400-X", name: "X", taxEntityTin: "C1234567890", sstRegNo: "W10-1808-32000001", bankAccount: "MBB 5140 1234 5678" };
  const p = sup.toSupplier(row);
  assert.equal(p.tin, "C1234567890");
  assert.equal(p.sstNo, "W10-1808-32000001");
  assert.equal(p.bank, "MBB 5140 1234 5678");
  const snake = sup.toSupplier({ id: "s2", tax_entity_tin: "T", sst_reg_no: "S", bank_account: "B" });
  assert.deepEqual([snake.tin, snake.sstNo, snake.bank], ["T", "S", "B"]);
  assert.deepEqual([sup.toSupplier({ id: "s3" }).tin, sup.toSupplier({ id: "s3" }).bank], ["", ""]);
  const DET = read("src/pages/m/screens/suppliers/SupplierDetailScreen.tsx");
  assert.match(DET, /k: "TIN", v: sup\.tin/);
  assert.match(DET, /k: "SST Reg\. No\.", v: sup\.sstNo/);
  assert.match(DET, /k: "Bank & account no\.", v: sup\.bank/);
  assert.ok(!/taxEntityTin|sstNo|sstRegNo|bankAccount/.test(read("src/pages/m/screens/suppliers/SupplierForm.tsx")), "the form is unchanged (no TIN / SST / bank editing)");
});
