// ---------------------------------------------------------------------------
// Payment vouchers and official receipts past the newest 500: the old call
// keeps its reply, ?paged=1 pages / searches / filters, Self-check adds up all
// vouchers with the list's own rule for a cancelled one, and a bill number is
// looked up over every voucher. On Postgres too (tests/pg/run.mjs).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
globalThis.fetch = async () => { throw new Error("no network in these tests"); };
const { default: accounting } = await import("../src/api/routes/accounting.ts");
const { todayYmdMY } = await import("../src/lib/utils.ts");

const DDL = `
CREATE TABLE payment_vouchers (id TEXT PRIMARY KEY, pvNo TEXT, date TEXT, payee TEXT, description TEXT, payFrom TEXT, accrued INTEGER DEFAULT 0, accrualAccount TEXT, settledAt TEXT, productLine TEXT, totalSen INTEGER DEFAULT 0, status TEXT DEFAULT 'POSTED', createdBy TEXT, created_at TEXT, updated_at TEXT, approval_state TEXT, prepared_at TEXT, prepared_by TEXT, checked_at TEXT, checked_by TEXT, approved_at TEXT, approved_by TEXT, reject_reason TEXT, pv_kind TEXT, party_kind TEXT, party_id TEXT, advance_sen INTEGER, notes TEXT, bill_no TEXT, bill_date TEXT, tf_due_date TEXT, tf_interest_sen INTEGER, reference TEXT, fx_currency TEXT, fx_rate REAL, fx_bank_confirmed_at TEXT, fx_bank_confirmed_by TEXT);
CREATE TABLE payment_voucher_lines (id TEXT PRIMARY KEY, voucherId TEXT, accountCode TEXT, description TEXT, amountSen INTEGER, lineOrder INTEGER DEFAULT 0);
CREATE TABLE payment_voucher_allocs (id TEXT PRIMARY KEY, voucher_id TEXT, doc_kind TEXT, doc_id TEXT, amount_sen INTEGER, line_order INTEGER DEFAULT 0, foreign_sen INTEGER, full_pay INTEGER);
CREATE TABLE document_lifecycle (id TEXT PRIMARY KEY, sourceType TEXT, sourceId TEXT, state TEXT, orgId TEXT);
CREATE TABLE purchase_invoices (id TEXT PRIMARY KEY, pi_no TEXT, supplier_invoice_no TEXT);
CREATE TABLE other_party_bills (id TEXT PRIMARY KEY, billNo TEXT, referenceNo TEXT);
CREATE TABLE supplier_payments (id TEXT PRIMARY KEY, org_id TEXT, payment_no TEXT, purchase_invoice_id TEXT, amount_sen INTEGER, method TEXT);
CREATE TABLE file_assets (id TEXT PRIMARY KEY, orgId TEXT, resourceType TEXT, resourceId TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, displayName TEXT);
CREATE TABLE chart_of_accounts (code TEXT PRIMARY KEY, name TEXT);
CREATE TABLE account_aliases (old_code TEXT, new_code TEXT);
CREATE TABLE official_receipts (id TEXT PRIMARY KEY, orNo TEXT, date TEXT, receivedFrom TEXT, description TEXT, payTo TEXT, totalSen INTEGER DEFAULT 0, status TEXT DEFAULT 'POSTED');
CREATE TABLE official_receipt_lines (id TEXT PRIMARY KEY, receiptId TEXT, accountCode TEXT, description TEXT, amountSen INTEGER, lineOrder INTEGER DEFAULT 0);
`;
const open = (rows) => {
  const db = sqliteD1(DDL, rows);
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    c.set("orgId", "hookka");
    await next();
  });
  a.route("/", accounting);
  a.onError((e, c) => c.json({ success: false, error: String(e.message) }, 500));
  const ask = async (path) => {
    const res = await a.request(path, {}, {});
    return { status: res.status, cut: res.headers.get("X-List-Truncated"), ...(await res.json()) };
  };
  return { db, ask };
};
const read = async (w, path) => {
  const r = await w.ask(path);
  assert.equal(r.status, 200, `${path}: ${r.error}`);
  return r;
};

const pad = (n) => String(n).padStart(4, "0");
const day = (n) => new Date(Date.UTC(2024, 0, 1 + Math.floor(n / 3))).toISOString().slice(0, 10); // three a day
const pv = (n, over = {}) => ({
  id: `v${pad(n)}`, pvNo: `HPV-T-${pad(n)}`, date: day(n), payee: n % 2 ? "Alpha Test Supplies" : "Beta Test Rent", description: "test", payFrom: "310-0001",
  accrued: 0, totalSen: 100 + n, status: "POSTED", approval_state: "APPROVED", pv_kind: "EXPENSE", ...over,
});
const line = (n) => ({ id: `l${pad(n)}`, voucherId: `v${pad(n)}`, accountCode: "900-0001", description: `line ${n}`, amountSen: 100 + n, lineOrder: 0 });
const ACCOUNTS = [{ code: "310-0001", name: "Test Bank One" }, { code: "310-0002", name: "Second Till" }, { code: "900-0001", name: "Test Expense" }];
const many = (count, over = () => ({})) => {
  const ns = Array.from({ length: count }, (_, i) => i + 1);
  return { payment_vouchers: ns.map((n) => pv(n, over(n))), payment_voucher_lines: ns.map(line), chart_of_accounts: ACCOUNTS };
};

test("600 vouchers: the old call is unchanged, every voucher is reached and found", needsSqlite, async () => {
  const w = open(many(600, (n) => (n === 1 ? { payee: "Oldest Test Payee", bill_no: "TB-77" } : {})));
  const old = await read(w, "/payment-vouchers");
  assert.equal(old.data.length, 500);
  assert.equal(old.cut, "500", "tabs on the last release still get the warning");
  assert.deepEqual(Object.keys(old).sort(), ["cut", "data", "status", "success"], "no new field at the top");
  assert.ok(old.data.every((r) => !("ap_voided" in r) && !("apVoided" in r)), "nor on a row");
  assert.equal((await read(w, "/payment-vouchers?x=1")).nextCursor, undefined, "any other parameter is still the old call");

  const first = await read(w, "/payment-vouchers?paged=1");
  assert.equal(first.cut, null, "the page has Show older, not the warning");
  assert.deepEqual(first.data, old.data);
  const older = await read(w, `/payment-vouchers?paged=1&before=${first.nextCursor}`);
  assert.equal(older.data.length, 100);
  assert.equal(older.nextCursor, null);
  assert.equal(new Set([...first.data, ...older.data].map((r) => r.id)).size, 600);
  assert.equal(older.data.at(-1).pvNo, "HPV-T-0001");
  assert.deepEqual(older.data.at(-1).lines.map((l) => l.description), ["line 1"]);

  for (const q of ["hpv-t-0001", "oldest payee", "tb-77"]) {
    assert.deepEqual((await read(w, `/payment-vouchers?paged=1&q=${encodeURIComponent(q)}`)).data.map((r) => r.id), ["v0001"], q);
  }
  assert.deepEqual((await read(w, "/payment-vouchers?paged=1&id=v0001")).data.map((r) => r.id), ["v0001"]);
  const byNo = await read(w, "/payment-vouchers?paged=1&no=HPV-T-0001&no=HPV-T-0600&no=HPV-T-9999");
  assert.deepEqual(byNo.data.map((r) => r.id), ["v0600", "v0001"], "asked by number, as the purchase invoice does");
  assert.equal((await read(w, "/payment-vouchers?paged=1&q=%25%25")).data.length, 0, "% is not a wildcard");
  const days = await read(w, `/payment-vouchers?paged=1&from=${day(3)}&to=${day(3)}`);
  assert.deepEqual(days.data.map((r) => r.id), ["v0005", "v0004", "v0003"], "both days are included");

  for (const bad of ["before=junk", "from=1/2/2025", "status=NOPE", "status=toString"]) {
    assert.equal((await w.ask(`/payment-vouchers?paged=1&${bad}`)).status, 400, bad);
  }
  assert.equal((await read(w, "/payment-vouchers/counts")).data.all, 600);
});

test("search reaches the bank, a transfer's destination and the bills an AP payment settled", needsSqlite, async () => {
  const w = open({
    payment_vouchers: [
      pv(1), pv(2, { payFrom: "310-0002" }), pv(3, { pv_kind: "TRANSFER", payee: null }), pv(4, { pv_kind: "AP", party_kind: "SUPPLIER" }),
      pv(5, { reference: "CHQ 50% x" }),
    ],
    payment_voucher_lines: [{ ...line(3), accountCode: "310-0002" }],
    payment_voucher_allocs: [
      { id: "a1", voucher_id: "v0004", doc_kind: "PI", doc_id: "pi1", amount_sen: 60, line_order: 0 },
      { id: "a2", voucher_id: "v0004", doc_kind: "AP", doc_id: "ob1", amount_sen: 44, line_order: 1 },
    ],
    purchase_invoices: [{ id: "pi1", pi_no: "PI-T-9", supplier_invoice_no: "SUPINV-3" }],
    other_party_bills: [{ id: "ob1", billNo: "OCB-T-4", referenceNo: "THEIR-8" }],
    chart_of_accounts: ACCOUNTS,
  });
  const ids = async (q) => (await read(w, `/payment-vouchers?paged=1&q=${encodeURIComponent(q)}`)).data.map((r) => r.id);
  assert.deepEqual(await ids("second till"), ["v0003", "v0002"]);
  assert.deepEqual(await ids("transfer to second"), ["v0003"]);
  for (const q of ["pi-t-9", "supinv-3", "ocb-t-4", "their-8"]) assert.deepEqual(await ids(q), ["v0004"], q);
  assert.deepEqual(await ids("50%"), ["v0005"]);
  const ap = (await read(w, "/payment-vouchers?paged=1&id=v0004")).data[0];
  assert.deepEqual(ap.allocs.map((a) => [a.docNo, a.amountSen]), [["PI-T-9", 60], ["OCB-T-4", 44]]);
});

// One voucher of every kind the finance check has to tell apart.
const settled = (n, state, type = "supplier_payment") => ({ id: `dl-${n}`, sourceType: type, sourceId: `HPV-T-${pad(n)}`, state, orgId: "hookka" });
const agoMY = (days) => new Date(Date.parse(todayYmdMY()) - days * 86400000).toISOString().slice(0, 10);
const mixed = () => ({
  payment_vouchers: [
    pv(1, { status: "DRAFT", approval_state: "DRAFT", date: agoMY(1) }),
    pv(2, { status: "DRAFT", approval_state: "PREPARED", date: agoMY(7) }),
    pv(3, { status: "DRAFT", approval_state: "CHECKED", date: agoMY(8) }),
    pv(4, { status: "VOID", approval_state: "CHECKED" }),
    pv(5),
    pv(6, { approval_state: null }), // from before the ladder: posted
    pv(7, { status: "VOID" }),
    pv(8, { accrued: 1, payFrom: null }),
    pv(9, { accrued: 1, settledAt: "2024-02-01" }),
    pv(10, { accrued: 1, status: "VOID" }),
    pv(11, { accrued: 1, approval_state: null }),
    pv(12, { accrued: 1, status: "DRAFT", approval_state: "DRAFT", date: agoMY(30) }), // waiting, not accrued yet
    pv(13, { pv_kind: "AP", advance_sen: 50 }), // its settlement is live
    pv(14, { pv_kind: "AP" }), // voided from the Supplier Payment page
    pv(15, { pv_kind: "AP", accrued: 1 }), // the same, on the other creditors' page
    pv(16, { pv_kind: "AP", accrued: 1 }),
    pv(17, { pv_kind: "AP", status: "DRAFT", approval_state: "DRAFT" }), // the settlement does not matter yet
    pv(18, { pv_kind: "AP", status: "DRAFT", approval_state: "CHECKED" }), // deleted: not listed
    pv(19, { status: "DRAFT", approval_state: "DRAFT" }), // deleted: not listed
    pv(20, { accrued: 1 }), // not an AP voucher: another document with its number changes nothing
  ],
  document_lifecycle: [
    settled(13, "ACTIVE"), settled(14, "VOID"), settled(15, "VOID", "other_party_payment"), settled(16, "ACTIVE", "other_party_payment"),
    settled(17, "VOID"), settled(18, "DELETED"), { id: "dl-19", sourceType: "payment_voucher", sourceId: "v0019", state: "DELETED", orgId: "hookka" }, settled(20, "VOID"),
  ],
  supplier_payments: [{ id: "sp1", org_id: "hookka", payment_no: "HPV-T-0013", purchase_invoice_id: null, amount_sen: 50, method: "BANK_TRANSFER" }],
  chart_of_accounts: ACCOUNTS,
});
// How the pages read a row of the list (Self-check before this change, the chips).
const stateOf = (v) => (v.approvalState ?? v.approval_state) ?? "APPROVED";
const waiting = (v) => v.status !== "VOID" && stateOf(v) !== "APPROVED";
const accruedOpen = (v) => v.status !== "VOID" && v.accrued === 1 && !v.settledAt && stateOf(v) === "APPROVED";
const chipOf = (v) => (v.status === "VOID" ? "CANCELLED" : stateOf(v));
const sum = (rows) => rows.reduce((s, v) => s + v.totalSen, 0);
const seen = (rows) => rows.slice(0, 12).map((v) => [v.pvNo, v.date, v.payee, v.totalSen]);

test("the summary is the sum of the old list, whatever the voucher's state", needsSqlite, async () => {
  const w = open(mixed());
  const list = (await read(w, "/payment-vouchers")).data;
  const s = (await read(w, "/payment-vouchers/summary")).data;
  const wait = list.filter(waiting);
  const open_ = list.filter(accruedOpen);
  assert.deepEqual(wait.map((v) => v.id).sort(), ["v0001", "v0002", "v0003", "v0012", "v0017"], "the set covers what it should");
  assert.deepEqual(open_.map((v) => v.id).sort(), ["v0008", "v0011", "v0016", "v0020"]);
  assert.deepEqual([s.waiting.count, s.waiting.totalSen], [wait.length, sum(wait)]);
  assert.equal(s.waiting.stale, wait.filter((v) => v.date < agoMY(7)).length);
  assert.deepEqual([s.accruedUnpaid.count, s.accruedUnpaid.totalSen], [open_.length, sum(open_)]);
  assert.deepEqual(seen(s.waiting.items), seen(wait));
  assert.deepEqual(seen(s.accruedUnpaid.items), seen(open_));
});

test("chips: the server's figures and rows are the list's own", needsSqlite, async () => {
  const w = open(mixed());
  const list = (await read(w, "/payment-vouchers")).data;
  const { data: counts } = await read(w, "/payment-vouchers/counts");
  assert.equal(counts.all, list.length);
  for (const chip of ["DRAFT", "PREPARED", "CHECKED", "APPROVED", "CANCELLED"]) {
    const mine = list.filter((v) => chipOf(v) === chip).map((v) => v.id);
    assert.equal(counts.byStatus[chip], mine.length, chip);
    assert.deepEqual((await read(w, `/payment-vouchers?paged=1&status=${chip}`)).data.map((v) => v.id), mine, chip);
  }
  const advance = list.filter((v) => v.advanceOpenSen > 0).map((v) => v.id);
  assert.deepEqual(advance, ["v0013"]);
  assert.equal(counts.byStatus.ADVANCE_OPEN, 1);
  assert.deepEqual((await read(w, "/payment-vouchers?paged=1&status=ADVANCE_OPEN")).data.map((v) => v.id), advance);
  assert.deepEqual(counts.apNos.sort(), list.filter((v) => v.pvKind === "AP").map((v) => v.pvNo).sort());
});

test("Self-check counts a waiting voucher that is past the newest 500", needsSqlite, async () => {
  const w = open(many(600, (n) => (n === 1 || n === 2 ? { status: "DRAFT", approval_state: "DRAFT" } : n === 3 ? { accrued: 1 } : {})));
  assert.equal((await read(w, "/payment-vouchers")).data.filter(waiting).length, 0, "the cut list shows none");
  const s = (await read(w, "/payment-vouchers/summary")).data;
  assert.deepEqual([s.waiting.count, s.waiting.totalSen, s.waiting.stale], [2, 203, 2]);
  assert.deepEqual([s.accruedUnpaid.count, s.accruedUnpaid.totalSen], [1, 103]);
});

test("a bill number is found on any live voucher, past the newest 500 too", needsSqlite, async () => {
  const rows = many(600, (n) => (n === 1 ? { bill_no: "INV 00-12, INV-0013" } : n === 2 ? { bill_no: "INV-0012", status: "VOID" } : n === 3 ? { bill_no: "XINV-0012" } : n === 4 ? { bill_no: "INV-0012", pv_kind: "AP" } : {}));
  const w = open({ ...rows, document_lifecycle: [settled(4, "VOID")] });
  const ask = async (qs) => (await read(w, `/payment-vouchers/with-bill?${qs}`)).data;
  const hit = [{ docNo: "INV 00-12", payee: "Alpha Test Supplies", ref: "HPV-T-0001" }];
  assert.deepEqual(await ask("no=inv0012"), hit, "a void voucher and a longer number are not matches");
  assert.deepEqual(await ask("no=nothing-here&no=INV-0012&payee=Alpha%20Test%20Supplies%20Sdn%20Bhd"), hit);
  assert.deepEqual(await ask("no=INV-0012&payee=Someone%20Else"), []);
  assert.deepEqual((await ask("no=INV-0013,INV-0012")).map((k) => k.docNo), ["INV 00-12", "INV-0013"]);
  assert.deepEqual(await ask("no=%25%25%25"), []);
  assert.deepEqual(await ask("no=12"), [], "two characters are no bill number");
});

test("600 receipts: old call unchanged, older page, search, status and counts", needsSqlite, async () => {
  const ns = Array.from({ length: 600 }, (_, i) => i + 1);
  const w = open({
    official_receipts: ns.map((n) => ({ id: `r${pad(n)}`, orNo: `HOR-T-${pad(n)}`, date: day(n), receivedFrom: n === 1 ? "Oldest Test Payer" : "Gamma Test", description: "test", payTo: n === 2 ? "310-0002" : "310-0001", totalSen: n, status: n === 3 ? "VOID" : "POSTED" })),
    official_receipt_lines: ns.map((n) => ({ id: `rl${pad(n)}`, receiptId: `r${pad(n)}`, accountCode: "900-0001", description: `line ${n}`, amountSen: n, lineOrder: 0 })),
    document_lifecycle: [
      { id: "d1", sourceType: "official_receipt", sourceId: "r0003", state: "VOID", orgId: "hookka" },
      { id: "d2", sourceType: "official_receipt", sourceId: "r0600", state: "DELETED", orgId: "hookka" },
    ],
    chart_of_accounts: ACCOUNTS,
  });
  const old = await read(w, "/official-receipts?x=1");
  assert.equal(old.cut, "500");
  assert.equal(old.nextCursor, undefined);
  const first = await read(w, "/official-receipts?paged=1");
  assert.equal(first.cut, null);
  assert.deepEqual(first.data, old.data);
  const older = await read(w, `/official-receipts?paged=1&before=${first.nextCursor}`);
  assert.equal(older.data.length, 99);
  assert.deepEqual(older.data.at(-1).lines.map((l) => l.description), ["line 1"]);
  assert.deepEqual((await read(w, "/official-receipts?paged=1&q=oldest")).data.map((r) => r.id), ["r0001"]);
  assert.deepEqual((await read(w, "/official-receipts?paged=1&q=second+till")).data.map((r) => r.id), ["r0002"]);
  assert.deepEqual((await read(w, "/official-receipts?paged=1&status=CANCELLED")).data.map((r) => r.id), ["r0003"]);
  assert.deepEqual((await read(w, "/official-receipts/counts")).data, { all: 599, byStatus: { CANCELLED: 1 } });
});

test("a failed older page or search is an error, not an empty answer", needsSqlite, async () => {
  const w = open({ payment_vouchers: [pv(1)], chart_of_accounts: ACCOUNTS });
  w.db.DB.prepare = () => { throw new Error("down"); };
  assert.equal((await w.ask("/payment-vouchers?paged=1&q=alpha")).status, 500);
  assert.equal((await w.ask("/payment-vouchers/summary")).status, 500);
  assert.equal((await w.ask("/payment-vouchers")).migrationMissing, true, "the old call answers as before");
});
