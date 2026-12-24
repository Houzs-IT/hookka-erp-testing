// Phase 7 — mobile Invoices / Customers / Receivables fixes (owner-approved PR 1).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { editBlockedReason, planPayment, invoiceMoney, PAYABLE } from "../src/pages/m/lib/invoice-actions.ts";
import { customerStatementRows } from "../src/pages/m/lib/invoices-mobile.ts";
import { filterNotes, receiptCategories, receiptReads } from "../src/pages/m/lib/receivable-filters.ts";
import { hasPermissionIn } from "../src/lib/use-permission.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// ---- Record Payment: built from the LATEST invoice --------------------------
test("planPayment: absolute paidAmount = fresh paid + amount", () => {
  const plan = planPayment({ status: "PARTIAL_PAID", totalSen: 100000, paidSen: 30000 }, { totalSen: 100000, paidSen: 30000 }, 20000);
  assert.deepEqual(plan, { ok: true, paidAmount: 50000 });
});
test("planPayment: OVERDUE stays payable (owner D4); PAID / CANCELLED / DRAFT are refused", () => {
  assert.deepEqual([...PAYABLE].sort(), ["OVERDUE", "PARTIAL_PAID", "SENT"]);
  const money = { totalSen: 1000, paidSen: 0 };
  assert.equal(planPayment({ status: "OVERDUE", ...money }, money, 500).ok, true);
  for (const status of ["PAID", "CANCELLED", "DRAFT"]) {
    const r = planPayment({ status, ...money }, money, 500);
    assert.equal(r.ok, false, status);
    assert.match(r.error, /Payments can only be recorded/);
  }
});
test("planPayment: refuses when the invoice changed since the form opened (stale cache / second device)", () => {
  const r = planPayment({ status: "PARTIAL_PAID", totalSen: 100000, paidSen: 60000 }, { totalSen: 100000, paidSen: 30000 }, 70000);
  assert.equal(r.ok, false);
  assert.match(r.error, /changed since you opened it/);
  assert.match(r.error, /Nothing was saved/);
  // a changed total (a credit note posted meanwhile) is a change too
  assert.equal(planPayment({ status: "SENT", totalSen: 90000, paidSen: 0 }, { totalSen: 100000, paidSen: 0 }, 1000).ok, false);
});
test("planPayment: zero / negative amount refused", () => {
  for (const a of [0, -5, NaN]) assert.equal(planPayment({ status: "SENT", totalSen: 10, paidSen: 0 }, { totalSen: 10, paidSen: 0 }, a).ok, false);
});
test("invoiceMoney reads camelCase and snake_case", () => {
  assert.deepEqual(invoiceMoney({ status: "sent", totalSen: 500, paidAmount: 100 }), { status: "SENT", totalSen: 500, paidSen: 100 });
  assert.deepEqual(invoiceMoney({ status: "SENT", total_sen: 500, paid_amount: 100 }), { status: "SENT", totalSen: 500, paidSen: 100 });
});

// ---- Edit follows the server's editability + lock rules --------------------
test("editBlockedReason: DRAFT with no lock is editable; the server's own lock text is shown verbatim", () => {
  assert.equal(editBlockedReason({ status: "DRAFT", lockReason: null, canUpdate: true }), null);
  const lock = "Cannot edit Invoice INV-1 — a payment has been recorded. Issue a credit note instead.";
  assert.equal(editBlockedReason({ status: "DRAFT", lockReason: lock, canUpdate: true }), lock);
  assert.equal(editBlockedReason({ status: "PAID", lockReason: lock, canUpdate: true }), lock);
});
test("editBlockedReason: a non-DRAFT invoice with no lock still cannot replace lines (server 409)", () => {
  for (const status of ["SENT", "PARTIAL_PAID", "OVERDUE", "PAID", "CANCELLED"]) {
    assert.match(editBlockedReason({ status, lockReason: "", canUpdate: true }), /only be edited while the invoice is a Draft/, status);
  }
});
test("editBlockedReason: no invoices:update → nothing to explain (the action is simply absent)", () => {
  assert.equal(editBlockedReason({ status: "SENT", lockReason: "x", canUpdate: false }), null);
});

// ---- Create + payment wiring (source) --------------------------------------
test("invoice create sends an Idempotency-Key held across a lost response, like the desktop", () => {
  const f = read("src/pages/m/config/forms.ts");
  const spec = f.slice(f.indexOf("export function newInvoiceSpec"), f.indexOf("/** Edit an invoice"));
  assert.match(spec, /let idemKey = "";/);
  assert.match(spec, /idemKey \|\|= uuid\(\);/);
  assert.match(spec, /mutateJson\("\/api\/invoices", "POST", body, \{ "Idempotency-Key": idemKey \}\)/);
  assert.match(spec, /if \(resultAnswered\(res\)\) idemKey = "";/);
});
test("Record Payment: fresh read → plan → verifiedSave read-back → cache refresh", () => {
  const f = read("src/pages/m/config/forms.ts");
  const spec = f.slice(f.indexOf("export function recordPaymentSpec"), f.indexOf("// 3PL PROVIDER"));
  assert.match(spec, /recordInvoicePayment\(\{/);
  assert.match(spec, /opened: \{ totalSen, paidSen \}/);
  assert.doesNotMatch(spec, /paidSen \+ amountSen/, "never built from the cached document again");
  assert.match(f, /refreshList\("\/api\/invoices", "\/api\/audit-events", "\/api\/customers", "\/api\/accounting"\)/);
  assert.match(f, /await import\("\.\.\/lib\/invoice-payment"\)/, "loaded on first save, not in the forms chunk");
  const lib = read("src/pages/m/lib/invoice-payment.ts");
  assert.match(lib, /cache: "no-store"/);
  assert.match(lib, /verifiedSave</);
  assert.match(lib, /expect: \{ paidAmount: plan\.paidAmount \}/);
  // the accounting write itself is unchanged: PUT /api/invoices/:id with paidAmount, never /api/payments
  assert.match(lib, /method: "PUT"/);
  assert.doesNotMatch(lib + spec, /\/api\/payments/);
});
test("the concurrent-update risk that remains is written down next to the code", () => {
  assert.match(read("src/pages/m/lib/invoice-actions.ts"), /REMAINING RISK[\s\S]*two requests[\s\S]*no version check or increment/);
});

// ---- Screen gating ----------------------------------------------------------
test('"+" needs invoices:create as well as a form spec; Edit hidden when the server would refuse', () => {
  const list = read("src/pages/m/screens/invoices/InvoicesScreen.tsx");
  assert.match(list, /canCreate = createSpecFor\(invoicesConfig\.slug\) != null && !permLoading && hasPermission\("invoices", "create"\)/);
  const det = read("src/pages/m/screens/invoices/InvoiceDetailScreen.tsx");
  assert.match(det, /editBlockedReason\(\{ status: st, lockReason, canUpdate \}\)/);
  assert.match(det, /Edit isn’t available: \{editBlocked\}/);
});
test("Sort & filter reuses the Sales-style sheet (ArrowDownUp button); filters scope chips + totals; sort default unchanged", () => {
  const list = read("src/pages/m/screens/invoices/InvoicesScreen.tsx");
  assert.match(list, /applyFilters\(inv\?\.rows \?\? \[\], INVOICE_COLUMNS, filters, ""\)/);
  assert.match(list, /columns=\{INVOICE_COLUMNS\}/);
  assert.match(list, /· FILTERED/);
});

// ---- Customer statement (desktop card of the same name) ---------------------
test("customerStatementRows: same customer name, not this invoice, newest first, balance = total − paid", () => {
  const resp = {
    success: true,
    data: [
      { id: "a", invoiceNo: "INV-1", customerName: "Acme", invoiceDate: "2026-10-01", status: "SENT", totalSen: 1000, paidAmount: 400 },
      { id: "b", invoiceNo: "INV-2", customerName: "Acme", invoiceDate: "2026-11-01", status: "PAID", totalSen: 500, paidAmount: 500 },
      { id: "c", invoiceNo: "INV-3", customerName: "Other", invoiceDate: "2026-11-02", status: "SENT", totalSen: 9, paidAmount: 0 },
      { id: "me", invoiceNo: "INV-4", customerName: "Acme", invoiceDate: "2026-11-03", status: "SENT", totalSen: 7, paidAmount: 0 },
    ],
  };
  const rows = customerStatementRows(resp, "Acme", "me");
  assert.deepEqual(rows.map((r) => r.id), ["b", "a"]);
  assert.equal(rows[1].balanceSen, 600);
  assert.deepEqual(customerStatementRows(resp, "", "me"), []);
  assert.deepEqual(customerStatementRows(null, "Acme", "me"), []);
});

// ---- Receipts permissions: mocked roles -------------------------------------
const roleSet = (...perms) => new Set(perms);
const has = (set) => (resource, action) => hasPermissionIn(set, resource, action);
test("Receipts: roles see only the kinds the server lets them read", () => {
  const cases = [
    { name: "finance (payments + accounting)", set: roleSet("payments:read", "accounting:read"), kinds: ["all", "customer", "other", "official", "cancelled"] },
    { name: "sales (payments only)", set: roleSet("payments:read"), kinds: ["all", "customer", "cancelled"] },
    { name: "accountant (accounting only)", set: roleSet("accounting:read"), kinds: ["all", "other", "official", "cancelled"] },
    { name: "admin wildcard", set: roleSet("*"), kinds: ["all", "customer", "other", "official", "cancelled"] },
    { name: "nobody", set: roleSet("invoices:read"), kinds: ["all", "cancelled"] },
  ];
  for (const c of cases) {
    const reads = receiptReads(has(c.set));
    assert.deepEqual(receiptCategories(reads).map((x) => x.k), c.kinds, c.name);
  }
  assert.deepEqual(receiptReads(has(roleSet("invoices:read"))), { canCust: false, canAcct: false });
});
test("Receipts view: other-debtor / official / coa reads wait for accounting:read; no-access state when neither read is allowed", () => {
  const v = read("src/pages/m/screens/receivable/ReceiptsView.tsx");
  assert.match(v, /canAcct \? "\/api\/accounting\/other-party-payments\?type=DEBTOR" : null/);
  assert.match(v, /canAcct \? "\/api\/accounting\/official-receipts" : null/);
  assert.match(v, /canAcct \? "\/api\/accounting\/coa" : null/);
  assert.match(v, /!permLoading && !canCust && !canAcct/);
});

// ---- Credit / Debit notes: search + status ----------------------------------
test("filterNotes: status chip ∩ search over number, customer, invoice and reason", () => {
  const notes = [
    { status: "DRAFT", noteNumber: "CN-2611-001", customerName: "Acme", invoiceNumber: "INV-9", reason: "PRICE_ADJUSTMENT" },
    { status: "POSTED", noteNumber: "CN-2611-002", customerName: "Beta", invoiceNumber: "INV-8", reason: "RETURN" },
    { status: "POSTED", noteNumber: "CN-2610-001", customerName: "Acme", invoiceNumber: "INV-7", reason: "RETURN" },
  ];
  assert.equal(filterNotes(notes, "", "").length, 3);
  assert.equal(filterNotes(notes, "", "POSTED").length, 2);
  assert.equal(filterNotes(notes, "acme", "").length, 2);
  assert.equal(filterNotes(notes, "acme", "POSTED").length, 1);
  assert.equal(filterNotes(notes, "inv-8", "").length, 1);
  assert.equal(filterNotes(notes, "price adjustment", "").length, 1);
  assert.equal(filterNotes(notes, "zzz", "").length, 0);
});
test("Notes view keeps the summary tiles on the whole set (filters narrow the list only)", () => {
  const v = read("src/pages/m/screens/receivable/NotesView.tsx");
  assert.match(v, /const total = notes\.reduce/);
  assert.match(v, /\[\.\.\.shown\]\.sort/);
});

// ---- Behaviour with a mocked fetch (no network, no prod) --------------------
import { recordInvoicePayment } from "../src/pages/m/lib/invoice-payment.ts";
import { resultAnswered } from "../src/lib/idempotency-key.ts";
function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    const r = await handler(String(url), init, calls.length);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return calls;
}
const invDoc = (over = {}) => ({ success: true, data: { id: "inv1", status: "SENT", totalSen: 100000, paidAmount: 0, ...over } });
const pay = (opened, amountSen) => recordInvoicePayment({ id: "inv1", opened, amountSen, method: "CASH", date: undefined, reference: "r1" });

test("create key lifecycle (resultAnswered on mutateJson-shaped results): no response keeps the key, any answer drops it", () => {
  assert.equal(resultAnswered({ ok: false, status: 0, body: null }), false, "network drop → keep key");
  assert.equal(resultAnswered({ ok: false, status: 400, body: { error: "bad" } }), true, "validation error → new key next time");
  assert.equal(resultAnswered({ ok: true, status: 200, body: { success: true } }), true);
});

test("record payment: PUT carries fresh paid + amount, then reads back and succeeds", async () => {
  let stored = 30000;
  const calls = mockFetch((url, init) => {
    if (init.method === "PUT") { stored = JSON.parse(init.body).paidAmount; return { body: { success: true } }; }
    return { body: invDoc({ paidAmount: stored, status: "PARTIAL_PAID" }) };
  });
  const res = await pay({ totalSen: 100000, paidSen: 30000 }, 20000);
  assert.deepEqual(res, { ok: true, touched: true });
  const put = calls.find((c) => c.method === "PUT");
  assert.equal(put.body.paidAmount, 50000);
  assert.equal(put.body.paymentMethod, "CASH");
  assert.equal(calls[0].method, "GET", "the latest invoice is read BEFORE the write");
  assert.equal(calls.at(-1).method, "GET", "and read again after it");
});

test("record payment: an invoice that changed since opening is NOT written", async () => {
  const calls = mockFetch(() => ({ body: invDoc({ paidAmount: 40000, status: "PARTIAL_PAID" }) }));
  const res = await pay({ totalSen: 100000, paidSen: 0 }, 100000);
  assert.equal(res.ok, false);
  assert.match(res.error, /changed since you opened it/);
  assert.equal(res.touched, true, "the stale screen must be refreshed");
  assert.equal(calls.some((c) => c.method === "PUT"), false);
});

test("record payment: a read-back that does not show the payment is reported, not called success", async () => {
  mockFetch((url, init) => (init.method === "PUT" ? { body: { success: true } } : { body: invDoc({ paidAmount: 0 }) }));
  const res = await pay({ totalSen: 100000, paidSen: 0 }, 5000);
  assert.equal(res.ok, false);
  assert.match(res.error, /did NOT take effect/);
});

test("record payment: the server's refusal (the edit lock, 403) is shown in payment words; an unreadable invoice writes nothing", async () => {
  mockFetch((url, init) => (init.method === "PUT" ? { status: 403, body: { success: false, error: "Cannot edit Invoice INV-1 — a payment has been recorded." } } : { body: invDoc() }));
  const denied = await pay({ totalSen: 100000, paidSen: 0 }, 5000);
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "This invoice already has a payment. Record the next one in Payments.");
  const calls = mockFetch(() => ({ status: 500, body: {} }));
  const unread = await pay({ totalSen: 100000, paidSen: 0 }, 5000);
  assert.equal(unread.ok, false);
  assert.match(unread.error, /nothing was saved/);
  assert.equal(calls.some((c) => c.method === "PUT"), false);
});

test("record payment: an invoice that became PAID meanwhile is refused (OVERDUE still allowed)", async () => {
  mockFetch(() => ({ body: invDoc({ status: "PAID", paidAmount: 100000 }) }));
  const res = await pay({ totalSen: 100000, paidSen: 100000 }, 1000);
  assert.equal(res.ok, false);
  assert.match(res.error, /now paid/);
});

test("Notes view: the default side is decided after permissions load (cold-start fix)", () => {
  const v = read("src/pages/m/screens/receivable/NotesView.tsx");
  assert.match(v, /useState<Side \| null>\(null\)/);
  assert.match(v, /const want: Side = pick \?\? \(canCn \? "cn" : "dn"\);/);
});
