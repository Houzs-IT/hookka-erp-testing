// ---------------------------------------------------------------------------
// wip-reset — set every `wip_items` balance to what the job cards justify.
//
// Owner 2026-12-23: after the physical count is back-filled into the job cards,
// the WIP inventory must tally. The old balances cannot: a settle bug (fixed
// 2026-09-06, tests/wip-settle-once.test.mjs) and Foam Cutting taking Webbing
// stock (BUG-2026-12-23-846) left them wrong for good, because nothing ever
// re-derives them. `reconcileWip` says what each should be; this applies it.
//
// The change is written as a DIFFERENCE, never as an absolute figure: a scan
// landing between the read and the write moves the same row by its own amount,
// and both survive.
// ---------------------------------------------------------------------------
import type { WipReconcileResult } from "./wip-expected";

/** `wip_items.type` for a job card's wipType. The cascade writes it, and so
 *  does a row the reset has to create. */
export function wipItemType(wipType: string | null | undefined): string {
  const t = (wipType || "").toUpperCase();
  if (t === "HEADBOARD") return "HB";
  if (t === "SOFA_BASE") return "BASE";
  if (t === "SOFA_CUSHION") return "CUSHION";
  if (t === "SOFA_ARMREST") return "ARMREST";
  return t || "WIP";
}

export type StoredWipRow = { id: string; code: string; stockQty: number };
export type WipResetUpdate = { id: string; code: string; before: number; delta: number };
export type WipResetInsert = { code: string; qty: number };

/**
 * One change per disagreeing code. Two stored rows that trim to one code are
 * one balance, so the whole difference goes on the first of them. A code the
 * job cards justify but the ledger has no row for is an insert.
 */
export function planWipReset(
  result: WipReconcileResult,
  stored: StoredWipRow[],
): { updates: WipResetUpdate[]; inserts: WipResetInsert[] } {
  const firstRow = new Map<string, StoredWipRow>();
  for (const s of stored) {
    const code = (s.code || "").trim();
    if (code && !firstRow.has(code)) firstRow.set(code, s);
  }
  const updates: WipResetUpdate[] = [];
  const inserts: WipResetInsert[] = [];
  for (const r of result.rows) {
    const row = firstRow.get(r.code);
    if (row) updates.push({ id: row.id, code: r.code, before: row.stockQty, delta: -r.diff });
    else inserts.push({ code: r.code, qty: r.expectedQty });
  }
  return { updates, inserts };
}
