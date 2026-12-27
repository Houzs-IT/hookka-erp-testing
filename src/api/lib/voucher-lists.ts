// ---------------------------------------------------------------------------
// voucher-lists.ts — the payment voucher and official receipt lists: what is
// listed, what counts as cancelled, and the paged way to read them.
//
// A request with none of PAGE_PARAMS is the old call (the newest 500, no
// filter) and keeps its reply. The paged one is newest first by date, then
// number; both numbers are UNIQUE, so no row is skipped between two pages.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import { findDuplicate, normDocNo, type KnownDoc } from "../../lib/scan-account-learn";
import { encodeKeysetCursor, keysetPage } from "./keyset";
import { BAD_CURSOR, OLDER_PAGE, likeTest, readListAsk, searchSql, type ListAsk } from "./older-list";

// ---- payment vouchers ------------------------------------------------------
// An AP voucher's lifecycle lives on its settlement document (the supplier /
// other-party payment that carries paymentNo = pvNo) — that is what a void
// from the Supplier Payment page flips, so read it from there.
export const PV_FROM = `payment_vouchers
           LEFT JOIN document_lifecycle dl
             ON dl.sourceType = 'payment_voucher'
            AND dl.sourceId = payment_vouchers.id
           LEFT JOIN document_lifecycle sdl
             ON sdl.sourceType IN ('supplier_payment', 'other_party_payment')
            AND sdl.sourceId = payment_vouchers.pvNo
            AND payment_vouchers.pv_kind = 'AP'`;
export const PV_LISTED = `(dl.state IS NULL OR dl.state <> 'DELETED')
            AND (sdl.state IS NULL OR sdl.state <> 'DELETED')`;
const PV_STATE = "COALESCE(payment_vouchers.approval_state, 'APPROVED')";
// A posted AP voucher voided from its own page (Supplier Payment / Other
// Creditor Payments) must read VOID here too — one truth, two doors.
export const PV_AP_VOIDED = `(COALESCE(payment_vouchers.pv_kind, '') = 'AP' AND ${PV_STATE} = 'APPROVED'
            AND COALESCE(NULLIF(sdl.state, ''), 'ACTIVE') <> 'ACTIVE')`;
const PV_LIVE = `(payment_vouchers.status <> 'VOID' AND NOT ${PV_AP_VOIDED})`;
/** On the approval ladder, not posted yet. */
const PV_WAITING = `(${PV_LIVE} AND ${PV_STATE} <> 'APPROVED')`;
/** Posted as an accrual and not paid yet. */
const PV_ACCRUED_UNPAID = `(${PV_LIVE} AND ${PV_STATE} = 'APPROVED' AND payment_vouchers.accrued = 1
            AND COALESCE(payment_vouchers.settledAt, '') = '')`;
/** A posted supplier AP voucher with an advance not yet knocked off. One `?`: the company. */
const PV_ADVANCE_OPEN = `(${PV_LIVE} AND ${PV_STATE} = 'APPROVED' AND payment_vouchers.pv_kind = 'AP' AND payment_vouchers.advance_sen > 0
            AND (SELECT COALESCE(SUM(sp.amount_sen), 0) FROM supplier_payments sp
                  WHERE sp.org_id = ? AND sp.purchase_invoice_id IS NULL AND COALESCE(sp.method, '') = 'BANK_TRANSFER'
                    AND sp.payment_no = payment_vouchers.pvNo) > 0)`;

const PV_CHIPS: Record<string, string> = {
  DRAFT: `(${PV_LIVE} AND ${PV_STATE} = 'DRAFT')`,
  PREPARED: `(${PV_LIVE} AND ${PV_STATE} = 'PREPARED')`,
  CHECKED: `(${PV_LIVE} AND ${PV_STATE} = 'CHECKED')`,
  APPROVED: `(${PV_LIVE} AND ${PV_STATE} = 'APPROVED')`,
  CANCELLED: `(NOT ${PV_LIVE})`,
  ADVANCE_OPEN: PV_ADVANCE_OPEN,
};

const words = (columns: string[]) => columns.map((c) => `COALESCE(${c}, '')`).join(" || ' ' || ");
// What the search boxes of the lists read: number, payee, text, reference,
// bill numbers, the bank, a transfer's destination and the bills an AP
// payment settled.
const PV_SEARCH = [
  likeTest(words([
    "payment_vouchers.pvNo", "payment_vouchers.payee", "payment_vouchers.description", "payment_vouchers.reference", "payment_vouchers.bill_no",
    "payment_vouchers.payFrom", "payment_vouchers.accrualAccount", "CASE WHEN payment_vouchers.pv_kind = 'TRANSFER' THEN 'transfer to' ELSE '' END",
  ])),
  `EXISTS (SELECT 1 FROM chart_of_accounts k WHERE k.code = payment_vouchers.payFrom AND ${likeTest("k.name")})`,
  `(payment_vouchers.pv_kind = 'TRANSFER' AND EXISTS (SELECT 1 FROM payment_voucher_lines l JOIN chart_of_accounts k ON k.code = l.accountCode
      WHERE l.voucherId = payment_vouchers.id AND ${likeTest(words(["k.code", "k.name"]))}))`,
  `EXISTS (SELECT 1 FROM payment_voucher_allocs a
      LEFT JOIN purchase_invoices pi ON a.doc_kind = 'PI' AND pi.id = a.doc_id
      LEFT JOIN other_party_bills b ON a.doc_kind = 'AP' AND b.id = a.doc_id
      WHERE a.voucher_id = payment_vouchers.id AND ${likeTest(words(["a.doc_id", "pi.pi_no", "pi.supplier_invoice_no", "b.billNo", "b.referenceNo"]))})`,
];

// ---- official receipts -----------------------------------------------------
export const OR_FROM = `official_receipts
         LEFT JOIN document_lifecycle dl
           ON dl.sourceType = 'official_receipt'
          AND dl.sourceId = official_receipts.id`;
export const OR_LISTED = "(dl.state IS NULL OR dl.state <> 'DELETED')";
const OR_LIVE = "(official_receipts.status <> 'VOID' AND COALESCE(dl.state, 'ACTIVE') = 'ACTIVE')";
const OR_CHIPS: Record<string, string> = { ACTIVE: OR_LIVE, CANCELLED: `(NOT ${OR_LIVE})` };
const OR_SEARCH = [
  likeTest(words(["official_receipts.orNo", "official_receipts.receivedFrom", "official_receipts.description", "official_receipts.payTo"])),
  `EXISTS (SELECT 1 FROM chart_of_accounts k WHERE k.code = official_receipts.payTo AND ${likeTest("k.name")})`,
];

// ---- the paged request -----------------------------------------------------
const PAGE_PARAMS = ["paged", "before", "q", "from", "to", "status", "id", "no"];
const LISTS = {
  pv: { table: "payment_vouchers", no: "pvNo", listed: PV_LISTED, chips: PV_CHIPS, search: PV_SEARCH },
  or: { table: "official_receipts", no: "orNo", listed: OR_LISTED, chips: OR_CHIPS, search: OR_SEARCH },
} as const;
type ListKind = keyof typeof LISTS;

export type DocPage = {
  ask: ListAsk;
  /** WHERE … ORDER BY … LIMIT, with its binds. */
  sql: string;
  binds: unknown[];
  /** More than "the newest page": a failed read must not look like an empty answer. */
  narrowed: boolean;
};

/** null = the old call; `error` = a parameter this server cannot read. */
export function readDocPage(c: Context, kind: ListKind, orgId: string): DocPage | { error: string } | null {
  if (!PAGE_PARAMS.some((p) => c.req.query(p) !== undefined)) return null;
  const { table, no, listed, chips, search } = LISTS[kind];
  const ask = readListAsk(c);
  if (ask.badCursor) return { error: BAD_CURSOR.error };
  const clauses: string[] = [listed];
  const binds: unknown[] = [];
  for (const [param, op] of [["from", ">="], ["to", "<="]] as const) {
    const day = c.req.query(param);
    if (!day) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { error: `"${param}" must be a date like 2026-01-31` };
    clauses.push(`${table}.date ${op} ?`);
    binds.push(day);
  }
  const status = c.req.query("status");
  if (status) {
    const chip = Object.hasOwn(chips, status) ? chips[status] : null;
    if (!chip) return { error: `"status" must be one of ${Object.keys(chips).join(", ")}` };
    clauses.push(chip);
    if (chip.includes("?")) binds.push(orgId);
  }
  const id = c.req.query("id");
  if (id) {
    clauses.push(`${table}.id = ?`);
    binds.push(id);
  }
  // ?no= (repeated): the documents with these numbers.
  const nos = (c.req.queries("no") ?? []).filter(Boolean).slice(0, 100);
  if (nos.length) {
    clauses.push(`${table}.${no} IN (${nos.map(() => "?").join(",")})`);
    binds.push(...nos);
  }
  const found = searchSql(ask.words, search);
  clauses.push(...found.clauses);
  binds.push(...found.binds);
  const page = keysetPage(ask.cursor, OLDER_PAGE, { timeCol: `${table}.date`, idCol: `${table}.${no}` });
  return {
    ask,
    sql: `WHERE ${clauses.join(" AND ")}${page.where}${page.tail}`,
    binds: [...binds, ...page.params],
    narrowed: PAGE_PARAMS.some((p) => p !== "paged" && !!c.req.query(p)),
  };
}

/** The rows read (one more than a page) cut to the page, and where the next starts. */
export function cutDocPage<T>(rows: T[] | null | undefined, kind: ListKind): { items: T[]; nextCursor: string | null } {
  const all = rows ?? [];
  if (all.length <= OLDER_PAGE) return { items: all, nextCursor: null };
  const items = all.slice(0, OLDER_PAGE);
  const last = items[items.length - 1] as Record<string, unknown>;
  return { items, nextCursor: encodeKeysetCursor({ createdAt: String(last.date), id: String(col(last, kind === "pv" ? "pv_no" : "or_no")) }) };
}

// ---- counts and sums -------------------------------------------------------
type Row = Record<string, unknown>;
/** One value under either spelling of its column. */
const col = (r: Row | null | undefined, snake: string): unknown => r?.[snake] ?? r?.[snake.replace(/_(\w)/g, (_, l: string) => l.toUpperCase())];
const int = (v: unknown) => Math.round(Number(v) || 0);

/** The chips' figures over every voucher, and the numbers of the AP ones (the same payment is also in the supplier / creditor payment lists). */
export async function voucherCounts(db: D1Database, orgId: string) {
  const of = (test: string, name: string) => `SUM(CASE WHEN ${test} THEN 1 ELSE 0 END) AS ${name}`;
  const [n, ap] = await Promise.all([
    db.prepare(
      `SELECT COUNT(*) AS n_all, ${of(PV_CHIPS.DRAFT, "n_draft")}, ${of(PV_CHIPS.PREPARED, "n_prepared")}, ${of(PV_CHIPS.CHECKED, "n_checked")},
              ${of(PV_CHIPS.APPROVED, "n_approved")}, ${of(PV_CHIPS.CANCELLED, "n_cancelled")}, ${of(PV_ADVANCE_OPEN, "n_advance")}
         FROM ${PV_FROM} WHERE ${PV_LISTED}`,
    ).bind(orgId).first<Row>(),
    db.prepare(`SELECT payment_vouchers.pvNo FROM ${PV_FROM} WHERE ${PV_LISTED} AND payment_vouchers.pv_kind = 'AP'`).all<Row>(),
  ]);
  const at = (name: string) => int(col(n, name));
  return {
    all: at("n_all"),
    byStatus: {
      DRAFT: at("n_draft"), PREPARED: at("n_prepared"), CHECKED: at("n_checked"),
      APPROVED: at("n_approved"), CANCELLED: at("n_cancelled"), ADVANCE_OPEN: at("n_advance"),
    },
    apNos: (ap.results ?? []).map((r) => String(col(r, "pv_no"))),
  };
}

export async function receiptCounts(db: D1Database) {
  const n = await db.prepare(
    `SELECT COUNT(*) AS n_all, SUM(CASE WHEN ${OR_LIVE} THEN 0 ELSE 1 END) AS n_cancelled FROM ${OR_FROM} WHERE ${OR_LISTED}`,
  ).first<Row>();
  return { all: int(col(n, "n_all")), byStatus: { CANCELLED: int(col(n, "n_cancelled")) } };
}

const SHOWN = 12;

/** Self-check: vouchers waiting for approval and accrued ones not paid, over all vouchers. `staleBefore`: a waiting one dated earlier is old. */
export async function voucherSummary(db: D1Database, staleBefore: string) {
  const newest = (test: string) => db.prepare(
    `SELECT payment_vouchers.pvNo, payment_vouchers.date, payment_vouchers.payee, payment_vouchers.totalSen, payment_vouchers.approval_state
       FROM ${PV_FROM} WHERE ${PV_LISTED} AND ${test}
      ORDER BY payment_vouchers.date DESC, payment_vouchers.pvNo DESC LIMIT ${SHOWN}`,
  ).all<Row>();
  const [sums, waiting, accrued] = await Promise.all([
    db.prepare(
      `SELECT SUM(CASE WHEN ${PV_WAITING} THEN 1 ELSE 0 END) AS n_waiting,
              SUM(CASE WHEN ${PV_WAITING} THEN payment_vouchers.totalSen ELSE 0 END) AS waiting_sen,
              SUM(CASE WHEN ${PV_WAITING} AND payment_vouchers.date < ? THEN 1 ELSE 0 END) AS n_stale,
              SUM(CASE WHEN ${PV_ACCRUED_UNPAID} THEN 1 ELSE 0 END) AS n_accrued,
              SUM(CASE WHEN ${PV_ACCRUED_UNPAID} THEN payment_vouchers.totalSen ELSE 0 END) AS accrued_sen
         FROM ${PV_FROM} WHERE ${PV_LISTED}`,
    ).bind(staleBefore).first<Row>(),
    newest(PV_WAITING),
    newest(PV_ACCRUED_UNPAID),
  ]);
  const items = (rows: Row[] | undefined) => (rows ?? []).map((r) => ({
    pvNo: String(col(r, "pv_no") ?? ""), date: String(r.date ?? ""), payee: (r.payee ?? null) as string | null,
    totalSen: int(col(r, "total_sen")), approvalState: String(col(r, "approval_state") ?? "APPROVED"),
  }));
  const sum = (name: string) => int(col(sums, name));
  return {
    waiting: { count: sum("n_waiting"), totalSen: sum("waiting_sen"), stale: sum("n_stale"), items: items(waiting.results) },
    accruedUnpaid: { count: sum("n_accrued"), totalSen: sum("accrued_sen"), items: items(accrued.results) },
  };
}

// ---- is this bill already on a voucher? ------------------------------------
/**
 * The live vouchers holding one of these supplier bill numbers, over all of
 * them. `payee` narrows to that supplier. "Same number" and "same supplier"
 * are findDuplicate's rule, as on the pages.
 */
export async function vouchersWithBill(db: D1Database, billNos: string[], payee = ""): Promise<KnownDoc[]> {
  const wanted = [...new Set(billNos.flatMap((b) => b.split(/[,;]/)).map(normDocNo))].filter((n) => n.length >= 3 && n.length <= 60).slice(0, 40);
  if (wanted.length === 0) return [];
  // The number's letters and digits in order, whatever is written between them:
  // every match is among these, and findDuplicate decides.
  const near = wanted.map((n) => `%${[...n].join("%")}%`);
  const res = await db.prepare(
    `SELECT payment_vouchers.pvNo, payment_vouchers.payee, payment_vouchers.bill_no
       FROM ${PV_FROM} WHERE ${PV_LISTED} AND ${PV_LIVE} AND (${near.map(() => "UPPER(payment_vouchers.bill_no) LIKE ?").join(" OR ")})
      ORDER BY payment_vouchers.date DESC, payment_vouchers.pvNo DESC`,
  ).bind(...near).all<Row>();
  const held: KnownDoc[] = (res.results ?? []).flatMap((r) =>
    // Several receipts on one voucher keep their numbers comma-separated.
    String(col(r, "bill_no") ?? "").split(/[,;]/).map((no) => ({ docNo: no.trim(), payee: String(r.payee ?? ""), ref: String(col(r, "pv_no") ?? "") })));
  return held.filter((k) => wanted.some((n) => findDuplicate([k], n, payee)));
}
