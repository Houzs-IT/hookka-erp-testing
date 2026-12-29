// The database adapter hands purchase_returns columns back camelCased. The debit note read them in snake_case, so
// every return raised from an invoice was refused as having no invoice.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { issuePurchaseReturnDebitNote } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/purchase-return-create.ts")).href);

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
          if (/SUM\(line_total_sen\)/.test(sql)) return { total: 4000 };
          return null;
        },
        async all() {
          return { results: [] };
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
});

test("a second debit note is refused", async () => {
  const res = await issuePurchaseReturnDebitNote(db({ ...header, debitNoteId: "sdn-1" }), "pr-1", "hookka", "u1");
  assert.match(res.error, /already issued/);
});

test("a return off a goods receipt still has no debit note to issue", async () => {
  const res = await issuePurchaseReturnDebitNote(db({ ...header, purchaseInvoiceId: "", grnId: "grn-1" }), "pr-1", "hookka", "u1");
  assert.match(res.error, /from a Goods Receipt/);
});
