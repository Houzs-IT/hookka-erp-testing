// The database adapter hands purchase_returns columns back camelCased. The debit note read them in snake_case, so
// every return raised from an invoice was refused as having no invoice.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { issuePurchaseReturnDebitNote } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/purchase-return-create.ts")).href);

// The invoice billed 10 at 1000 sen under an account of its own; the return sends 4 of them back.
const LEGS = [
  { accountCode: "704-0020", debitSen: 10000, creditSen: 0, orgId: "hookka" },
  { accountCode: "400-0000", debitSen: 0, creditSen: 10000, orgId: "hookka" },
];
function rows(sql, legs = LEGS) {
  if (/FROM purchase_return_items/.test(sql)) return /DN_ISSUED/.test(sql) ? [] : [{ materialCode: "FOAM-1", materialName: "Foam", grnItemId: "7", quantity: 4, lineTotalSen: 4000 }];
  if (/FROM purchase_invoice_items WHERE pi_id = /.test(sql)) return [{ materialCode: "FOAM-1", materialName: "Foam", grnItemId: "7", qty: 10, lineTotalSen: 10000, lineType: "STOCKED" }];
  if (/FROM purchase_invoices/.test(sql)) return [{ id: "PI-1", piNo: "PI-TEST-1", status: "CONFIRMED", supplierId: "sup-1" }];
  if (/FROM ledger_journal_entries/.test(sql) && /accountCode, debitSen, creditSen/.test(sql)) return legs;
  return [];
}

function db(header) {
  const batched = [];
  return {
    batched,
    prepare: (sql) => {
      const stmt = (args) => ({
        sql,
        args,
        async first() {
          if (/^SELECT \* FROM purchase_returns/.test(sql)) return header;
          if (/FROM suppliers/.test(sql)) return { id: "sup-1" };
          return null;
        },
        async all() {
          return { results: rows(sql) };
        },
        async run() {
          return {};
        },
      });
      return { ...stmt([]), bind: (...args) => stmt(args) };
    },
    async batch(stmts) {
      batched.push(...stmts);
      return stmts.map(() => ({ results: [], meta: {} }));
    },
  };
}
const header = { id: "pr-1", status: "STOCK_OUT", purchaseInvoiceId: "PI-1", supplierId: "sup-1", supplierName: "Foam Co", grnId: "", debitNoteId: null };

test("a return from an invoice raises its debit note and lowers what the supplier is owed", async () => {
  const d = db(header);
  const res = await issuePurchaseReturnDebitNote(d, "pr-1", "hookka", "u1");
  assert.equal(res.ok, true, res.error);
  assert.equal(res.amountSen, 4000);
  assert.deepEqual(d.batched.find((s) => /UPDATE suppliers SET outstandingSen/.test(s.sql)).args, [4000, "sup-1"]);
  const note = d.batched.find((s) => /INSERT INTO supplier_debit_notes/.test(s.sql)).args;
  assert.deepEqual(note.slice(3, 7), ["sup-1", "Foam Co", "PI-1", 4000]);
  // The journal reverses the invoice's own accounts, both legs the same amount.
  const legs = d.batched.filter((s) => /INSERT INTO ledger_journal_entries/.test(s.sql)).flatMap((s) => s.args);
  assert.deepEqual(legs.filter((v) => v === "400-0000" || v === "704-0020" || v === 4000), ["400-0000", 4000, "704-0020", 4000]);
});

test("a second debit note is refused", async () => {
  const res = await issuePurchaseReturnDebitNote(db({ ...header, debitNoteId: "sdn-1" }), "pr-1", "hookka", "u1");
  assert.match(res.error, /already issued/);
});

test("a return off a goods receipt still has no debit note to issue", async () => {
  const res = await issuePurchaseReturnDebitNote(db({ ...header, purchaseInvoiceId: "", grnId: "grn-1" }), "pr-1", "hookka", "u1");
  assert.match(res.error, /from a Goods Receipt/);
});
