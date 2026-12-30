// ---------------------------------------------------------------------------
// purchase-return-claim.ts — what a supplier debit note may claim back, and from which invoice.
//
// A debit note takes money off what we owe, so it may only claim what a live (confirmed) invoice charged for the
// same goods: not more units, not a higher price, and never from a cancelled or draft invoice. When the invoice a
// return came from was cancelled and the goods were billed again, the note belongs to the new invoice, and only
// when there is no doubt which one that is. Otherwise it is refused and the return keeps its place.
// ---------------------------------------------------------------------------
import { roundQty } from "../../lib/convert-chain";
import { AP_CONTROL } from "../../lib/pi-posting";
import { isPiLive } from "../../lib/purchase-edit-rules";
import type { SupabaseAdapter } from "./supabase-compat";

type Row = Record<string, unknown>;
/**
 * Some goods: on an invoice line, or on a return line. `piItemId` is that invoice line's id, or the one the return
 * names. `sen` is what was charged or is claimed for all of them.
 */
export type Goods = { piItemId: string; grnItemId: string; material: string; name: string; qty: number; sen: number };

export const roundReturnQty = roundQty;

/** One transaction where the database has them; the stand-ins of the unit tests run it as it is. */
export function inOneTransaction<T>(db: D1Database, work: (tx: D1Database) => Promise<T>): Promise<T> {
  const real = db as D1Database & Partial<Pick<SupabaseAdapter, "transaction">>;
  return real.transaction ? real.transaction((tx) => work(tx as unknown as D1Database)) : work(db);
}

const text = (r: Row, snake: string, camel: string): string => String(r[snake] ?? r[camel] ?? "").trim();
const materialKey = (code: unknown, name: unknown): string => (String(code ?? "").trim() || String(name ?? "").trim()).toUpperCase();
const marks = (list: unknown[]): string => list.map(() => "?").join(", ");

export function returnedGoods(it: { purchaseInvoiceItemId?: string | null; grnItemId?: string | null; materialCode?: string | null; materialName?: string; quantity?: number; unitCostSen?: number }): Goods {
  const qty = roundReturnQty(it.quantity);
  return {
    piItemId: String(it.purchaseInvoiceItemId ?? "").trim(),
    grnItemId: String(it.grnItemId ?? "").trim(),
    material: materialKey(it.materialCode, it.materialName),
    name: it.materialName || it.materialCode || "line",
    qty,
    sen: Math.round(qty * (Number(it.unitCostSen) || 0)),
  };
}

export function returnRowGoods(r: Row): Goods {
  return {
    ...returnedGoods({
      purchaseInvoiceItemId: text(r, "purchase_invoice_item_id", "purchaseInvoiceItemId"),
      grnItemId: text(r, "grn_item_id", "grnItemId"),
      materialCode: text(r, "material_code", "materialCode"),
      materialName: text(r, "material_name", "materialName"),
      quantity: Number(r.quantity),
    }),
    sen: Number(r.line_total_sen ?? r.lineTotalSen) || 0,
  };
}

/** The goods an invoice charges for, with their own tax. */
export function chargedGoods(rows: Row[]): Goods[] {
  return rows
    .filter((r) => (text(r, "line_type", "lineType") || "STOCKED") === "STOCKED" || text(r, "material_code", "materialCode"))
    .map((r) => ({
      piItemId: String(r.id ?? ""),
      grnItemId: text(r, "grn_item_id", "grnItemId"),
      material: materialKey(r.material_code ?? r.materialCode, r.material_name ?? r.materialName),
      name: text(r, "material_name", "materialName") || "line",
      qty: roundReturnQty(r.qty),
      sen: (Number(r.line_total_sen ?? r.lineTotalSen) || 0) + (Number(r.tax_sen ?? r.taxSen) || 0),
    }));
}

export async function loadChargedGoods(db: D1Database, piId: string): Promise<Goods[]> {
  const res = await db.prepare("SELECT * FROM purchase_invoice_items WHERE pi_id = ?").bind(piId).all<Row>();
  return chargedGoods(res.results ?? []);
}

/** Goods of the returns raised from an invoice; `issuedOnly`: those whose debit note is out. */
export async function loadReturnedGoods(db: D1Database, piId: string, issuedOnly: boolean): Promise<Goods[]> {
  const res = await db
    .prepare(
      `SELECT * FROM purchase_return_items WHERE purchase_return_id IN
         (SELECT id FROM purchase_returns WHERE purchase_invoice_id = ?${issuedOnly ? " AND status = 'DN_ISSUED'" : ""})`,
    )
    .bind(piId)
    .all<Row>();
  return (res.results ?? []).map(returnRowGoods);
}

const rm = (sen: number): string => `RM ${(sen / 100).toFixed(2)}`;
const total = <K extends "qty" | "sen">(list: Array<Record<K, number>>, what: K): number => roundReturnQty(list.reduce((n, g) => n + g[what], 0));

/** The invoice lines some goods can be on: those of their receipt line, or, when it names none of it, of their material. */
function linesFor(g: Goods, charged: Goods[]): Goods[] {
  const byReceipt = g.grnItemId ? charged.filter((c) => c.grnItemId === g.grnItemId) : [];
  return byReceipt.length > 0 ? byReceipt : charged.filter((c) => c.material === g.material);
}

/** `lines` with every other line of the same material or receipt line: goods that name no receipt line are on one of them. */
function poolOf(lines: Goods[], charged: Goods[]): Goods[] {
  const more = charged.filter((c) => lines.some((l) => l.material === c.material || (l.grnItemId !== "" && l.grnItemId === c.grnItemId)));
  return more.length > lines.length ? poolOf(more, charged) : lines;
}

/** The most `qty` units of these lines can have cost, dearest first. */
function dearest(lines: Goods[], qty: number): number {
  let left = qty;
  let sen = 0;
  for (const l of lines.filter((x) => x.qty > 0).sort((a, b) => b.sen / b.qty - a.sen / a.qty)) {
    const take = Math.min(left, l.qty);
    sen += (l.sen / l.qty) * take;
    left -= take;
  }
  return sen;
}

/**
 * Checks the goods to claim (`want`) against what the invoice charged, on top of goods claimed before.
 *
 * A return line that names an invoice line claims that line's own price: one receipt line can be billed at two prices,
 * or with free units. An edit or a new invoice gives the lines new ids; then, and for all claims together, the total
 * may not pass what the dearest of those units cost. Units and total are held per receipt line, and per material across
 * receipt lines, so goods claimed before without naming a receipt line count as well.
 *
 * A unit cost is typed in whole sen, so up to half a sen per unit above the invoice's own price is rounding: the
 * claim is then the invoice's figure. Anything above that is refused.
 */
export function claimAgainst(want: Goods[], before: Goods[], charged: Goods[]): { error: string } | { amountSen: number } {
  let amountSen = 0;
  const done: Array<{ goods: Goods; sen: number }> = [];
  for (const g of want) {
    const lines = linesFor(g, charged);
    if (!(total(lines, "qty") > 0)) return { error: `"${g.name}" is not on this invoice, so there is nothing to claim back for it.` };
    const own = charged.find((c) => c.piItemId !== "" && c.piItemId === g.piItemId && c.qty > 0);
    // What the goods may cost, and how much of a higher claim is only the rounding of typed costs.
    const caps = own ? [{ sen: (own.sen / own.qty) * g.qty, rounding: g.qty / 2 + 1 }] : [];
    for (const group of [lines, poolOf(lines, charged)]) {
      const inGroup = (o: Goods): boolean => {
        const on = linesFor(o, charged);
        return on.length > 0 && on.every((l) => group.includes(l));
      };
      const billedQty = total(group, "qty");
      const earlier = before.filter(inGroup);
      const already = total(earlier, "qty");
      const qty = total(want.filter(inGroup), "qty");
      if (roundReturnQty(already + qty) > billedQty) {
        return { error: `Line "${g.name}": returning ${qty} would exceed what was invoiced (${billedQty}, already returned ${already}).` };
      }
      // An earlier claim never took more than the invoice's figure, whatever its typed cost rounds to.
      const taken = Math.min(total(earlier, "sen"), Math.round(dearest(group, already)));
      const now = done.filter((d) => inGroup(d.goods));
      const units = already + total(now.map((d) => d.goods), "qty") + g.qty;
      caps.push(
        { sen: dearest(group, g.qty), rounding: g.qty / 2 + 1 },
        { sen: Math.max(0, dearest(group, units) - taken - total(now, "sen")), rounding: units / 2 + earlier.length + now.length + 1 },
      );
    }
    const limit = Math.min(...caps.map((c) => c.sen));
    if (caps.some((c) => g.sen > c.sen + c.rounding)) {
      return { error: `Line "${g.name}": the return claims ${rm(g.sen)}, but the invoice charged ${rm(limit)} for these goods. A debit note can't claim more than was charged.` };
    }
    const sen = Math.min(g.sen, Math.round(limit));
    done.push({ goods: g, sen });
    amountSen += sen;
  }
  return { amountSen };
}

type Invoice = { id: string; piNo: string; status: string; supplierId: string };

/** Locks the invoices until the transaction ends, then reads them: a cancel or an edit waits, or is seen here. */
export async function lockInvoices(db: D1Database, ids: string[]): Promise<Invoice[]> {
  const res = await db
    .prepare(`SELECT id, piNo, status, supplierId FROM purchase_invoices WHERE id IN (${marks(ids)}) ORDER BY id FOR UPDATE`)
    .bind(...ids)
    .all<Row>();
  return (res.results ?? []).map((r) => ({
    id: String(r.id),
    piNo: text(r, "pi_no", "piNo") || String(r.id),
    status: String(r.status ?? ""),
    supplierId: text(r, "supplier_id", "supplierId"),
  }));
}

/** The live invoice a return's debit note works against: its own, or the one that replaced it. */
export async function invoiceToClaimFrom(
  db: D1Database,
  piId: string,
  supplierId: string,
  want: Goods[],
): Promise<{ error: string } | { invoice: Invoice }> {
  const receiptLines = [...new Set(want.map((g) => g.grnItemId).filter(Boolean))];
  const others = receiptLines.length
    ? ((
        await db
          .prepare(`SELECT DISTINCT pi_id FROM purchase_invoice_items WHERE pi_id <> ? AND grn_item_id IN (${marks(receiptLines)})`)
          .bind(piId, ...receiptLines)
          .all<Row>()
      ).results ?? []).map((r) => text(r, "pi_id", "piId"))
    : [];
  const locked = await lockInvoices(db, [piId, ...others]);
  const own = locked.find((i) => i.id === piId);
  if (!own) return { error: "The invoice this return was raised from is no longer in the ERP, so there is nothing to claim back." };
  if (isPiLive(own.status)) return { invoice: own };
  if (own.status !== "CANCELLED") return { error: `Invoice ${own.piNo} is not confirmed yet. Confirm it first, then issue the debit note.` };

  const later = "The return stays as it is, so its debit note can be issued later.";
  const cancelled = `Invoice ${own.piNo} is cancelled`;
  const again = locked.filter((i) => i.id !== piId && i.status !== "CANCELLED");
  const live = again.filter((i) => isPiLive(i.status));
  if (live.length === 0) {
    return again.length
      ? { error: `${cancelled} and the goods are billed again on ${again[0].piNo}, which is not confirmed yet. Confirm ${again[0].piNo} first, then issue the debit note.` }
      : { error: `${cancelled}, so there is nothing to claim back. If the supplier bills these goods again, confirm that invoice first, then issue the debit note.` };
  }
  if (live.length > 1) {
    return { error: `${cancelled} and the goods are billed again on several invoices (${live.map((i) => i.piNo).join(", ")}), so it is not certain which one to claim from. ${later}` };
  }
  const invoice = live[0];
  if (invoice.supplierId !== supplierId) return { error: `${cancelled} and the goods are billed again on ${invoice.piNo}, which is from another supplier. ${later}` };
  if (want.some((g) => !g.grnItemId)) return { error: `${cancelled} and some of the returned goods name no goods receipt, so it is not certain which invoice replaced it. ${later}` };
  // Fewer units than the cancelled invoice billed: the supplier may have left the returned ones out already.
  const before = await loadChargedGoods(db, piId);
  const now = await loadChargedGoods(db, invoice.id);
  for (const id of receiptLines) {
    const billed = (goods: Goods[]): number => total(goods.filter((g) => g.grnItemId === id), "qty");
    if (billed(now) < billed(before) || billed(now) === 0) {
      const name = want.find((g) => g.grnItemId === id)?.name;
      return { error: `${cancelled}. ${invoice.piNo} bills only ${billed(now)} of the ${billed(before)} of "${name}" it had billed. If the supplier already left the returned goods out, there is nothing to claim. If not, correct ${invoice.piNo} first. ${later}` };
    }
  }
  return { invoice };
}

/** What an invoice posted, net of its own corrections: the creditor account, the largest cost account, its books. */
export async function loadInvoicePosting(db: D1Database, piId: string): Promise<{ apCode: string; expenseCode: string; orgId: string } | null> {
  // An invoice edit posts under '<id>:edit-<stamp>'.
  const res = await db
    .prepare(
      `SELECT accountCode, debitSen, creditSen, orgId FROM ledger_journal_entries
        WHERE sourceType LIKE 'purchase_invoice%' AND (sourceId = ? OR sourceId LIKE ?) AND (hidden IS NULL OR hidden = 0)`,
    )
    .bind(piId, `${piId}:%`)
    .all<{ accountCode: string; debitSen: number; creditSen: number; orgId: string }>();
  const legs = res.results ?? [];
  const owed = new Map<string, number>();
  for (const l of legs) owed.set(l.accountCode, (owed.get(l.accountCode) ?? 0) + (Number(l.creditSen) || 0) - (Number(l.debitSen) || 0));
  const cost = [...owed].filter(([, sen]) => sen < 0).sort((a, b) => a[1] - b[1])[0];
  if (!cost || !((owed.get(AP_CONTROL) ?? 0) > 0)) return null;
  return { apCode: AP_CONTROL, expenseCode: cost[0], orgId: String(legs[0].orgId ?? "") };
}

// --- the other way round: the invoice changes after the note is out ---------

const NOTES_CHANGED = "PI_DEBIT_NOTES_CHANGED";
export const isDebitNotesChanged = (e: unknown): boolean => String(e instanceof Error ? e.message : e).includes(NOTES_CHANGED);
export const DEBIT_NOTES_CHANGED = "A debit note was issued on this invoice a moment ago. Reload the page and try again.";

/** Numbers of the returns whose debit note was issued against this invoice. */
export async function returnsWithDebitNote(db: D1Database, piId: string): Promise<string[]> {
  const res = await db
    .prepare("SELECT return_no FROM purchase_returns WHERE purchase_invoice_id = ? AND status = 'DN_ISSUED' ORDER BY return_no")
    .bind(piId)
    .all<Row>();
  return (res.results ?? []).map((r) => text(r, "return_no", "returnNo"));
}

/** Put FIRST in a batch that cancels or edits an invoice: fails it when a debit note came in after `seen` was read. */
export function debitNoteGuardStatements(db: D1Database, piId: string, seen: number): D1PreparedStatement[] {
  return [
    db.prepare("SELECT id FROM purchase_invoices WHERE id = ? FOR UPDATE").bind(piId),
    db
      .prepare(
        `SELECT CAST('${NOTES_CHANGED} ' || COUNT(*) AS INTEGER) AS "n" FROM purchase_returns
          WHERE purchase_invoice_id = ? AND status = 'DN_ISSUED' HAVING COUNT(*) <> ?`,
      )
      .bind(piId, seen),
  ];
}

// --- goods sent back off the receipt while an invoice bills them -------------

const RECEIPT_RETURNED = "GRN_RETURNED_FIRST";
export const isReceiptReturned = (e: unknown): boolean => String(e instanceof Error ? e.message : e).includes(RECEIPT_RETURNED);
export const RECEIPT_RETURNED_ERROR =
  "Goods on this invoice were sent back from their goods receipt a moment ago, so there are fewer left to bill. Reload the page and try again.";

const OFF_RECEIPT = "COALESCE(pr.purchase_invoice_id, '') = ''";

/**
 * What a receipt line holds, in capitals: SQL over `gi` (grn_items) and `poi`, its purchase order line. An older receipt
 * made from an order stores the supplier's code or none, so the order's own code is asked first.
 */
export const RECEIPT_MATERIAL_SQL =
  "UPPER(COALESCE(NULLIF(TRIM(poi.materialCode), ''), NULLIF(TRIM(gi.materialCode), ''), SPLIT_PART(TRIM(gi.materialName), ' - ', 1)))";

/** Every save that bills, returns or gives back receipt lines locks them with one statement in this order, before the ledger. */
export function lockReceiptLines(db: D1Database, grnItemIds: Array<string | null | undefined>, poIds: string[] = []): D1PreparedStatement {
  const ids = [...new Set(grnItemIds.filter((id): id is string => !!id).map(String))];
  const where = [
    ...(ids.length ? [`id::text IN (${marks(ids)})`] : []),
    ...(poIds.length ? [`po_id IN (${marks(poIds)})`, `grnId IN (SELECT id FROM grns WHERE poId IN (${marks(poIds)}))`] : []),
  ];
  return db.prepare(`SELECT id FROM grn_items WHERE ${where.join(" OR ") || "FALSE"} ORDER BY id FOR UPDATE`).bind(...ids, ...poIds, ...poIds);
}

/**
 * Bills `qty` more on a receipt line, or less when it is negative. Kept to six decimals, or doubles leave a trace that
 * reads as billed. Within that of everything accepted is everything: a receipt can hold 18.099999999999998, which only
 * keeps its last digits as text.
 */
export function billReceiptLine(db: D1Database, grnItemId: string, qty: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE grn_items SET invoiced_qty = CASE WHEN ABS(COALESCE(invoiced_qty, 0) + ? - acceptedQty) <= 0.000001 THEN CAST(CAST(acceptedQty AS TEXT) AS NUMERIC)
              ELSE ROUND(CAST(COALESCE(invoiced_qty, 0) + ? AS NUMERIC), 6) END WHERE id = ?`,
    )
    .bind(qty, qty, grnItemId);
}

/**
 * For a batch that bills receipt lines. `lock` goes before its writes: a return being saved finishes first, a later
 * one waits and counts this invoice (createCheckedPurchaseReturn takes the same locks). `check` goes after them and
 * fails the batch when a line is billed for more than was accepted less what went back off the receipt.
 */
export function receiptRoomStatements(
  db: D1Database,
  grnItemIds: Array<string | null | undefined>,
): { lock: D1PreparedStatement[]; check: D1PreparedStatement[] } {
  const ids = [...new Set(grnItemIds.filter((id): id is string => !!id).map(String))];
  if (ids.length === 0) return { lock: [], check: [] };
  return {
    lock: [lockReceiptLines(db, ids)],
    check: [
      db
        .prepare(
          `SELECT CAST('${RECEIPT_RETURNED} ' || gi.id AS INTEGER) AS "n"
             FROM grn_items gi
             JOIN (SELECT pri.grn_item_id AS line, SUM(pri.quantity) AS qty
                     FROM purchase_return_items pri
                     JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
                    WHERE ${OFF_RECEIPT} AND pri.grn_item_id IN (${marks(ids)})
                    GROUP BY pri.grn_item_id) back ON back.line = gi.id::text
            WHERE COALESCE(gi.invoiced_qty, 0) + back.qty > gi.acceptedQty + 0.000001`,
        )
        .bind(...ids),
    ],
  };
}

/** Numbers of the returns that sent goods of a receipt line back without an invoice. */
export async function returnsOffReceipt(db: D1Database, grnItemId: string): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT DISTINCT pr.return_no AS "returnNo" FROM purchase_returns pr
         JOIN purchase_return_items pri ON pri.purchase_return_id = pr.id
        WHERE ${OFF_RECEIPT} AND pri.grn_item_id = ? ORDER BY 1`,
    )
    .bind(grnItemId)
    .all<{ returnNo: string }>();
  return (res.results ?? []).map((r) => r.returnNo);
}
