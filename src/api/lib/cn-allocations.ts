// One credit note knocking off several invoices (owner 2026-12-07).
//
// A note that covers ONE invoice is stored exactly as before:
// credit_notes.invoice_id + total_amount, and no allocation rows. A note that
// covers SEVERAL has one credit_note_allocations row per invoice (its part of
// the total); credit_notes.invoice_id then holds the first invoice and
// invoice_number lists them all, for display.
//
// Everything that asks "how much credit is on THIS invoice" reads
// CN_PER_INVOICE_SQL instead of credit_notes: one row per (note, invoice),
// with the allocation's amount where there is one and the note's own invoice
// and total where there is not. Everything that asks "what notes did this
// customer get" (statement / ledger lines, GL) keeps reading credit_notes.

import { memoizeSelfApply, runSelfApply } from "./self-apply";
import type { CnPart } from "../../lib/cn-allocation-plan";

type Db = Parameters<typeof runSelfApply>[0];

let memo: Promise<void> | null = null;

export const CN_ALLOCATIONS_SQL = [
  `CREATE TABLE IF NOT EXISTS credit_note_allocations (
     id TEXT PRIMARY KEY,
     credit_note_id TEXT NOT NULL,
     invoice_id TEXT NOT NULL,
     invoice_no TEXT,
     amount_sen BIGINT NOT NULL,
     org_id TEXT,
     created_at TEXT
   )`,
  "CREATE INDEX IF NOT EXISTS idx_cn_alloc_note ON credit_note_allocations (credit_note_id)",
  "CREATE INDEX IF NOT EXISTS idx_cn_alloc_invoice ON credit_note_allocations (invoice_id)",
];

/** Awaited before any read or write of credit_note_allocations. */
export function ensureCnAllocations(db: Db): Promise<void> {
  return memoizeSelfApply(
    () => memo,
    (p) => { memo = p; },
    () => runSelfApply(db, "cn-allocations", CN_ALLOCATIONS_SQL),
  );
}

/** Credit notes, one row per invoice they credit. Use as
 *  `FROM ${CN_PER_INVOICE_SQL} credit_notes` — same column names as the
 *  table for the columns per-invoice readers use. */
export const CN_PER_INVOICE_SQL = `(SELECT cn.id, cn.noteNumber, cn.customerId, cn.date, cn.reason, cn.status, cn.orgId,
        COALESCE(cna.invoice_id, cn.invoiceId) AS invoiceId,
        COALESCE(cna.amount_sen, cn.totalAmount) AS totalAmount
   FROM credit_notes cn
   LEFT JOIN credit_note_allocations cna ON cna.credit_note_id = cn.id)`;

/** The invoices a note credits and how much on each. */
export async function loadCnParts(
  db: D1Database,
  note: { id: string; invoiceId: string | null; invoiceNumber?: string | null; totalAmount: number },
): Promise<CnPart[]> {
  await ensureCnAllocations(db);
  const rows =
    (
      await db
        .prepare("SELECT invoice_id, invoice_no, amount_sen FROM credit_note_allocations WHERE credit_note_id = ? ORDER BY created_at, id")
        .bind(note.id)
        .all<Record<string, unknown>>()
    ).results ?? [];
  if (rows.length) {
    return rows.map((r) => ({
      invoiceId: String(r.invoiceId ?? r.invoice_id ?? ""),
      invoiceNo: String(r.invoiceNo ?? r.invoice_no ?? ""),
      amountSen: Math.round(Number(r.amountSen ?? r.amount_sen) || 0),
    }));
  }
  if (!note.invoiceId) return [];
  return [{ invoiceId: note.invoiceId, invoiceNo: String(note.invoiceNumber ?? ""), amountSen: Number(note.totalAmount) || 0 }];
}

/** Allocation rows for every note in `ids`, by note id. */
export async function loadCnPartsByNote(db: D1Database, ids: readonly string[]): Promise<Map<string, CnPart[]>> {
  const out = new Map<string, CnPart[]>();
  if (!ids.length) return out;
  await ensureCnAllocations(db);
  const marks = ids.map(() => "?").join(",");
  const rows =
    (
      await db
        .prepare(`SELECT credit_note_id, invoice_id, invoice_no, amount_sen FROM credit_note_allocations WHERE credit_note_id IN (${marks}) ORDER BY created_at, id`)
        .bind(...ids)
        .all<Record<string, unknown>>()
    ).results ?? [];
  for (const r of rows) {
    const k = String(r.creditNoteId ?? r.credit_note_id ?? "");
    const list = out.get(k) ?? [];
    list.push({
      invoiceId: String(r.invoiceId ?? r.invoice_id ?? ""),
      invoiceNo: String(r.invoiceNo ?? r.invoice_no ?? ""),
      amountSen: Math.round(Number(r.amountSen ?? r.amount_sen) || 0),
    });
    out.set(k, list);
  }
  return out;
}

/** Replace a note's allocation rows. One part = no rows (the plain shape). */
export function cnAllocationStatements(
  db: D1Database,
  noteId: string,
  parts: readonly CnPart[],
  orgId: string,
  nowIso: string,
): D1PreparedStatement[] {
  const stmts = [db.prepare("DELETE FROM credit_note_allocations WHERE credit_note_id = ?").bind(noteId)];
  if (parts.length > 1) {
    parts.forEach((p, i) => {
      stmts.push(
        db
          .prepare(
            "INSERT INTO credit_note_allocations (id, credit_note_id, invoice_id, invoice_no, amount_sen, org_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(`cna-${crypto.randomUUID().slice(0, 12)}`, noteId, p.invoiceId, p.invoiceNo, p.amountSen, orgId, `${nowIso}#${String(i).padStart(3, "0")}`),
      );
    });
  }
  return stmts;
}

/**
 * Per-invoice rows (from CN_PER_INVOICE_SQL) folded back to one row per note,
 * for places that list a note once (statement / ledger lines).
 */
export function foldCnRowsByNote<T extends { noteNumber: string; totalAmount: number }>(rows: T[]): T[] {
  const out = new Map<string, T>();
  for (const r of rows) {
    const prev = out.get(r.noteNumber);
    if (prev) out.set(r.noteNumber, { ...prev, totalAmount: (Number(prev.totalAmount) || 0) + (Number(r.totalAmount) || 0) });
    else out.set(r.noteNumber, { ...r, totalAmount: Number(r.totalAmount) || 0 });
  }
  return [...out.values()];
}
