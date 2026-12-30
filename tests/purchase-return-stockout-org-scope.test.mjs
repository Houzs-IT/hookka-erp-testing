// ---------------------------------------------------------------------------
// BUG-2026-11-30-691: confirming a purchase return in one org must move only
// that org's raw-material stock, even when another org has the same item code
// (raw_materials.itemCode is not unique: raw-materials.ts drops the index).
// Runs the real applyPurchaseReturnStockOut against a small in-memory book.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { applyPurchaseReturnStockOut } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/purchase-return-create.ts")).href
);

const norm = (s) => s.replace(/\s+/g, " ").trim();

function book() {
  return {
    // Org B's row comes first, so an unscoped LIMIT 1 lookup would pick it.
    rms: [
      { id: "rm-b", itemCode: "FOAM", orgId: "org-b", balanceQty: 50 },
      { id: "rm-a", itemCode: "FOAM", orgId: "org-a", balanceQty: 50 },
    ],
    batches: [
      { id: "bt-b", rmId: "rm-b", remainingQty: 50, unitCostSen: 100 },
      { id: "bt-a", rmId: "rm-a", remainingQty: 50, unitCostSen: 100 },
    ],
    ledger: [],
  };
}

function fakeDb(b) {
  const first = (q, a) => {
    if (/^SELECT id, status, return_no AS "returnNo" FROM purchase_returns WHERE id = \?/.test(q)) return { id: a[0], status: "OPEN" };
    if (/^SELECT id, baseUOM AS "baseUOM" FROM raw_materials WHERE itemCode = \?/.test(q)) {
      const scoped = / AND orgId = \?/.test(q);
      return b.rms.find((r) => r.itemCode === a[0] && (!scoped || r.orgId === a[1])) ?? null;
    }
    throw new Error("unexpected first(): " + q);
  };
  const all = (q, a) => {
    if (/^SELECT \* FROM purchase_return_items WHERE purchase_return_id = \?$/.test(q)) {
      return { results: [{ material_code: "FOAM", quantity: 20, unit_cost_sen: 100 }] };
    }
    if (/^SELECT id, remainingQty, unitCostSen FROM rm_batches WHERE rmId = \?/.test(q)) {
      return { results: b.batches.filter((x) => x.rmId === a[0] && x.remainingQty > 0) };
    }
    if (/FROM purchase_invoice_items pii/.test(q)) return { results: [] }; // not returned from an invoice
    throw new Error("unexpected all(): " + q);
  };
  const exec = (q, a) => {
    if (/^UPDATE raw_materials SET balanceQty = balanceQty - \? WHERE id = \?$/.test(q)) {
      b.rms.find((r) => r.id === a[1]).balanceQty -= a[0];
    } else if (/^UPDATE rm_batches SET remainingQty = remainingQty - \? WHERE id = \?$/.test(q)) {
      b.batches.find((x) => x.id === a[1]).remainingQty -= a[0];
    } else if (/^INSERT INTO cost_ledger /.test(q)) {
      b.ledger.push({ itemId: a[2], qty: a[4] });
    } else if (!/^(CREATE|ALTER|UPDATE purchase_returns SET status)/.test(q)) {
      throw new Error("unexpected write: " + q);
    }
    return { success: true, meta: { changes: 1 } };
  };
  return {
    prepare(sql) {
      const q = norm(sql);
      return {
        run: async () => exec(q, []),
        bind: (...a) => ({ q, a, run: async () => exec(q, a), first: async () => first(q, a), all: async () => all(q, a) }),
      };
    },
    batch: async (stmts) => stmts.map((s) => exec(s.q, s.a)),
  };
}

test("stock-out moves only the confirming org's stock when two orgs share an item code", async () => {
  const b = book();
  const res = await applyPurchaseReturnStockOut(fakeDb(b), "pr-1", "org-a");
  assert.deepEqual(res, { ok: true, reversedItems: 1 });
  assert.equal(b.rms.find((r) => r.id === "rm-a").balanceQty, 30);
  assert.equal(b.batches.find((x) => x.id === "bt-a").remainingQty, 30);
  assert.equal(b.rms.find((r) => r.id === "rm-b").balanceQty, 50, "other org's balance untouched");
  assert.equal(b.batches.find((x) => x.id === "bt-b").remainingQty, 50, "other org's batch untouched");
  assert.deepEqual(b.ledger, [{ itemId: "rm-a", qty: 20 }]);
});

test("stock-out skips a material the confirming org does not have", async () => {
  const b = book();
  b.rms = b.rms.filter((r) => r.orgId === "org-b");
  const res = await applyPurchaseReturnStockOut(fakeDb(b), "pr-1", "org-a");
  assert.equal(res.reversedItems, 0);
  assert.match(res.stockNote, /"FOAM": FOAM is not in the raw material list/);
  assert.equal(b.rms[0].balanceQty, 50);
  assert.deepEqual(b.ledger, []);
});
