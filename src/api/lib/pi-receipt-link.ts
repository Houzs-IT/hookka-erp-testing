// ---------------------------------------------------------------------------
// pi-receipt-link.ts — an invoice billed from a purchase order names the goods receipts that already hold its goods.
//
// Billing a purchase order takes in what has not arrived yet (pi-auto-grn.ts). Goods that did arrive are on a receipt:
// one made by hand, or the one an invoice made that was cancelled since. When the invoice is confirmed its lines are
// linked to those receipt lines, and only what is left can be received. Without the link the same goods could go
// into stock again, or go back to the supplier twice, and a debit note could not find the invoice that replaced a
// cancelled one.
//
// Goods sent back to the supplier reopen their purchase order line. Billing never takes that quantity in: the
// replacement has to be received first, by a person who has seen it.
// ---------------------------------------------------------------------------
import { InvoiceRefused } from "./pi-save-guard";
import { loadPiForAutoGrn, loadPoLines, notReceivedYet, planPiAutoGrn, type AutoGrnPiLine } from "./pi-auto-grn";
import { billReceiptLine, lockReceiptLines, RECEIPT_MATERIAL_SQL, roundReturnQty } from "./purchase-return-claim";

type Row = Record<string, unknown>;

export interface ReceiptLine {
  id: string;
  poId: string;
  poItemId: string | null;
  material: string;
  /** Accepted, neither billed nor returned. */
  free: number;
  /** Returned from an invoice that was cancelled since, and not billed again. */
  returned: number;
  /** The most one of those cancelled invoices had billed of this receipt line. */
  replaces: number;
}

const norm = (s: unknown): string => String(s ?? "").trim().toUpperCase();
const marks = (list: unknown[]): string => list.map(() => "?").join(", ");

/** What each invoice line takes from which receipt line; `null` is the part no receipt holds. Lines with no receipt are left out. */
export function planReceiptLinks(
  lines: readonly AutoGrnPiLine[],
  receipts: readonly ReceiptLine[],
): Map<string, Array<{ grnItemId: string | null; qty: number }>> {
  const free = new Map(receipts.map((r) => [r.id, r.free]));
  const onThis = new Map<string, number>();
  const add = (m: Map<string, number>, id: string, qty: number) => m.set(id, roundReturnQty((m.get(id) ?? 0) + qty));
  for (const l of lines) if (l.grnItemId) add(onThis, l.grnItemId, l.qty);

  const open = lines.flatMap((l) => {
    // A line billed in another unit than its receipt keeps no link (pi-auto-grn.ts).
    if ((l.lineType ?? "STOCKED") !== "STOCKED" || l.grnItemId || l.uom || !l.poId || !(l.qty > 0)) return [];
    const fits = receipts
      .filter((r) => r.poId === l.poId && (norm(l.materialCode) ? norm(l.materialCode) === r.material : r.poItemId !== null && r.poItemId === l.poItemId))
      .sort((a, b) => Number(b.poItemId === l.poItemId) - Number(a.poItemId === l.poItemId));
    return fits.length ? [{ l, fits, left: roundReturnQty(l.qty), took: new Map<string, number>() }] : [];
  });
  for (const o of open) {
    const whole = o.fits.find((r) => (free.get(r.id) ?? 0) >= o.left);
    for (const r of whole ? [whole] : o.fits) {
      const take = Math.min(free.get(r.id) ?? 0, o.left);
      if (!(take > 0)) continue;
      add(free, r.id, -take);
      add(onThis, r.id, take);
      add(o.took, r.id, take);
      o.left = roundReturnQty(o.left - take);
    }
  }
  // Returned goods are billed again only by an invoice that stands in for the whole cancelled one: the supplier
  // bills what he delivered, and the debit note then takes the returned part off.
  for (const r of receipts) {
    if (!(r.returned > 0)) continue;
    let room = r.returned;
    const takes = open.flatMap((o) => {
      if (!o.fits.includes(r)) return [];
      const take = Math.min(room, o.left);
      room = roundReturnQty(room - take);
      return take > 0 ? [{ o, take }] : [];
    });
    const more = takes.reduce((n, t) => n + t.take, 0);
    if (roundReturnQty((onThis.get(r.id) ?? 0) + more) < r.replaces) continue;
    for (const { o, take } of takes) {
      add(onThis, r.id, take);
      add(o.took, r.id, take);
      o.left = roundReturnQty(o.left - take);
    }
  }
  return new Map(
    open
      .filter((o) => o.took.size > 0)
      .map((o) => [o.l.id, [...[...o.took].map(([grnItemId, qty]) => ({ grnItemId, qty })), ...(o.left > 0 ? [{ grnItemId: null, qty: o.left }] : [])]]),
  );
}

export async function loadReceiptLines(db: D1Database, poIds: string[]): Promise<ReceiptLine[]> {
  const rows =
    (
      await db
        .prepare(
          `SELECT gi.id AS "id", COALESCE(gi.po_id, g.poId) AS "poId", gi.po_item_id AS "poItemId", ${RECEIPT_MATERIAL_SQL} AS "material",
                  gi.acceptedQty AS "accepted", COALESCE(gi.invoiced_qty, 0) AS "billed"
             FROM grn_items gi JOIN grns g ON g.id = gi.grnId
             LEFT JOIN purchase_order_items poi ON poi.id = gi.po_item_id
            WHERE COALESCE(gi.po_id, g.poId) IN (${marks(poIds)}) AND UPPER(COALESCE(g.status, '')) IN ('POSTED', 'CONFIRMED')
            ORDER BY gi.id`,
        )
        .bind(...poIds)
        .all<Row>()
    ).results ?? [];
  if (rows.length === 0) return [];
  const ids = rows.map((r) => String(r.id));
  const back =
    (
      await db
        .prepare(
          `SELECT pri.grn_item_id AS "line", COALESCE(pr.purchase_invoice_id, '') AS "piId", SUM(pri.quantity) AS "qty",
                  (SELECT COALESCE(SUM(pii.qty), 0) FROM purchase_invoice_items pii
                    WHERE pii.pi_id = pr.purchase_invoice_id AND pii.grn_item_id = pri.grn_item_id) AS "billed"
             FROM purchase_return_items pri
             JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
             LEFT JOIN purchase_invoices pi ON pi.id = pr.purchase_invoice_id
            WHERE pri.grn_item_id IN (${marks(ids)})
              AND (COALESCE(pr.purchase_invoice_id, '') = '' OR COALESCE(pi.status, 'CANCELLED') = 'CANCELLED')
            GROUP BY pri.grn_item_id, pr.purchase_invoice_id`,
        )
        .bind(...ids)
        .all<{ line: string; piId: string; qty: number; billed: number }>()
    ).results ?? [];
  return rows.map((r) => {
    const mine = back.filter((b) => String(b.line) === String(r.id));
    const sum = (list: typeof mine): number => roundReturnQty(list.reduce((n, b) => n + Number(b.qty), 0));
    const viaInvoice = mine.filter((b) => b.piId);
    // Goods returned off the receipt itself can never be billed: no debit note could take them off again.
    const unbilled = roundReturnQty(Number(r.accepted) - Number(r.billed) - sum(mine.filter((b) => !b.piId)));
    const free = Math.max(0, roundReturnQty(unbilled - sum(viaInvoice)));
    return {
      id: String(r.id),
      poId: String(r.poId),
      poItemId: r.poItemId == null || r.poItemId === "" ? null : String(r.poItemId),
      material: norm(r.material),
      free,
      returned: Math.max(0, roundReturnQty(unbilled - free)),
      replaces: Math.max(0, ...viaInvoice.map((b) => roundReturnQty(b.billed))),
    };
  });
}

/** The columns a split line hands on to each of its parts. */
const LINE_COLUMNS = ["pi_id", "material_code", "material_name", "supplier_sku", "unit_price_sen", "line_type", "notes", "po_id", "po_item_id", "uom", "po_qty", "price_doubt", "created_at", "updated_at"] as const;
const camel = (s: string): string => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

export const newLineId = (): string => `pii-${crypto.randomUUID().slice(0, 8)}`;

/** Shares a line's money amounts over its parts by quantity; what rounding leaves goes on the last. */
export function shareMoney(money: number[], parts: ReadonlyArray<{ qty: number }>): number[][] {
  const qty = parts.reduce((n, p) => n + p.qty, 0);
  const given = money.map(() => 0);
  return parts.map((p, i) => {
    const sen = money.map((m, k) => (i === parts.length - 1 ? m - given[k] : Math.round((m * p.qty) / qty)));
    sen.forEach((n, k) => (given[k] += n));
    return sen;
  });
}

type LinePart = { grnItemId: string | null; qty: number; /** The new line's id, when the caller needs to know it. */ id?: string };

/** Writes one line's parts. The first keeps the line's id; the money adds up to the line's own, to the sen. */
function partStatements(db: D1Database, line: Row, parts: LinePart[]): D1PreparedStatement[] {
  const get = (col: string): unknown => line[col] ?? line[camel(col)] ?? null;
  const shares = shareMoney(["line_total_sen", "discount_sen", "tax_sen"].map((c) => Number(get(c)) || 0), parts);
  return parts.map((p, i) => {
    const sen = shares[i];
    if (i === 0) {
      return db
        .prepare("UPDATE purchase_invoice_items SET qty = ?, line_total_sen = ?, discount_sen = ?, tax_sen = ?, grn_item_id = ? WHERE id = ?")
        .bind(p.qty, ...sen, p.grnItemId, String(line.id));
    }
    return db
      .prepare(
        `INSERT INTO purchase_invoice_items (id, qty, line_total_sen, discount_sen, tax_sen, grn_item_id, ${LINE_COLUMNS.join(", ")})
         VALUES (?, ?, ?, ?, ?, ?, ${marks([...LINE_COLUMNS])})`,
      )
      .bind(p.id ?? newLineId(), p.qty, ...sen, p.grnItemId, ...LINE_COLUMNS.map(get));
  });
}

type LineParts = ReadonlyMap<string, LinePart[]>;

/** Splits stored invoice lines into these parts. */
export async function splitLineStatements(db: D1Database, piId: string, plan: LineParts): Promise<D1PreparedStatement[]> {
  if (plan.size === 0) return [];
  const stored = (await db.prepare("SELECT * FROM purchase_invoice_items WHERE pi_id = ?").bind(piId).all<Row>()).results ?? [];
  return stored.flatMap((r) => {
    const parts = plan.get(String(r.id));
    return parts ? partStatements(db, r, parts) : [];
  });
}

/** Links the lines (`only` these, null for all) to the receipts that hold their goods; null when no line is on an order. Run it in a transaction. */
export async function linkLines(db: D1Database, piId: string, only: ReadonlySet<string> | null) {
  const piLines = (await loadPiForAutoGrn(db, piId))?.piLines ?? [];
  const poIds = [...new Set(piLines.map((l) => l.poId).filter((x): x is string => !!x))];
  if (poIds.length === 0) return null;
  // A return being saved finishes first, and is counted; a later one waits for this invoice.
  await lockReceiptLines(db, [], poIds).all();
  const receipts = await loadReceiptLines(db, poIds);
  const plan = planReceiptLinks(only ? piLines.filter((l) => l.grnItemId || only.has(l.id)) : piLines, receipts);
  if (plan.size > 0) {
    const statements = await splitLineStatements(db, piId, plan);
    for (const parts of plan.values()) {
      for (const p of parts) {
        if (!p.grnItemId) continue;
        statements.push(billReceiptLine(db, p.grnItemId, p.qty));
      }
    }
    await db.batch(statements);
  }
  // Per line, what no receipt holds.
  const rest = piLines.map((l) => {
    const parts = plan.get(l.id);
    return parts ? { ...l, qty: parts.find((p) => !p.grnItemId)?.qty ?? 0 } : l;
  });
  return { rest, poIds, plan, receipts };
}

export class ReplacementNotReceived extends InvoiceRefused {}

/**
 * Links a confirmed invoice's lines to the receipt lines that already hold their goods. Run it inside the save's
 * transaction, after the lines are written and before the ledger. Throws ReplacementNotReceived when what is left
 * over could only be goods that went back to the supplier.
 */
export async function linkInvoiceToReceipts(db: D1Database, piId: string): Promise<void> {
  const linked = await linkLines(db, piId, null);
  if (!linked?.receipts.length) return;
  const { rest, poIds } = linked;

  // What no receipt holds is received by billing it, except what a return reopened.
  const poLines = await loadPoLines(db, poIds);
  const received = (list: ReturnType<typeof planPiAutoGrn>["lines"], lineId: string): number =>
    roundReturnQty(list.filter((x) => x.piLineId === lineId).reduce((n, x) => n + (x.poQty ?? x.qty), 0));
  const asOpen = planPiAutoGrn(rest, poLines.map((p) => ({ ...p, reopened: 0 }))).lines;
  const arrived = planPiAutoGrn(rest, poLines).lines;
  for (const l of rest) {
    const missing = roundReturnQty(received(asOpen, l.id) - received(arrived, l.id));
    if (!(missing > 0)) continue;
    const name = l.materialCode || "a line";
    throw new ReplacementNotReceived(
      `"${name}": ${missing} of these went back to the supplier and no replacement has been received. Receive the replacement goods first (make a goods receipt for them), then confirm this invoice. If the supplier bills only the goods you kept, take the ${missing} off this invoice.`,
    );
  }
}

/** How much more each stock line that names no receipt bills than the lines without one did before an edit. */
export function addedWithoutReceipt(rows: readonly AutoGrnPiLine[], before: readonly AutoGrnPiLine[]): Map<string, number> {
  const open = (l: AutoGrnPiLine): boolean => (l.lineType ?? "STOCKED") === "STOCKED" && !l.grnItemId && !!l.poId && l.qty > 0;
  const key = (l: AutoGrnPiLine): string => `${l.poId}|${norm(l.materialCode) || l.poItemId}`;
  const had = new Map<string, number>();
  for (const l of before.filter(open)) had.set(key(l), (had.get(key(l)) ?? 0) + l.qty);
  const more = new Map<string, number>();
  for (const l of rows.filter(open)) {
    const old = had.get(key(l)) ?? 0;
    had.set(key(l), Math.max(0, roundReturnQty(old - l.qty)));
    const extra = roundReturnQty(l.qty - old);
    // Billed in another unit: its receipt is never linked, so only a new line is one that was added.
    if (extra > 0 && !(l.uom && old > 0)) more.set(l.id, extra);
  }
  return more;
}

/**
 * An edit of a confirmed invoice billed more without naming a receipt: `added`, per line. A confirmed invoice receives
 * nothing any more, so the goods must be on a receipt already. Run it like linkInvoiceToReceipts.
 */
export async function linkAddedLines(db: D1Database, piId: string, added: ReadonlyMap<string, number>): Promise<void> {
  const poIds = ((await loadPiForAutoGrn(db, piId))?.piLines ?? []).map((l) => l.poId).filter((x): x is string => !!x);
  // Read before the receipts: one saved in between is then linked, not taken for goods without a receipt.
  const poLines = await loadPoLines(db, [...new Set(poIds)]);
  const linked = await linkLines(db, piId, new Set(added.keys()));
  const extra = (linked?.rest ?? []).map((l) => ({ ...l, qty: Math.min(l.qty, added.get(l.id) ?? 0) }));
  const [missing] = await notReceivedYet(db, extra, poLines);
  if (!missing) return;
  throw new InvoiceRefused(
    `"${missing.materialCode}": ${missing.qty} of these have not been received yet, so they can't be added to a confirmed invoice. Nothing was saved. Take them off this invoice and bill them on a new invoice, or make a goods receipt for them first and then add them here.`,
  );
}
