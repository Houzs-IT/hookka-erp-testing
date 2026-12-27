// An invented set of books for the nightly ledger posting tests.
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { sqliteD1 } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
export const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);

const DDL = `
CREATE TABLE purchase_invoices (id TEXT PRIMARY KEY, orgId TEXT, piNo TEXT, supplierName TEXT, invoiceDate TEXT, amountSen INTEGER, status TEXT, is_opening INTEGER DEFAULT 0);
CREATE TABLE purchase_invoice_items (id TEXT PRIMARY KEY, pi_id TEXT, material_code TEXT, material_name TEXT, line_total_sen INTEGER, tax_sen INTEGER, line_type TEXT, created_at TEXT);
CREATE TABLE raw_materials (id TEXT PRIMARY KEY, itemCode TEXT, itemGroup TEXT);
CREATE TABLE kv_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE ledger_journal_entries (id TEXT PRIMARY KEY, sourceType TEXT, sourceId TEXT, legNo INTEGER, accountCode TEXT, debitSen INTEGER, creditSen INTEGER, description TEXT, prevHash TEXT, rowHash TEXT, actorUserId TEXT, orgId TEXT, hidden INTEGER DEFAULT 0, postedAt TEXT DEFAULT '2026-01-01T00:00:00.000Z');
CREATE UNIQUE INDEX idx_test_lje_once ON ledger_journal_entries (orgId, sourceType, sourceId, legNo);
CREATE TABLE invoices (id TEXT PRIMARY KEY, orgId TEXT, invoiceNo TEXT, status TEXT, invoice_date TEXT);
CREATE TABLE other_party_bills (id TEXT PRIMARY KEY, orgId TEXT, billNo TEXT, billDate TEXT, partyType TEXT, partyName TEXT, taxSen INTEGER);
CREATE TABLE other_party_bill_items (id TEXT PRIMARY KEY, billId TEXT, counterAccount TEXT, amountSen INTEGER, description TEXT, lineNo INTEGER);
CREATE TABLE document_lifecycle (id TEXT PRIMARY KEY, sourceType TEXT, sourceId TEXT, orgId TEXT, state TEXT);
`;

const ORG = "hookka";
const num = (i) => String(i).padStart(4, "0");

/**
 * `posted` purchase invoices, cancelled invoices and other-party bills that are
 * already right, plus `missing` of each that are not.
 */
export function world({ posted = 5, missing = 0 } = {}) {
  const rows = {
    purchase_invoices: [], purchase_invoice_items: [], ledger_journal_entries: [],
    invoices: [], other_party_bills: [], other_party_bill_items: [], document_lifecycle: [],
    raw_materials: [{ id: "rm1", itemCode: "TEST-FABRIC", itemGroup: "FABRIC" }],
    kv_config: [{ key: "coa_stock_map", value: JSON.stringify({ rm: { FABRIC: { purchase: "601-0000" } }, rmDefault: { purchase: "600-0000" } }) }],
  };
  let n = 0;
  const leg = (sourceType, sourceId, legNo, accountCode, debitSen, creditSen, over = {}) =>
    rows.ledger_journal_entries.push({ id: `seed-${num(++n)}`, sourceType, sourceId, legNo, accountCode, debitSen, creditSen, description: "seed", prevHash: "", rowHash: `seed-${n}`, orgId: ORG, hidden: 0, ...over });
  const pi = (id, status, over = {}) => {
    rows.purchase_invoices.push({ id, orgId: ORG, piNo: id.toUpperCase(), supplierName: "Test Supplier", invoiceDate: "2026-03-05", amountSen: 10600, status, is_opening: 0, ...over });
    rows.purchase_invoice_items.push({ id: `${id}-l1`, pi_id: id, material_code: "TEST-FABRIC", material_name: "Test fabric", line_total_sen: 10000, tax_sen: 600, line_type: "STOCKED", created_at: "2026-03-05" });
  };
  const bill = (id, over = {}) => {
    rows.other_party_bills.push({ id, orgId: ORG, billNo: id.toUpperCase(), billDate: "2026-03-07", partyType: "CREDITOR", partyName: "Test Party", taxSen: 0, ...over });
    rows.other_party_bill_items.push({ id: `${id}-l1`, billId: id, counterAccount: "900-0001", amountSen: 5000, description: "Test charge", lineNo: 1 });
  };
  const cancelled = (id) => {
    rows.invoices.push({ id, orgId: ORG, invoiceNo: id.toUpperCase(), status: "CANCELLED", invoice_date: "2026-03-06" });
    leg("invoice", id, 1, "300-0000", 7000, 0);
    leg("invoice", id, 2, "500-0000", 0, 7000);
  };

  for (let i = 1; i <= posted; i++) {
    pi(`pi-ok-${num(i)}`, "CONFIRMED");
    leg("purchase_invoice", `pi-ok-${num(i)}`, 1, "601-0000", 10600, 0);
    leg("purchase_invoice", `pi-ok-${num(i)}`, 2, "400-0000", 0, 10600);
    cancelled(`inv-ok-${num(i)}`);
    leg("invoice_void", `inv-ok-${num(i)}`, 1, "300-0000", 0, 7000);
    leg("invoice_void", `inv-ok-${num(i)}`, 2, "500-0000", 7000, 0);
    bill(`ob-ok-${num(i)}`);
    leg("other_party_bill", `OB-OK-${num(i)}`, 1, "900-0001", 5000, 0);
    leg("other_party_bill", `OB-OK-${num(i)}`, 2, "405-0000", 0, 5000);
  }
  for (let i = 1; i <= missing; i++) {
    pi(`pi-miss-${num(i)}`, "CONFIRMED", { invoiceDate: `2026-03-${String(10 + i).padStart(2, "0")}` });
    cancelled(`inv-miss-${num(i)}`);
    bill(`ob-miss-${num(i)}`);
  }
  // The ones that must be left alone.
  pi("pi-opening", "CONFIRMED", { is_opening: 1 });
  pi("pi-draft", "DRAFT");
  pi("pi-cancelled", "CANCELLED");
  pi("pi-hidden", "CONFIRMED");
  leg("purchase_invoice", "pi-hidden", 1, "601-0000", 10600, 0, { hidden: 1 });
  leg("purchase_invoice", "pi-hidden", 2, "400-0000", 0, 10600, { hidden: 1 });
  rows.invoices.push({ id: "inv-never-posted", orgId: ORG, invoiceNo: "INV-NEVER", status: "CANCELLED", invoice_date: "2026-03-06" });
  cancelled("inv-hidden");
  for (const l of rows.ledger_journal_entries) if (l.sourceId === "inv-hidden") l.hidden = 1;
  bill("ob-voided");
  rows.document_lifecycle.push({ id: "dl1", sourceType: "other_party_bill", sourceId: "OB-VOIDED", orgId: ORG, state: "VOID" });
  rows.other_party_bills.push({ id: "ob-empty", orgId: ORG, billNo: "OB-EMPTY", billDate: "2026-03-07", partyType: "CREDITOR", partyName: "Test Party", taxSen: 0 });

  const db = sqliteD1(DDL, rows);
  // Every question the code asks, counted.
  const asked = { count: 0 };
  // A batch takes the statements themselves, not the counting wrappers.
  const raw = new WeakMap();
  const wrap = (s) => {
    const p = new Proxy(s, {
      get(t, k) {
        if (k === "bind") return (...a) => wrap(t.bind(...a));
        if (k === "all" || k === "first") return (...a) => (asked.count++, t[k](...a));
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    raw.set(p, s);
    return p;
  };
  let turn = Promise.resolve();
  const DB = {
    ...db.DB,
    // SQLite has no advisory lock.
    prepare: (sql) => wrap(db.DB.prepare(!db.postgres && sql.includes("pg_advisory_xact_lock") ? "SELECT ?" : sql)),
    // One batch at a time and all or nothing, as the live adapter does it.
    batch: (list) => {
      const stmts = list.map((s) => raw.get(s) ?? s);
      if (db.postgres) return db.DB.batch(stmts);
      const run = turn.then(async () => {
        db.sqlite.exec("BEGIN");
        try {
          const out = await db.DB.batch(stmts);
          db.sqlite.exec("COMMIT");
          return out;
        } catch (e) {
          db.sqlite.exec("ROLLBACK");
          throw e;
        }
      });
      turn = run.catch(() => {});
      return run;
    },
  };
  /** The legs the code wrote (the seeded ones have ids of their own). */
  const written = () => db.all("SELECT * FROM ledger_journal_entries")
    .filter((r) => !String(r.id).startsWith("seed-"));
  return { DB, db, asked, written };
}
