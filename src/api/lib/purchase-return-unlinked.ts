// ---------------------------------------------------------------------------
// purchase-return-unlinked.ts — returns of goods whose invoice line names no goods receipt.
//
// Such a line can be billing the very goods a receipt holds, so a return from the invoice and a return off the receipt
// could send the same goods back twice: each limit in checkPurchaseReturnQty sees only its own document. Here they are
// counted together, per supplier and material, and per purchase order where both sides name one:
//   - all returns together <= what was received
//   - returns from such lines and off receipts <= what is received and not billed through a link
// An invoice can also bill goods that have no receipt in the ERP. So while nothing went back off a receipt, one
// invoice may return all it bills; and where the ERP holds no receipt at all, every invoice may.
// Only looked at when a return without a receipt line is involved; the limits per receipt line cover the rest.
// ---------------------------------------------------------------------------
import { isPiLive } from "../../lib/purchase-edit-rules";
import { RECEIPT_MATERIAL_SQL, roundReturnQty } from "./purchase-return-claim";
import type { PRCreateInput } from "./purchase-return-create";

type Moved = { po: string; qty: number; line: string; piId: string; st: string | null };

const total = (rows: Array<{ qty: number }>): number => roundReturnQty(rows.reduce((n, r) => n + (Number(r.qty) || 0), 0));

/** What a line holds: its receipt line's goods, else its own code or name. Purchase order: the same way round. */
const goods = (own: string): string => `COALESCE(CASE WHEN gi.id IS NOT NULL THEN ${RECEIPT_MATERIAL_SQL} END, UPPER(${own}))`;
const INVOICED = "NULLIF(TRIM(i.material_code), ''), SPLIT_PART(TRIM(i.material_name), ' - ', 1)";
const RECEIPT = `LEFT JOIN grns g ON g.id = gi.grnId LEFT JOIN purchase_order_items poi ON poi.id = gi.po_item_id`;
const ORDER = "COALESCE(gi.po_id, g.poId, i.po_id, p.purchaseOrderId, '')";

const RETURNED = `
  SELECT ${ORDER} AS "po", ri.quantity AS "qty", COALESCE(ri.grn_item_id, '') AS "line", COALESCE(pr.purchase_invoice_id, '') AS "piId", p.status AS "st"
    FROM purchase_return_items ri
    JOIN purchase_returns pr ON pr.id = ri.purchase_return_id
    LEFT JOIN purchase_invoices p ON p.id = pr.purchase_invoice_id
    LEFT JOIN purchase_invoice_items i ON i.id = ri.purchase_invoice_item_id
    LEFT JOIN grn_items gi ON CAST(gi.id AS TEXT) = ri.grn_item_id
    ${RECEIPT}
   WHERE pr.supplier_id = ? AND (COALESCE(pr.purchase_invoice_id, '') <> '' OR COALESCE(pr.grn_id, '') <> '')
     AND ${goods(`COALESCE(${INVOICED}, NULLIF(TRIM(ri.material_code), ''), SPLIT_PART(TRIM(ri.material_name), ' - ', 1))`)} = ?`;
const RECEIVED = `
  SELECT COALESCE(gi.po_id, g.poId, '') AS "po", gi.acceptedQty AS "qty"
    FROM grn_items gi ${RECEIPT}
   WHERE g.supplierId = ? AND ${RECEIPT_MATERIAL_SQL} = ? AND UPPER(COALESCE(g.status, '')) IN ('POSTED', 'CONFIRMED')`;
const BILLED_LINES = `
    FROM purchase_invoice_items i
    JOIN purchase_invoices p ON p.id = i.pi_id
    LEFT JOIN grn_items gi ON CAST(gi.id AS TEXT) = i.grn_item_id
    ${RECEIPT}`;
const BILLED = `
  SELECT ${ORDER} AS "po", i.qty AS "qty", COALESCE(i.grn_item_id, '') AS "line", p.id AS "piId", p.status AS "st" ${BILLED_LINES}
   WHERE p.supplierId = ? AND ${goods(`COALESCE(${INVOICED})`)} = ?`;

/** What a line to return holds and the purchase order it belongs to, '' when none is named. */
async function sourceOf(db: D1Database, grnItemId: string, piItemId: string): Promise<{ material: string; po: string }> {
  const row = await (grnItemId
    ? db.prepare(`SELECT ${RECEIPT_MATERIAL_SQL} AS "material", COALESCE(gi.po_id, g.poId) AS "po" FROM grn_items gi ${RECEIPT} WHERE CAST(gi.id AS TEXT) = ?`).bind(grnItemId)
    : db.prepare(`SELECT ${goods(`COALESCE(${INVOICED})`)} AS "material", ${ORDER} AS "po" ${BILLED_LINES} WHERE i.id = ?`).bind(piItemId)
  ).first<{ material: string | null; po: string | null }>();
  return { material: String(row?.material ?? ""), po: String(row?.po ?? "") };
}

/** The error text, or null when the goods can go back. Runs in the save's transaction, one return at a time. */
export async function checkUnlinkedReturns(db: D1Database, input: PRCreateInput): Promise<string | null> {
  const piId = input.purchaseInvoiceId ?? "";
  const supplier = input.supplierId ?? "";
  if (!supplier || (!piId && !input.grnId)) return null; // typed from an old paper invoice: nothing in the ERP to hold it against
  const now: Array<Moved & { code: string; name: string }> = [];
  for (const it of input.items) {
    if (!(Number(it.quantity) > 0)) continue;
    const line = String(it.grnItemId ?? "");
    const source = await sourceOf(db, line, String(it.purchaseInvoiceItemId ?? ""));
    const code = source.material || (it.materialCode?.trim() || it.materialName?.trim() || "").toUpperCase();
    if (code) now.push({ po: source.po, qty: Number(it.quantity), line, piId, st: "CONFIRMED", code, name: it.materialName || code });
  }
  for (const item of now) {
    const rows = async <T extends { po: string }>(sql: string): Promise<T[]> =>
      ((await db.prepare(sql).bind(supplier, item.code).all<T>()).results ?? []).filter((r) => !item.po || !r.po || r.po === item.po);
    const earlier = await rows<Moved>(RETURNED);
    const mine = now.filter((r) => r.code === item.code && (!item.po || !r.po || r.po === item.po));
    if ([...earlier, ...mine].every((r) => r.line)) continue;

    const received = await rows<{ po: string; qty: number }>(RECEIVED);
    const billed = (await rows<Moved>(BILLED)).filter((r) => isPiLive(r.st));
    // Off a receipt, or from a live invoice line that names none.
    const loose = (r: Moved): boolean => !r.piId || (!r.line && isPiLive(r.st));
    const unbilled = roundReturnQty(total(received) - total(billed.filter((r) => r.line)));
    const offReceipt = [...earlier, ...mine].some((r) => !r.piId);
    const cap = (receivedQty: number, bills: Moved[]): number => {
      if (offReceipt) return receivedQty;
      if (received.length === 0) return total(bills);
      return Math.max(receivedQty, ...bills.map((b) => total(bills.filter((x) => x.piId === b.piId))));
    };
    const limits: Array<[Moved[], Moved[], number]> = [
      [earlier, mine, cap(total(received), billed)],
      [earlier.filter(loose), mine.filter(loose), cap(Math.max(0, unbilled), billed.filter((r) => !r.line))],
    ];
    for (const [before, adding, most] of limits) {
      if (adding.length === 0 || roundReturnQty(total(before) + total(adding)) <= most) continue;
      return `Line "${item.name}": returning ${total(adding)} would send back more than came in (${most}, already returned ${total(before)}). An invoice for these goods does not name its goods receipt, so the two are counted together. If these are other goods, cancel that invoice, bill the goods receipt instead, and return them from the new invoice.`;
    }
  }
  return null;
}
