// ---------------------------------------------------------------------------
// A purchase return with no PI / GRN in the ERP (owner 2026-11-30: old POs and
// invoices are not in the ERP). Supplier picked, lines typed by hand with a
// cost > 0, the paper document no. kept in pi_no. Stock-out only, no Debit
// Note — like a GRN return (owner 2026-11-30: "no need PI, standard GR").
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { resolveManualReturnLines, issuePurchaseReturnDebitNote } = await load("src/api/lib/purchase-return-create.ts");
const flat = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\s+/g, " ");

// raw_materials of org-1 only; another org's code must not resolve.
function rmDb(rows) {
  return {
    prepare(sql) {
      return {
        bind: (...a) => ({
          async first() {
            if (/FROM raw_materials WHERE itemCode = \? AND orgId = \?/.test(sql)) {
              return rows.find((r) => r.itemCode === a[0] && r.orgId === a[1]) ?? null;
            }
            if (/FROM purchase_returns WHERE id = \?/.test(sql)) return rows.header ?? null;
            throw new Error("unexpected first(): " + sql);
          },
          async run() { return {}; },
        }),
        async run() { return {}; },
      };
    },
  };
}
const RM = [
  { itemCode: "FAB-01", description: "Grey fabric", orgId: "org-1" },
  { itemCode: "FOAM-9", description: "Other org foam", orgId: "org-2" },
];

test("hand-typed lines resolve to the material master and drop source-line ids", async () => {
  const r = await resolveManualReturnLines(rmDb(RM), "org-1", [
    { materialCode: " FAB-01 ", materialName: "typo", quantity: 3, unitCostSen: 1250, grnItemId: "7", purchaseInvoiceItemId: "x" },
  ]);
  assert.deepEqual(r, {
    items: [{ materialCode: "FAB-01", materialName: "Grey fabric", supplierSku: null, quantity: 3, unitCostSen: 1250, problem: "" }],
  });
});

test("a line with no material, an unknown / other-org material, or cost 0 is refused", async () => {
  const db = rmDb(RM);
  assert.match((await resolveManualReturnLines(db, "org-1", [{ materialCode: "", quantity: 1, unitCostSen: 100 }])).error, /needs a material/);
  assert.match((await resolveManualReturnLines(db, "org-1", [{ materialCode: "NOPE", quantity: 1, unitCostSen: 100 }])).error, /not in the material master/);
  assert.match((await resolveManualReturnLines(db, "org-1", [{ materialCode: "FOAM-9", quantity: 1, unitCostSen: 100 }])).error, /not in the material master/);
  assert.match((await resolveManualReturnLines(db, "org-1", [{ materialCode: "FAB-01", quantity: 1, unitCostSen: 0 }])).error, /unit cost/);
});

test("no Debit Note for a no-invoice return (stock only, like a GRN return)", async () => {
  const rows = [...RM];
  rows.header = { id: "pr-1", status: "STOCK_OUT", purchase_invoice_id: "", grn_id: "", debit_note_id: null };
  const r = await issuePurchaseReturnDebitNote(rmDb(rows), "pr-1", "org-1", "u-1");
  assert.equal(r.ok, false);
  assert.match(r.error, /no purchase invoice in the ERP/);
});

test("route: manual source needs a supplier of this org and runs the line check", () => {
  const f = flat("src/api/routes/purchase-returns.ts");
  assert.match(f, /const manual = !purchaseInvoiceId && !grnId && b\.manual === true;/);
  assert.match(f, /SELECT id, name FROM suppliers WHERE id = \? AND orgId = \?/);
  assert.match(f, /resolveManualReturnLines\(c\.var\.DB, getOrgId\(c\), items\)/);
  assert.match(f, /piNo: String\(b\.oldDocRef \?\? ""\)/);
});

test("page: source choice + supplier + old doc no. + hand-typed lines", () => {
  const f = flat("src/pages/purchase-returns/index.tsx");
  assert.match(f, /Not in ERP \(old invoice \/ PO\)/);
  assert.match(f, /manual \? \{ manual: true, supplierId, oldDocRef \}/);
  assert.match(f, /<MaterialPicker strictPick/);
});
