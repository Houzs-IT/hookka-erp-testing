// ---------------------------------------------------------------------------
// pi-save-guard.ts — a save of a purchase invoice only goes through on the invoice it was worked out from.
//
// Edit, confirm, mark paid, cancel, restore and delete all read the invoice, work out ledger entries from what they
// read, and then save. Two of them in the same moment both read the old invoice, and both used to go through: paid
// twice, or cancelled and brought back by an edit. These statements go FIRST in the save. The second save waits for
// the first, then finds the invoice changed and is refused as a whole.
// ---------------------------------------------------------------------------
type Row = Record<string, unknown>;

const CHANGED = "PI_CHANGED_MEANWHILE";
export const isInvoiceChanged = (e: unknown): boolean => String(e instanceof Error ? e.message : e).includes(CHANGED);
export const INVOICE_CHANGED =
  "This invoice was changed a moment ago, by someone else or by a second click, so nothing was saved. Reload the page and check it before you try again.";

/** For a refusal worked out from a second read: was it only because the invoice changed since the first? */
export async function invoiceHasChanged(db: D1Database, seen: object): Promise<boolean> {
  try {
    await invoiceUnchangedStatements(db, seen)[1].all();
    return false;
  } catch (e) {
    if (isInvoiceChanged(e)) return true;
    throw e;
  }
}

/** Put FIRST in the batch. `seen`: the invoice row (SELECT *) everything in the batch was worked out from. */
export function invoiceUnchangedStatements(db: D1Database, seen: object): D1PreparedStatement[] {
  const row = seen as Row;
  const id = String(row.id);
  // A supplier payment moves the paid amount without touching updated_at.
  const paid = row.paidAmountSen ?? row.paid_amount_sen;
  return [
    db.prepare("SELECT id FROM purchase_invoices WHERE id = ? FOR UPDATE").bind(id),
    db
      .prepare(
        `SELECT CAST('${CHANGED} ' || COUNT(*) AS INTEGER) AS "n" FROM purchase_invoices
          WHERE id = ? AND status = ? AND amountSen = ? AND COALESCE(updated_at, '') = ?${paid === undefined ? "" : " AND COALESCE(paid_amount_sen, 0) = ?"}
         HAVING COUNT(*) = 0`,
      )
      .bind(
        id,
        String(row.status ?? ""),
        Number(row.amountSen ?? row.amount_sen) || 0,
        String(row.updated_at ?? row.updatedAt ?? ""),
        ...(paid === undefined ? [] : [Number(paid) || 0]),
      ),
  ];
}
