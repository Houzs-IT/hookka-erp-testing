// ---------------------------------------------------------------------------
// BUG-2026-11-30-622 — Purchase Invoice "Mark Paid" (PUT status PAID)
// kept its own copy of supplier-payment creation and keyed the settle legs by
// the PI id. Supplier Payments › Void works by payment no., so it reversed no
// legs (AP + bank stayed wrong) while rolling the PI back to CONFIRMED with
// paid 0; a second Mark Paid then gave PAID with paid 0 (the ledger check said
// "already paid"). Mark Paid now makes the same call as the Supplier Payments
// page: one full allocation through buildSupplierPaymentCreate.
// The real builder + void run against the in-memory ledger. Made-up figures.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { makeLedgerDb, balances, DEFAULT_COA, ORG } from "./_ledger-mock.mjs";

const href = (p) => pathToFileURL(resolve(process.cwd(), p)).href;
const sp = await import(href("src/api/routes/supplier-payments.ts"));

const BANK = "310-0010"; // apBankAcct("BANK_TRANSFER") in purchase-invoices.ts
const COA = [
  ...DEFAULT_COA,
  { code: BANK, type: "ASSET", specialAccountType: "SBK", isPostable: 1 },
  { code: "400-0000", type: "LIABILITY", specialAccountType: "SCC", isPostable: 1 },
  { code: "530-0000", type: "REVENUE", specialAccountType: null, isPostable: 1 },
];

function world(pi) {
  const db = makeLedgerDb({ coa: COA.map((a) => ({ ...a })) });
  db.st.pis.push({ supplier_id: "sup-1", supplier_name: "A SUPPLIER", paid_amount_sen: 0, status: "CONFIRMED", currency: null, fx_rate: 1, ...pi });
  // The void's row read and trade-finance guards are not in the shared mock.
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const q = sql.replace(/\s+/g, " ").trim();
    const fake = (fn) => {
      const mk = (args) => ({ sql, args, bind: (...b) => mk(b), first: async () => fn(args), all: async () => ({ results: fn(args) }), run: async () => ({ success: true }) });
      return mk([]);
    };
    if (/^SELECT purchaseInvoiceId, booked_sen FROM supplier_payments WHERE payment_no = \?/.test(q)) {
      return fake((a) => db.st.supplierPayments.filter((p) => p.paymentNo === a[0]).map((p) => ({ purchaseInvoiceId: p.purchaseInvoiceId, bookedSen: p.bookedSen })));
    }
    if (/trade_finance_repay_allocs WHERE draw_source_id = \?|SUM\(creditSen - debitSen\),0\) AS s FROM ledger_journal_entries/.test(q)) return fake(() => ({ s: 0 }));
    if (/^SELECT date FROM supplier_payments WHERE payment_no = \? LIMIT 1$/.test(q)) {
      return fake((a) => db.st.supplierPayments.find((p) => p.paymentNo === a[0]) ?? null);
    }
    return prepare(sql);
  };
  return db;
}

// Exactly the call the Mark Paid branch of PUT /api/purchase-invoices/:id makes.
async function markPaid(db, piId, payNo, fx = {}) {
  const pi = db.st.pis.find((p) => p.id === piId);
  const built = await sp.buildSupplierPaymentCreate(db, {
    orgId: ORG, actorUserId: "user-1", supplierId: pi.supplier_id, payFrom: BANK, date: "2026-11-30", reference: pi.pi_no,
    allocations: [fx.payRate ? { piId, foreignSen: fx.foreignSen, payRate: fx.payRate, full: true } : { piId, payMyrSen: pi.amount_sen, full: true }],
    advanceSen: 0, paymentNo: payNo,
  });
  assert.equal(built.ok, true, built.error);
  await db.batch(built.statements);
}

async function voidPayment(db, payNo) {
  const { statements } = await sp.buildSupplierPaymentLifecycle(db, ORG, payNo, "void", "user-1");
  await db.batch(statements);
}

test("Mark Paid's settle legs are keyed by the payment no., so the payment list finds its bank", async () => {
  const db = world({ id: "pi-1", pi_no: "PI-2611-001", amount_sen: 10000 });
  await markPaid(db, "pi-1", "PV-1");
  assert.deepEqual(balances(db.st, "PV-1"), { "400-0000": 10000, [BANK]: -10000 });
  assert.equal(db.st.legs.filter((l) => l.sourceId === "pi-1").length, 0, "nothing keyed by the PI id");
  assert.equal(await sp.supplierPaymentBankAccount(db, ORG, "PV-1"), BANK);
  const pi = db.st.pis[0];
  assert.deepEqual([pi.status, pi.paid_amount_sen], ["PAID", 10000]);
});

test("voiding a Mark Paid payment reverses its legs and reopens the PI; paying again gives PAID with the full amount", async () => {
  const db = world({ id: "pi-1", pi_no: "PI-2611-001", amount_sen: 10000 });
  await markPaid(db, "pi-1", "PV-1");
  await voidPayment(db, "PV-1");
  assert.deepEqual(balances(db.st, "PV-1"), {}, "AP and bank back to zero");
  assert.deepEqual([db.st.pis[0].status, db.st.pis[0].paid_amount_sen], ["CONFIRMED", 0]);

  await markPaid(db, "pi-1", "PV-2");
  assert.deepEqual([db.st.pis[0].status, db.st.pis[0].paid_amount_sen], ["PAID", 10000]);
  assert.deepEqual(balances(db.st, "PV-2"), { "400-0000": 10000, [BANK]: -10000 });
});

test("a foreign PI (#1646 rule): AP clears at booked RM, the bank pays foreign × payment-day rate, the gap is FX", async () => {
  const db = world({ id: "pi-usd", pi_no: "PI-2611-002", amount_sen: 445000, currency: "USD", fx_rate: 4.45 });
  await markPaid(db, "pi-usd", "PV-3", { foreignSen: 100000, payRate: 4.4 });
  assert.deepEqual(balances(db.st, "PV-3"), { "400-0000": 445000, [BANK]: -440000, "530-0000": -5000 });
  assert.deepEqual([db.st.pis[0].status, db.st.pis[0].paid_amount_sen], ["PAID", 445000]);
});

test("the PUT route's Mark Paid uses the shared builder and posts no legs of its own", () => {
  const route = readFileSync("src/api/routes/purchase-invoices.ts", "utf8").replace(/\r\n/g, "\n");
  const a = route.indexOf('} else if (merged.status === "PAID") {');
  assert.notEqual(a, -1, "Mark Paid branch not found");
  const branch = route.slice(a, route.indexOf("} catch (e) {", a));
  assert.match(branch, /await buildSupplierPaymentCreate\(db, \{/);
  assert.match(branch, /\{ piId: id, foreignSen, payRate, full: true \}/);
  assert.match(branch, /\{ piId: id, payMyrSen: bookedSen, full: true \}/);
  assert.match(branch, /provide payFxRate/, "foreign PI still needs the payment-day rate");
  // A PI left by the old code (legs under its id, payment voided) is refused, not paid twice.
  assert.match(branch, /sourceType = 'supplier_payment' AND sourceId = \? AND hidden = 0 AND accountCode = \?/);
  assert.match(branch, /\(Number\(legacyAp\?\.s\) \|\| 0\) !== 0\) \{\s*return c\.json\([^)]*409/s);
  assert.match(branch, /const isForeign = piCurrency !== "MYR";/, "same foreign test as the builder");
  assert.match(branch, /has no \$\{piCurrency\} amount recorded/);
  assert.doesNotMatch(route, /sourceType: "supplier_payment"/, "no hand-built supplier_payment legs in this file");
});
