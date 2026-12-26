// Every document number the app hands out, with the real function that does it.
// Shared by monthly-number.test.mjs (SQLite) and pg/numbering.test.mjs (Postgres).
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const load = (p) => import(pathToFileURL(resolve(process.cwd(), `src/api/${p}`)).href);
const { mytYymm } = await import(pathToFileURL(resolve(process.cwd(), "src/lib/doc-number.ts")).href);
const svc = await load("lib/doc-number-service.ts");
export const now = new Date();
export const ym = mytYymm(now);
const month = `20${ym.slice(0, 2)}-${ym.slice(2)}`;
export const org = "org-test";
const self = (key) => (db) => svc.nextSelfNumber(db, key);

// [prefix, table, column, the real generator, digits]
export const GENERATORS = [
  ["DO", "delivery_orders", "doNo", (await load("routes/delivery-orders/_helpers.ts")).genNextDoNo],
  ["PO", "purchase_orders", "poNo", (await load("routes/purchase-orders.ts")).nextPoNoCandidate],
  ["GRN", "grns", "grnNumber", (await load("routes/grn.ts")).generateGrnNumber],
  ["ADJ", "stock_adjustments", "adjNo", (await load("routes/stock-adjustments.ts")).nextAdjNo],
  ["PL", "packing_lists", "packing_no", async (db) => (await load("routes/packing-lists.ts")).genNextPackingNo(db, org)],
  ["CPL", "cn_packing_lists", "packing_no", async (db) => (await load("lib/packing-list-shared.ts")).genNextPackingNo(db, "cn_packing_lists", "CPL", org)],
  ["CGN", "consignment_notes", "noteNumber", async (db) => (await load("lib/consignment-note-shared.ts")).nextConsignmentNoteNumber(db, now)],
  ["CO", "consignment_orders", "companyCOId", async (db) => (await load("routes/consignment-orders.ts")).nextCompanyCOId(db, now)],
  ["DR", "delivery_returns", "return_no", (await load("lib/delivery-return-create.ts")).nextReturnNo],
  ["PR", "purchase_returns", "return_no", (await load("lib/purchase-return-create.ts")).nextPurchaseReturnNo],
  ["SDN", "supplier_debit_notes", "note_number", (await load("lib/purchase-return-create.ts")).nextSupplierDnNo],
  ["WP", "worker_penalties", "penalty_no", async (db) => (await load("routes/worker-penalties.ts")).nextPenaltyNo({ var: { DB: db } })],
  ["SOH", "sales_orders", "companySOId", (await load("routes/production-orders/_helpers.ts")).nextSOHNumber],
  ["SO", "sales_orders", "companySOId", async (db) => (await load("lib/intercompany-mirror-create.ts")).nextMirrorCompanySOId(db, `${month}-05`)],
  ["PS", "payslips", "id", async (db) => (await load("routes/payslips.ts")).nextPayslipId(db, month)],
  ["SC", "service_cases", "caseNo", async (db) => (await load("routes/service-cases.ts")).nextCaseNo(db, now)],
  ["SVC", "service_orders", "serviceOrderNo", async (db) => (await load("routes/service-orders.ts")).nextServiceOrderNo(db, now)],
  ["QC", "qc_inspections", "inspectionNo", (await load("routes/qc-inspections.ts")).getNextQCNo],
  ["INV", "invoices", "invoiceNo", self("INV")],
  ["CN", "credit_notes", "noteNumber", self("CN")],
  ["DN", "debit_notes", "noteNumber", self("DN")],
  ["PI", "purchase_invoices", "piNo", self("PI")],
  ["PCN", "purchase_credit_notes", "noteNumber", self("PCN")],
  ["JE", "journal_entries", "entryNo", self("JE"), 4],
];
