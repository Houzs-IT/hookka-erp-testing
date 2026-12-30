// More doors where a column was read under a name the driver never returns, on real
// Postgres (made-up data): too many wrong passwords, a supplier debit note, a receipt line.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db } = wholeApp();
const { getSql } = await import("../../src/api/lib/db-pg.ts");
const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
const DB = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);

test("an account rests after too many wrong passwords, and opens again after a while or a good one", async () => {
  const g = await import("../../src/api/lib/login-guard.ts");
  const t0 = Date.parse("2026-12-30T01:00:00.000Z");
  for (let i = 0; i < g.LOGIN_FAIL_MAX - 1; i++) await g.recordLoginFailure(DB, "k1", t0 + i);
  assert.equal(await g.isLoginLocked(DB, "k1", t0 + 1000), false);
  await g.recordLoginFailure(DB, "k1", t0 + 500);
  assert.equal(await g.isLoginLocked(DB, "k1", t0 + 1000), true);
  assert.equal(await g.isLoginLocked(DB, "k2", t0 + 1000), false);
  assert.equal(await g.isLoginLocked(DB, "k1", t0 + g.LOGIN_FAIL_WINDOW_MS + 1000), false);
  await g.clearLoginFailures(DB, "k1");
  assert.equal(await g.isLoginLocked(DB, "k1", t0 + 1000), false);
});

test("a return of invoiced goods gives one supplier debit note, a second is refused", async () => {
  const { ensurePurchaseReturnTables, issuePurchaseReturnDebitNote } = await import("../../src/api/lib/purchase-return-create.ts");
  await ensurePurchaseReturnTables(DB);
  run("INSERT INTO suppliers (id, code, name, outstanding_sen) VALUES ('s1', 'S-1', 'Mill', 5000)");
  run("INSERT INTO purchase_returns (id, return_no, purchase_invoice_id, supplier_id, supplier_name, status, org_id) VALUES ('r1', 'PR-1', 'pi1', 's1', 'Mill', 'STOCK_OUT', 'hookka'), ('r2', 'PR-2', NULL, 's1', 'Mill', 'STOCK_OUT', 'hookka')");
  run("INSERT INTO purchase_return_items (id, purchase_return_id, material_code, material_name, line_total_sen) VALUES ('ri1', 'r1', 'FOAM-1', 'Foam one', 1200), ('ri2', 'r2', 'FOAM-1', 'Foam one', 900)");
  // The confirmed, posted invoice that charged for the goods: a note claims from nothing else (purchase-return-claim.ts).
  run("INSERT INTO purchase_invoices (id, pi_no, supplier_id, supplier_name, status, org_id) VALUES ('pi1', 'PI-1', 's1', 'Mill', 'CONFIRMED', 'hookka')");
  run("INSERT INTO purchase_invoice_items (id, pi_id, material_code, material_name, qty, line_total_sen) VALUES ('pii1', 'pi1', 'FOAM-1', 'Foam one', 2, 2400)");
  run("INSERT INTO ledger_journal_entries (id, source_type, source_id, leg_no, account_code, debit_sen, credit_sen, org_id) VALUES ('l1', 'purchase_invoice', 'pi1', 1, '704-0010', 2400, 0, 'hookka'), ('l2', 'purchase_invoice', 'pi1', 2, '400-0000', 0, 2400, 'hookka')");
  const first = await issuePurchaseReturnDebitNote(DB, "r1", "hookka", "u1");
  assert.deepEqual([first.ok, first.amountSen], [true, 1200], first.error);
  assert.equal((await issuePurchaseReturnDebitNote(DB, "r1", "hookka", "u1")).ok, false);
  assert.match((await issuePurchaseReturnDebitNote(DB, "r2", "hookka", "u1")).error, /no purchase invoice/);
  const note = await DB.prepare("SELECT supplier_id AS sup, supplier_name AS nam, amount_sen AS amt FROM supplier_debit_notes").all();
  assert.deepEqual(note.results.map((n) => [n.sup, n.nam, Number(n.amt)]), [["s1", "Mill", 1200]]);
  assert.equal(Number((await DB.prepare("SELECT outstandingSen AS o FROM suppliers WHERE id = 's1'").first()).o), 3800);
});

test("a receipt line with our own item code goes to that item, also when a supplier uses the code for another", async () => {
  const { resolveRmForGRNItem } = await import("../../src/api/routes/grn.ts");
  run("INSERT INTO raw_materials (id, item_code, description, item_group, base_uom) VALUES ('m1', 'FOAM-1', 'Foam one', 'FOAM', 'PCS'), ('m2', 'FOAM-2', 'Foam two', 'FOAM', 'PCS')");
  run("INSERT INTO supplier_material_bindings (id, supplier_id, material_code, material_name, supplier_sku) VALUES ('b1', 's1', 'FOAM-2', 'Foam two', 'FOAM-1'), ('b2', 's2', 'FOAM-2', 'Foam two', 'X-77')");
  assert.equal((await resolveRmForGRNItem(DB, "FOAM-1", "written differently")).itemCode, "FOAM-1");
  assert.equal((await resolveRmForGRNItem(DB, "X-77", "written differently")).itemCode, "FOAM-2");
});
