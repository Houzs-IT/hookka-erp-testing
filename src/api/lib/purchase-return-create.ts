// ---------------------------------------------------------------------------
// Shared Purchase Return creation (owner 2026-07-30). The supplier-side mirror
// of delivery-return-create.ts: one place that writes a Purchase Return header
// + item snapshot from a source Purchase Invoice (PI). Slice 1 is header +
// items ONLY — status stays OPEN and NO inventory / AP ledger moves yet (those
// are slices 2 + 3, owner-verified). See docs/plans/2026-07-30-purchase-return.md.
//
// Tables are self-applied at runtime (deploy does not replay migration files).
// snake_case columns; every write is org-scoped by the caller.
// ---------------------------------------------------------------------------
import { todayYmdMY } from "../../lib/utils";
import {
  buildJournalEntryStatements,
  ledgerHasSource,
  type LedgerEntryInput,
} from "./journal-hash";
import { roundUnitPriceSen } from "../../lib/unit-price";
import { mytYymm } from "../../lib/doc-number";
import { docNoGuardStatements, holdDocNoLock, withDocNoRetry } from "./doc-no-guard";
import { nextMonthlyNumber } from "./monthly-number";
import { claimAgainst, inOneTransaction, invoiceToClaimFrom, loadChargedGoods, loadInvoicePosting, loadReturnedGoods, lockInvoices, lockReceiptLines, returnedGoods, returnRowGoods, roundReturnQty } from "./purchase-return-claim";
import { checkUnlinkedReturns } from "./purchase-return-unlinked";
import { piReturnBlockedError } from "../../lib/purchase-edit-rules";
import { sameUom } from "../../lib/material-variants";
import { draftHold } from "./pi-draft-holds";

export type PRCreateItem = {
  purchaseInvoiceItemId?: string;
  materialCode?: string | null;
  materialName?: string;
  supplierSku?: string | null;
  grnItemId?: string | null;
  quantity?: number;
  // Owner chose "negotiated return" — the return can post at a cost DIFFERENT
  // from the original PI line (a renegotiated credit). Defaults to the PI line's
  // unit cost; the operator may edit it. line_total_sen is derived qty × unit.
  unitCostSen?: number;
  problem?: string;
};

export type PRCreateInput = {
  // Source is EITHER a PI or a GRN (goods receipt). A GRN-sourced return reverses
  // stock but can't issue a supplier Debit Note (nothing invoiced yet).
  purchaseInvoiceId?: string;
  piNo?: string;
  grnId?: string;
  grnNo?: string;
  supplierId?: string;
  supplierName?: string;
  reason?: string;
  notes?: string;
  // Owner: a Purchase Return against an ALREADY-PAID PI is a supplier refund.
  // Recorded on the header so slice 3 knows to raise a refund claim vs a credit
  // carried to the next PI. Slice 1 just stores it.
  resolution?: string; // "REFUND" | "CREDIT_NEXT_PI"
  createdBy?: string | null;
  orgId?: string | null;
  items: PRCreateItem[];
};

let tablesEnsured = false;
export async function ensurePurchaseReturnTables(db: D1Database): Promise<void> {
  if (tablesEnsured) return;
  try {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS purchase_returns (
           id TEXT PRIMARY KEY, return_no TEXT NOT NULL,
           purchase_invoice_id TEXT, pi_no TEXT,
           supplier_id TEXT, supplier_name TEXT,
           status TEXT NOT NULL DEFAULT 'OPEN',
           resolution TEXT,
           debit_note_id TEXT, supplier_cn_ref TEXT,
           reason TEXT, notes TEXT, returned_at TEXT,
           created_by TEXT, created_at TEXT, updated_at TEXT, org_id TEXT )`,
      )
      .run();
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS purchase_return_items (
           id TEXT PRIMARY KEY, purchase_return_id TEXT NOT NULL,
           purchase_invoice_item_id TEXT,
           material_code TEXT, material_name TEXT, supplier_sku TEXT,
           grn_item_id TEXT,
           quantity DOUBLE PRECISION NOT NULL DEFAULT 1,
           unit_cost_sen INTEGER NOT NULL DEFAULT 0,
           line_total_sen INTEGER NOT NULL DEFAULT 0,
           problem TEXT )`,
      )
      .run();
    // A return can also be sourced from a Goods Receipt (GRN) — owner 2026-07-30
    // "convert from PI or GR". These columns are self-applied on the existing
    // table. A GRN-sourced return reverses stock but issues NO supplier Debit
    // Note (nothing was invoiced yet → no AP to debit).
    for (const col of ["grn_id TEXT", "grn_no TEXT"]) {
      try {
        await db.prepare(`ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS ${col}`).run();
      } catch {
        /* column already exists */
      }
    }
    // T-006 R6 reads a GRN line's PO link; grn.ts self-applies these too,
    // but only when its own routes have run in this isolate.
    for (const col of ["po_id TEXT", "po_item_id TEXT"]) {
      try {
        await db.prepare(`ALTER TABLE grn_items ADD COLUMN IF NOT EXISTS ${col}`).run();
      } catch {
        /* column already exists */
      }
    }
    tablesEnsured = true;
  } catch (err) {
    console.warn(
      "[purchase-return-create] ensure tables:",
      err instanceof Error ? err.message : err,
    );
  }
}

export function genPurchaseReturnId(): string {
  return `pr-${crypto.randomUUID().slice(0, 8)}`;
}
function genItemId(): string {
  return `pri-${crypto.randomUUID().slice(0, 8)}`;
}

// PR-YYMM-NNN, sequential within the current year-month (mirrors DR numbering).
export async function nextPurchaseReturnNo(db: D1Database): Promise<string> {
  // The Malaysia month, like every other document number (#1247, P2).
  return nextMonthlyNumber(db, { table: "purchase_returns", column: "return_no" }, `PR-${mytYymm()}-`);
}

// A PI line with a per-line discount (DEV-14) was billed at line_total / qty,
// not at its list unit price — seed the return at what was actually paid.
function netUnitCostSen(
  r: Record<string, unknown>,
  pick: (r: Record<string, unknown>, snake: string, camel: string) => unknown,
): number {
  const unit = Number(pick(r, "unit_price_sen", "unitPriceSen") ?? 0);
  const discount = Number(pick(r, "discount_sen", "discountSen") ?? 0);
  const qty = Number(pick(r, "qty", "qty") ?? 0);
  if (!(discount > 0) || !(qty > 0)) return unit;
  return roundUnitPriceSen(Number(pick(r, "line_total_sen", "lineTotalSen") ?? 0) / qty);
}

// Load a PI's stocked lines as return candidates. Only STOCKED lines (a real
// raw_material) can be physically returned — fee / tax / rebate lines are
// excluded. unitCostSen seeds the editable return cost.
export async function loadPiItemsForReturn(
  db: D1Database,
  piId: string,
): Promise<PRCreateItem[]> {
  // SELECT * and read dual-keyed (snake ?? camel) in JS — the PI item table has
  // runtime-added columns whose casing varies, so naming columns explicitly in
  // the SELECT risks referencing one that doesn't exist (a hard SQL error).
  const res = await db
    .prepare(
      `SELECT * FROM purchase_invoice_items WHERE pi_id = ? ORDER BY created_at ASC, id ASC`,
    )
    .bind(piId)
    .all<Record<string, unknown>>();
  const pick = (r: Record<string, unknown>, snake: string, camel: string): unknown =>
    r[snake] ?? r[camel];
  const out: PRCreateItem[] = [];
  for (const r of res.results ?? []) {
    const lineType = String(pick(r, "line_type", "lineType") ?? "STOCKED");
    const materialCode = (pick(r, "material_code", "materialCode") ?? null) as string | null;
    // Only physical stocked lines are returnable.
    if (lineType !== "STOCKED" && !materialCode) continue;
    out.push({
      purchaseInvoiceItemId: String(r.id ?? ""),
      materialCode,
      materialName: String(pick(r, "material_name", "materialName") ?? ""),
      supplierSku: (pick(r, "supplier_sku", "supplierSku") ?? null) as string | null,
      grnItemId: (pick(r, "grn_item_id", "grnItemId") ?? null) as string | null,
      quantity: Number(pick(r, "qty", "qty") ?? 0),
      unitCostSen: netUnitCostSen(r, pick),
      problem: "",
    });
  }
  return out;
}

// Load a GRN's received lines as return candidates (owner 2026-07-30 — "convert
// from PI or GR"). SELECT * + dual-keyed read (runtime-added columns). Any line
// with a material code is returnable; qty seeds from the accepted/received qty.
export async function loadGrnItemsForReturn(
  db: D1Database,
  grnId: string,
): Promise<PRCreateItem[]> {
  const res = await db
    .prepare(`SELECT * FROM grn_items WHERE grnId = ? ORDER BY id ASC`)
    .bind(grnId)
    .all<Record<string, unknown>>();
  const pick = (r: Record<string, unknown>, ...keys: string[]): unknown => {
    for (const k of keys) if (r[k] != null) return r[k];
    return undefined;
  };
  const out: PRCreateItem[] = [];
  for (const r of res.results ?? []) {
    const materialCode = (pick(r, "material_code", "materialCode") ?? null) as string | null;
    if (!materialCode) continue;
    out.push({
      grnItemId: String(r.id ?? ""),
      materialCode,
      materialName: String(pick(r, "material_name", "materialName") ?? ""),
      supplierSku: (pick(r, "supplier_sku", "supplierSku", "supplierSKU") ?? null) as string | null,
      quantity: Number(pick(r, "accepted_qty", "acceptedQty", "received_qty", "receivedQty") ?? 0),
      unitCostSen: Number(pick(r, "unit_cost_sen", "unitCostSen", "unit_price_sen", "unitPriceSen") ?? 0),
      problem: "",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Slice 2 — inventory reversal. On confirm, the returned goods LEAVE stock: for
// each item we FIFO-consume the material's rm_batches (oldest first — same
// costing basis as normal consumption), drop raw_materials.balanceQty, and emit
// one cost_ledger OUT row per layer. This mirrors stock-adjustments.ts's RM-OUT
// path exactly so sum(rm_batches.remainingQty) stays in lockstep with
// balanceQty. The whole thing runs in ONE db.batch (atomic) and is idempotent:
// it only fires while status = 'OPEN', flipping to 'STOCK_OUT'. The supplier
// Debit Note + AP posting (at the negotiated price) is slice 3 — this slice
// values the stock leaving at its FIFO batch cost only.
export async function applyPurchaseReturnStockOut(
  db: D1Database,
  returnId: string,
  orgId: string | null,
): Promise<{ ok: boolean; error?: string; reversedItems?: number; stockNote?: string }> {
  return withOpenReturn(db, returnId, orgId, "already processed — stock reverses only once", (tx) => stockOut(tx, returnId, orgId));
}

type OpenReturn = { status: string | null; returnNo: string | null };

/**
 * Runs `work` in one transaction with the return's row locked and still OPEN, so of a confirm and a delete in the
 * same instant (or two confirms) the second waits, sees what the first did, and is refused.
 */
async function withOpenReturn<T>(
  db: D1Database,
  returnId: string,
  orgId: string | null,
  notOpen: string,
  work: (tx: D1Database, header: OpenReturn) => Promise<T>,
): Promise<T | { ok: false; error: string }> {
  await ensurePurchaseReturnTables(db);
  const read = (from: D1Database, lock: string) =>
    from
      .prepare(`SELECT id, status, return_no AS "returnNo" FROM purchase_returns WHERE id = ? AND (org_id = ? OR org_id IS NULL)${lock}`)
      .bind(returnId, orgId)
      .first<OpenReturn>();
  if (!(await read(db, ""))) return { ok: false, error: "not found" };
  return inOneTransaction(db, async (tx) => {
    const header = await read(tx, " FOR UPDATE");
    if (!header) return { ok: false, error: "This purchase return was deleted a moment ago. Reload the page." };
    if ((header.status ?? "OPEN") !== "OPEN") return { ok: false, error: notOpen };
    return work(tx, header);
  });
}

/** Deletes an OPEN return and gives its PO lines their receivedQty back. `poIds`: recompute their status after it. */
export async function deleteOpenPurchaseReturn(
  db: D1Database,
  returnId: string,
  orgId: string | null,
): Promise<{ ok: true; returnNo: string | null; poIds: string[] } | { ok: false; error: string }> {
  return withOpenReturn(db, returnId, orgId, "only OPEN returns can be deleted", async (tx, header) => {
    // One batch: the PO counter comes back together with the rows going away.
    const restore = await purchaseReturnRestoreStatements(tx, returnId);
    await tx.batch([
      ...restore.statements,
      tx.prepare("DELETE FROM purchase_return_items WHERE purchase_return_id = ?").bind(returnId),
      tx.prepare("DELETE FROM purchase_returns WHERE id = ?").bind(returnId),
    ]);
    return { ok: true as const, returnNo: header.returnNo, poIds: restore.poIds };
  });
}

/** The unit an invoice bills a return line in, when that is not its order's unit; null otherwise. */
async function billedUnit(db: D1Database, returnId: string, piItemId: string, materialCode: string): Promise<string | null> {
  // An edit of the invoice gives its lines new ids, so the material is the fallback.
  const rows =
    (
      await db
        .prepare(
          `SELECT pii.id AS "id", pii.uom AS "uom" FROM purchase_invoice_items pii
             JOIN purchase_returns pr ON pr.purchase_invoice_id = pii.pi_id
            WHERE pr.id = ? AND (pii.id = ? OR pii.material_code = ?)`,
        )
        .bind(returnId, piItemId, materialCode)
        .all<{ id: string; uom: string | null }>()
    ).results ?? [];
  const own = rows.find((r) => String(r.id) === piItemId);
  if (own) return own.uom || null;
  return rows.length > 0 && rows.every((r) => r.uom) ? rows[0].uom : null;
}

async function stockOut(db: D1Database, returnId: string, orgId: string | null): Promise<{ ok: true; reversedItems: number; stockNote?: string }> {
  const itemsRes = await db
    .prepare("SELECT * FROM purchase_return_items WHERE purchase_return_id = ?")
    .bind(returnId)
    .all<Record<string, unknown>>();
  const items = itemsRes.results ?? [];
  const now = new Date().toISOString();
  const today = todayYmdMY();
  const stmts: D1PreparedStatement[] = [];
  let ledgerN = 0;
  let reversedItems = 0;
  // Lines whose goods stay in the stock figures, each with why.
  const notMoved: string[] = [];
  for (const it of items) {
    const materialCode = String((it.material_code ?? it.materialCode) ?? "").trim();
    const qty = Number(it.quantity ?? 0);
    if (!(qty > 0)) continue;
    const name = String((it.material_name ?? it.materialName) || materialCode || "a line");
    if (!materialCode) {
      notMoved.push(`"${name}": it has no material code`);
      continue;
    }
    // Item codes are not unique across orgs (the unique index is dropped in raw-materials.ts), so scope by org.
    const rm = await db
      .prepare(`SELECT id, baseUOM AS "baseUOM" FROM raw_materials WHERE itemCode = ? AND orgId = ? LIMIT 1`)
      .bind(materialCode, orgId)
      .first<{ id: string; baseUOM: string | null }>();
    if (!rm) {
      // Never guess which stock to move.
      notMoved.push(`"${name}": ${materialCode} is not in the raw material list`);
      continue;
    }
    // As on the way in: metres move stock only when the stock is kept in metres.
    const unit = await billedUnit(db, returnId, String((it.purchase_invoice_item_id ?? it.purchaseInvoiceItemId) ?? ""), materialCode);
    if (unit && !sameUom(unit, rm.baseUOM ?? "")) {
      const kept = rm.baseUOM ? `its stock is kept in ${rm.baseUOM}` : "the raw material list has no stock unit for it";
      notMoved.push(`"${name}": it was billed in ${unit} but ${kept}`);
      continue;
    }

    // FIFO plan: oldest batches first, same as consumption.
    const batchesRes = await db
      .prepare(
        "SELECT id, remainingQty, unitCostSen FROM rm_batches WHERE rmId = ? AND remainingQty > 0 ORDER BY receivedDate ASC, id ASC",
      )
      .bind(rm.id)
      .all<{ id: string; remainingQty: number; unitCostSen: number }>();
    const plan: { batchId: string; qty: number; unitCostSen: number; totalCostSen: number }[] = [];
    let still = qty;
    for (const b of batchesRes.results ?? []) {
      if (still <= 0) break;
      const take = Math.min(b.remainingQty, still);
      if (take <= 0) continue;
      plan.push({ batchId: b.id, qty: take, unitCostSen: b.unitCostSen, totalCostSen: Math.round(take * b.unitCostSen) });
      still -= take;
    }
    // Residual (stock drifted below the return qty) — ledger-only, no batch
    // mutation, valued at the return's own unit cost. Mirrors stock-adjustments.
    if (still > 0) {
      const unit = roundUnitPriceSen(Number(it.unit_cost_sen ?? it.unitCostSen ?? 0));
      plan.push({ batchId: "", qty: still, unitCostSen: unit, totalCostSen: Math.round(still * unit) });
    }

    for (const layer of plan) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO cost_ledger (id, date, type, itemType, itemId, batchId,
               qty, direction, unitCostSen, totalCostSen, refType, refId, notes)
             VALUES (?, ?, 'ADJUSTMENT', 'RM', ?, ?, ?, 'OUT', ?, ?, 'PURCHASE_RETURN', ?, ?)`,
          )
          .bind(
            `cl-pr-${returnId}-${ledgerN++}`,
            today,
            rm.id,
            layer.batchId || null,
            layer.qty,
            layer.unitCostSen,
            layer.totalCostSen,
            returnId,
            `Purchase Return — goods returned to supplier${layer.batchId ? "" : " (residual, no batch)"}`,
          ),
      );
    }
    stmts.push(
      db.prepare("UPDATE raw_materials SET balanceQty = balanceQty - ? WHERE id = ?").bind(qty, rm.id),
    );
    for (const layer of plan) {
      if (!layer.batchId) continue;
      stmts.push(
        db.prepare("UPDATE rm_batches SET remainingQty = remainingQty - ? WHERE id = ?").bind(layer.qty, layer.batchId),
      );
    }
    reversedItems++;
  }
  // Idempotency + status flip in the SAME atomic batch as the stock moves.
  stmts.push(
    db.prepare("UPDATE purchase_returns SET status = 'STOCK_OUT', updated_at = ? WHERE id = ?").bind(now, returnId),
  );
  await db.batch(stmts);
  if (notMoved.length === 0) return { ok: true, reversedItems };
  const stockNote = `Stock was not changed for ${notMoved.join("; ")}. If these goods are counted in stock, correct the count under Stock Adjustments.`;
  return { ok: true, reversedItems, stockNote };
}

// ---------------------------------------------------------------------------
// Slice 3 — supplier Debit Note + AP. Owner 2026-07-30. Once a return's stock is
// reversed (STOCK_OUT), issuing the DN debits the supplier: it reduces our AP
// AND posts a balanced GL journal. The GL posting is the SAFE kind — it reuses
// the source PI's OWN accounts: DR the PI's AP-control account, CR the PI's main
// expense/inventory account, both = the DN amount. Because it uses the accounts
// the PI actually posted to and both legs equal the same amount, the journal is
// balanced by construction (no invented accounts, no rounding drift). The
// supplier's balance and the ledger move together or not at all: without a live
// invoice (purchase-return-claim.ts) or without a posting to reverse the note is
// refused and nothing changes. A return whose invoice was cancelled and billed
// again moves to the new invoice with its note. One transaction, with the return
// and the invoices locked; fires only from STOCK_OUT, flips to DN_ISSUED.
export async function ensureSupplierDebitNoteTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS supplier_debit_notes (
         id TEXT PRIMARY KEY, note_number TEXT, purchase_return_id TEXT,
         supplier_id TEXT, supplier_name TEXT, purchase_invoice_id TEXT,
         amount_sen INTEGER, status TEXT NOT NULL DEFAULT 'ISSUED',
         created_by TEXT, org_id TEXT, created_at TEXT )`,
    )
    .run();
}

export async function nextSupplierDnNo(db: D1Database): Promise<string> {
  // The Malaysia month, like every other document number (#1247, P2).
  return nextMonthlyNumber(db, { table: "supplier_debit_notes", column: "note_number" }, `SDN-${mytYymm()}-`);
}

export type IssueDebitNoteResult =
  | { ok: false; error: string }
  | { ok: true; noteNumber: string; amountSen: number; piNo: string; movedFromPiId?: string };

export async function issuePurchaseReturnDebitNote(
  db: D1Database,
  returnId: string,
  orgId: string | null,
  actorUserId: string | null,
): Promise<IssueDebitNoteResult> {
  await ensurePurchaseReturnTables(db);
  await ensureSupplierDebitNoteTable(db);
  return inOneTransaction(db, (tx) => issueDebitNote(tx, returnId, orgId, actorUserId));
}

async function issueDebitNote(
  db: D1Database,
  returnId: string,
  orgId: string | null,
  actorUserId: string | null,
): Promise<IssueDebitNoteResult> {
  const header = await db
    .prepare(
      "SELECT * FROM purchase_returns WHERE id = ? AND (org_id = ? OR org_id IS NULL) FOR UPDATE",
    )
    .bind(returnId, orgId)
    .first<Record<string, unknown>>();
  if (!header) return { ok: false, error: "not found" };
  // The database hands the columns back camelCased; read both spellings.
  const field = (snake: string, camel: string): string => String(header[snake] ?? header[camel] ?? "").trim();
  if (field("debit_note_id", "debitNoteId")) return { ok: false, error: "a debit note was already issued" };
  if (String(header.status ?? "OPEN") !== "STOCK_OUT") {
    return { ok: false, error: "confirm the stock reversal first (must be STOCK_OUT)" };
  }
  const sourcePiId = field("purchase_invoice_id", "purchaseInvoiceId");
  // A GRN-sourced return (no PI) was never invoiced — there is no supplier AP to
  // debit, so no Debit Note is issued (the stock reversal already happened).
  // A no-invoice return (old document not in the ERP) is a stock-only return,
  // like a GRN one (owner 2026-11-30: "no need PI, standard GR").
  if (!sourcePiId) {
    return {
      ok: false,
      error: field("grn_id", "grnId")
        ? "this return is from a Goods Receipt (not invoiced) — no supplier Debit Note to issue"
        : "this return has no purchase invoice in the ERP — no supplier Debit Note to issue",
    };
  }
  const supplierId = field("supplier_id", "supplierId");
  const supplierName = field("supplier_name", "supplierName");
  const supplier = supplierId ? await db.prepare("SELECT id FROM suppliers WHERE id = ?").bind(supplierId).first<{ id: string }>() : null;
  if (!supplier) return { ok: false, error: "The supplier of this return is not in the ERP, so there is no balance to take the debit note off." };

  const items = (await db.prepare("SELECT * FROM purchase_return_items WHERE purchase_return_id = ?").bind(returnId).all<Record<string, unknown>>()).results ?? [];
  const goods = items.map(returnRowGoods).filter((g) => g.qty > 0);
  const source = await invoiceToClaimFrom(db, sourcePiId, supplierId, goods);
  if ("error" in source) return { ok: false, error: source.error };
  const { id: piId, piNo } = source.invoice;
  const claim = claimAgainst(goods, await loadReturnedGoods(db, piId, true), await loadChargedGoods(db, piId));
  if ("error" in claim) return { ok: false, error: `Invoice ${piNo}: ${claim.error}` };
  const { amountSen } = claim;
  if (!(amountSen > 0)) return { ok: false, error: "nothing to debit (0 amount)" };
  const posting = await loadInvoicePosting(db, piId);
  if (!posting) {
    return { ok: false, error: `Invoice ${piNo} has no entry in the accounts to reverse, so nothing was changed. Ask finance to post the invoice first, then issue the debit note.` };
  }
  const { apCode, expenseCode, orgId: org } = posting;
  if (await ledgerHasSource(db, org, "purchase_return", returnId)) {
    return { ok: false, error: "This return already has an entry in the accounts, so nothing was changed. Ask finance to check it." };
  }

  const now = new Date().toISOString();
  const dnId = `sdn-${crypto.randomUUID().slice(0, 8)}`;
  // Two notes for different suppliers in the same instant: the second takes the next number (doc-no-guard.ts).
  await holdDocNoLock(db, "supplier_debit_notes");
  const noteNumber = await withDocNoRetry(async () => {
    const noteNumber = await nextSupplierDnNo(db);
    const stmts: D1PreparedStatement[] = docNoGuardStatements(db, "supplier_debit_notes", noteNumber);

    // GL — reverse the PI's posting via its OWN accounts (balanced by construction).
    const legs: LedgerEntryInput[] = [
      { id: `lje-${crypto.randomUUID().slice(0, 12)}`, sourceType: "purchase_return", sourceId: returnId, legNo: 1, accountCode: apCode, debitSen: amountSen, creditSen: 0, description: `${noteNumber} · AP debit (goods returned)`, actorUserId, orgId: org },
      { id: `lje-${crypto.randomUUID().slice(0, 12)}`, sourceType: "purchase_return", sourceId: returnId, legNo: 2, accountCode: expenseCode, debitSen: 0, creditSen: amountSen, description: `${noteNumber} · purchase return`, actorUserId, orgId: org },
    ];
    const { statements: ls } = await buildJournalEntryStatements(db, org, legs, { docDate: todayYmdMY() });
    stmts.push(...ls);

    // AP subledger — reduce what we owe the supplier by the DN amount.
    stmts.push(
      db.prepare("UPDATE suppliers SET outstandingSen = outstandingSen - ? WHERE id = ?").bind(amountSen, supplierId),
    );
    // The DN document.
    stmts.push(
      db
        .prepare(
          `INSERT INTO supplier_debit_notes
             (id, note_number, purchase_return_id, supplier_id, supplier_name,
              purchase_invoice_id, amount_sen, status, created_by, org_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'ISSUED', ?, ?, ?)`,
        )
        .bind(dnId, noteNumber, returnId, supplierId, supplierName, piId, amountSen, actorUserId, org, now),
    );
    // Stamp the return + flip status (idempotency), on the invoice the note works against.
    stmts.push(
      db.prepare("UPDATE purchase_returns SET debit_note_id = ?, status = 'DN_ISSUED', purchase_invoice_id = ?, pi_no = ?, updated_at = ? WHERE id = ?").bind(dnId, piId, piNo, now, returnId),
    );

    await db.batch(stmts);
    return noteNumber;
  });
  return { ok: true, noteNumber, amountSen, piNo, ...(piId === sourcePiId ? {} : { movedFromPiId: sourcePiId }) };
}

const overCap = (name: string, qty: number, label: string, cap: number, already: number): string =>
  `Line "${name}": returning ${qty} would exceed what was ${label} (${cap}, already returned ${already}).`;

// HK-0096 — a return can never send back more than came in. Cumulative across
// every return already raised on the same source line:
//   • per GRN line : returns made from the GRN <= its UNBILLED part (accepted -
//                    invoiced); billed goods go back from the invoice, else
//                    loadGrnReturnedBeforeBilling would shrink what the PI may bill
//   • per PI line  : all returns on it <= the qty that invoice line billed
//   • a line of THIS invoice also names its GRN line. Those goods are billed, so
//     the unbilled cap is not theirs: all returns of that GRN line on this
//     invoice <= what this invoice bills of it
//   • per GRN line, billed or not: every earlier return, off the receipt or off
//     any invoice, plus this one <= accepted. Goods leave once, and an edited or
//     re-billed invoice has new line ids, so it is counted by the receipt line
// sourcePiId is the invoice the return is raised from, null for a GRN or
// no-document return. A line counts as billed only if that invoice holds it
// with the same GRN line, never on the request's say-so.
// Lines with no source id (a free-typed line) have nothing to cap against here;
// purchase-return-unlinked.ts holds invoice lines that name no receipt line.
// Returns the error text, or null when every line fits.
export async function checkPurchaseReturnQty(
  db: D1Database,
  items: PRCreateItem[],
  sourcePiId: string | null,
): Promise<string | null> {
  const billed = new Set<PRCreateItem>();
  if (sourcePiId) {
    for (const it of items) {
      if (!it.grnItemId || !it.purchaseInvoiceItemId) continue;
      const line = await db
        .prepare("SELECT grn_item_id FROM purchase_invoice_items WHERE id = ? AND pi_id = ?")
        .bind(String(it.purchaseInvoiceItemId), sourcePiId)
        .first<{ grnItemId?: string | number | null; grn_item_id?: string | number | null }>();
      if (String(line?.grnItemId ?? line?.grn_item_id ?? "") === String(it.grnItemId)) billed.add(it);
    }
  }
  const sum = (key: "grnItemId" | "purchaseInvoiceItemId", from: PRCreateItem[]) => {
    const m = new Map<string, { qty: number; name: string }>();
    for (const it of from) {
      const id = it[key];
      const qty = Number(it.quantity) || 0;
      if (!id || qty <= 0) continue;
      const prev = m.get(String(id));
      m.set(String(id), { qty: roundReturnQty((prev?.qty ?? 0) + qty), name: prev?.name ?? (it.materialName || "line") });
    }
    return m;
  };
  const offGrnOnly = " AND purchase_return_id IN (SELECT id FROM purchase_returns WHERE COALESCE(purchase_invoice_id, '') = '')";
  const checks: Array<[Map<string, { qty: number; name: string }>, string, string, string, string]> = [
    [sum("grnItemId", items.filter((it) => !billed.has(it))), "SELECT acceptedQty - COALESCE(invoiced_qty, 0) AS cap FROM grn_items WHERE id = ?", "grn_item_id", "received and not yet billed (return billed goods from the invoice)", offGrnOnly],
    [sum("grnItemId", items), "SELECT acceptedQty AS cap FROM grn_items WHERE id = ?", "grn_item_id", "received", ""],
    [sum("purchaseInvoiceItemId", items), "SELECT qty AS cap FROM purchase_invoice_items WHERE id = ?", "purchase_invoice_item_id", "invoiced", ""],
  ];
  for (const [want, capSql, col, label, priorFilter] of checks) {
    for (const [id, { qty, name }] of want) {
      const src = await db.prepare(capSql).bind(id).first<{ cap: number | null }>();
      if (!src) continue; // unknown source line — nothing to cap against
      const prior = await db
        .prepare(`SELECT COALESCE(SUM(quantity), 0) AS qty FROM purchase_return_items WHERE ${col} = ?${priorFilter}`)
        .bind(id)
        .first<{ qty: number | null }>();
      const cap = roundReturnQty(src.cap);
      const already = roundReturnQty(prior?.qty);
      if (roundReturnQty(already + qty) <= cap) continue;
      const hold = priorFilter ? await draftHold(db, { grnItemIds: [id] }, null) : "";
      return overCap(name, qty, label, cap, already) + hold;
    }
  }
  for (const [grnItemId, { qty, name }] of sum("grnItemId", [...billed])) {
    const invoice = await db
      .prepare("SELECT COALESCE(SUM(qty), 0) AS cap FROM purchase_invoice_items WHERE pi_id = ? AND grn_item_id = ?")
      .bind(sourcePiId, grnItemId)
      .first<{ cap: number | null }>();
    const prior = await db
      .prepare("SELECT COALESCE(SUM(quantity), 0) AS qty FROM purchase_return_items WHERE grn_item_id = ? AND purchase_return_id IN (SELECT id FROM purchase_returns WHERE purchase_invoice_id = ?)")
      .bind(grnItemId, sourcePiId)
      .first<{ qty: number | null }>();
    const cap = roundReturnQty(invoice?.cap);
    const already = roundReturnQty(prior?.qty);
    if (roundReturnQty(already + qty) > cap) return overCap(name, qty, "invoiced", cap, already);
  }
  return null;
}

// A return with no PI / GRN in the ERP (old paper invoice or PO, owner
// 2026-11-30). Lines are typed by hand, so each must name a real raw material
// (confirm skips an unknown code without a word) and carry a cost > 0 (owner:
// typed by hand from the old invoice). Source-line ids are dropped: there is
// no ERP line to cap against or give receivedQty back to.
// Returns the error text, or the cleaned lines (name taken from the master).
export async function resolveManualReturnLines(
  db: D1Database,
  orgId: string | null,
  items: PRCreateItem[],
): Promise<{ error: string } | { items: PRCreateItem[] }> {
  const out: PRCreateItem[] = [];
  for (const it of items) {
    const code = String(it.materialCode ?? "").trim();
    if (!code) return { error: "Every line needs a material." };
    const rm = await db
      .prepare("SELECT itemCode, description FROM raw_materials WHERE itemCode = ? AND orgId = ? LIMIT 1")
      .bind(code, orgId)
      .first<{ itemCode: string; description: string | null }>();
    if (!rm) return { error: `Material "${code}" is not in the material master.` };
    if (!(Number(it.unitCostSen) > 0)) return { error: `Line "${code}": type the unit cost from the old invoice (more than 0).` };
    out.push({
      materialCode: rm.itemCode,
      materialName: rm.description || it.materialName || "",
      supplierSku: it.supplierSku ?? null,
      quantity: it.quantity,
      unitCostSen: it.unitCostSen,
      problem: it.problem ?? "",
    });
  }
  return { items: out };
}

// HK-0096 — grn_items.id → qty returned off the GRN BEFORE it was billed (a
// return with no purchase invoice). issuePurchaseReturnDebitNote refuses a DN
// for such a return ("never invoiced"), so the only place the supplier's
// credit can land is a smaller invoice: these units come off what a PI may
// still bill. Fails soft to "nothing returned" before the tables exist.
export async function loadGrnReturnedBeforeBilling(
  db: D1Database,
  grnItemIds: Array<string | number>,
): Promise<Map<string, number>> {
  const ids = [...new Set(grnItemIds.map(String).filter(Boolean))];
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  try {
    const res = await db
      .prepare(
        `SELECT pri.grn_item_id AS "grnItemId", COALESCE(SUM(pri.quantity), 0) AS "qty"
           FROM purchase_return_items pri
           JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
          WHERE COALESCE(pr.purchase_invoice_id, '') = ''
            AND pri.grn_item_id IN (${ids.map(() => "?").join(", ")})
          GROUP BY pri.grn_item_id`,
      )
      .bind(...ids)
      .all<{ grnItemId: string; qty: number }>();
    for (const r of res.results ?? []) out.set(String(r.grnItemId), Number(r.qty) || 0);
  } catch {
    /* purchase_return tables not created yet — nothing returned */
  }
  return out;
}

// T-006 R6 — the PO line each GRN line received against (explicit po_item_id;
// a legacy line without one has no PO link to give back to) and whether its
// GRN is posted (only a posted receipt added to the PO's receivedQty).
async function loadGrnLinePoLinks(
  db: D1Database,
  grnItemIds: string[],
): Promise<Map<string, { poId: string | null; poItemId: string | null; posted: boolean }>> {
  const out = new Map<string, { poId: string | null; poItemId: string | null; posted: boolean }>();
  if (grnItemIds.length === 0) return out;
  const res = await db
    .prepare(
      `SELECT gi.id AS "id", gi.po_id AS "linePoId", gi.po_item_id AS "poItemId",
              g.poId AS "grnPoId", g.status AS "status"
         FROM grn_items gi JOIN grns g ON g.id = gi.grnId
        WHERE gi.id::text IN (${grnItemIds.map(() => "?").join(", ")})`,
    )
    .bind(...grnItemIds)
    .all<{ id: string | number; linePoId?: string | null; poItemId?: string | null; grnPoId?: string | null; status?: string | null }>();
  for (const r of res.results ?? []) {
    out.set(String(r.id), {
      poId: (r.linePoId || r.grnPoId || "").trim() || null,
      poItemId: (r.poItemId ?? "").trim() || null,
      posted: ["POSTED", "CONFIRMED"].includes(String(r.status ?? "").toUpperCase()),
    });
  }
  return out;
}

export type CreatePurchaseReturnResult =
  | { ok: true; id: string; returnNo: string; poIds: string[] }
  | { ok: false; error: string };

// Write a Purchase Return header + its item snapshot, and (T-006 R6) give the
// PO line back what the return sends out, so replacement goods can be
// received against it (PO 100, receive 100, return 20 → received 80 → 30
// more may come in under the 110% ceiling). No ledger movement (slice 1).
// `poIds` are the purchase orders whose status the caller must recompute.
//
// grn_items.invoiced_qty is deliberately NOT written back: the invoice still
// bills these units and the supplier's credit is the debit note, so lowering
// it let the same goods be billed twice (BUG-2026-09-24-184, staging).
export async function createPurchaseReturn(
  db: D1Database,
  input: PRCreateInput,
): Promise<CreatePurchaseReturnResult> {
  await ensurePurchaseReturnTables(db);
  const items = input.items.filter((it) => {
    const q = Number(it.quantity);
    return Number.isFinite(q) && q > 0; // skip zero/blank lines
  });
  const links = await loadGrnLinePoLinks(db, [
    ...new Set(items.map((it) => String(it.grnItemId ?? "")).filter(Boolean)),
  ]);
  // A return off a receipt that never posted would take back a receivedQty
  // that was never added — and goods that never arrived cannot go back.
  if ([...links.values()].some((l) => !l.posted)) {
    return { ok: false, error: "Only a received (POSTED) goods receipt can be returned." };
  }
  const id = genPurchaseReturnId();
  let returnNo = await nextPurchaseReturnNo(db);
  const now = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];
  const poIds = new Set<string>();
  // H3 B2: the batch opens with the numbering lock + "still free" check
  // (doc-no-guard.ts); on a clash the number is re-read and both swapped.
  const headerInsert = (no: string): D1PreparedStatement =>
    db
    .prepare(
      `INSERT INTO purchase_returns
         (id, return_no, purchase_invoice_id, pi_no, grn_id, grn_no,
          supplier_id, supplier_name, status, resolution, reason, notes,
          returned_at, created_by, created_at, updated_at, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      no,
      input.purchaseInvoiceId ?? "",
      input.piNo ?? "",
      input.grnId ?? "",
      input.grnNo ?? "",
      input.supplierId ?? "",
      input.supplierName ?? "",
      input.resolution ?? "REFUND",
      input.reason ?? "",
      input.notes ?? "",
      now,
      input.createdBy ?? null,
      now,
      now,
      input.orgId ?? null,
    );
  stmts.push(...docNoGuardStatements(db, "purchase_returns", returnNo), headerInsert(returnNo));
  for (const it of items) {
    const qty = roundReturnQty(it.quantity);
    const unit = roundUnitPriceSen(Number(it.unitCostSen ?? 0));
    stmts.push(db
      .prepare(
        `INSERT INTO purchase_return_items
           (id, purchase_return_id, purchase_invoice_item_id, material_code,
            material_name, supplier_sku, grn_item_id, quantity, unit_cost_sen,
            line_total_sen, problem)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        genItemId(),
        id,
        it.purchaseInvoiceItemId ?? null,
        it.materialCode ?? null,
        it.materialName ?? "",
        it.supplierSku ?? null,
        it.grnItemId ?? null,
        qty,
        unit,
        Math.round(qty * unit),
        it.problem ?? "",
      ));
    const link = links.get(String(it.grnItemId ?? ""));
    if (link?.poItemId) {
      // Clamped so an edge never drives the counter negative.
      stmts.push(db
        .prepare("UPDATE purchase_order_items SET receivedQty = GREATEST(0, ROUND(CAST(receivedQty - ? AS NUMERIC), 6)) WHERE id = ?")
        .bind(qty, link.poItemId));
      if (link.poId) poIds.add(link.poId);
    }
  }
  // One batch: the return and the PO counter it moves land together.
  await withDocNoRetry(async (tryNo) => {
    if (tryNo > 0) {
      returnNo = await nextPurchaseReturnNo(db);
      stmts.splice(0, 3, ...docNoGuardStatements(db, "purchase_returns", returnNo), headerInsert(returnNo));
    }
    await db.batch(stmts);
  });
  return { ok: true, id, returnNo, poIds: [...poIds] };
}

/**
 * The request's lines with their receipt line and material taken from the invoice line each one names. Taken from the
 * request, a line could name no receipt line, or another one, and the same goods would go back twice.
 */
async function resolveInvoiceReturnLines(
  db: D1Database,
  piId: string,
  items: PRCreateItem[],
): Promise<{ error: string } | { items: PRCreateItem[] }> {
  const stored = new Map((await loadPiItemsForReturn(db, piId)).map((l) => [l.purchaseInvoiceItemId, l]));
  const out: PRCreateItem[] = [];
  for (const it of items) {
    const line = stored.get(String(it.purchaseInvoiceItemId ?? ""));
    if (!line) return { error: `Line "${it.materialName || it.materialCode || "line"}" is not on this invoice any more. Pick the invoice again to load its lines.` };
    out.push({ ...it, grnItemId: line.grnItemId, materialCode: line.materialCode, materialName: line.materialName, supplierSku: line.supplierSku });
  }
  return { items: out };
}

/**
 * The limits and the save in one transaction. The source invoice and the
 * receipt lines are locked first, so of two returns saved in the same instant
 * the second waits and then counts the first; the same for an invoice being
 * cancelled meanwhile.
 */
export async function createCheckedPurchaseReturn(
  db: D1Database,
  request: PRCreateInput,
): Promise<CreatePurchaseReturnResult> {
  await ensurePurchaseReturnTables(db);
  const piId = request.purchaseInvoiceId || null;
  return inOneTransaction(db, async (tx) => {
    let input = request;
    if (piId) {
      const blocked = piReturnBlockedError((await lockInvoices(tx, [piId]))[0]?.status);
      if (blocked) return { ok: false, error: blocked };
      const resolved = await resolveInvoiceReturnLines(tx, piId, request.items);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      input = { ...request, items: resolved.items };
    }
    const receiptLines = [...new Set(input.items.map((it) => String(it.grnItemId ?? "")).filter(Boolean))];
    if (receiptLines.length > 0) {
      await lockReceiptLines(tx, receiptLines).all();
    }
    // Two returns with no receipt line in common would not wait for each other above; from here they do.
    await holdDocNoLock(tx, "purchase_returns");
    const over = await checkPurchaseReturnQty(tx, input.items, piId);
    if (over) return { ok: false, error: over };
    if (piId) {
      const claim = claimAgainst(input.items.map(returnedGoods), await loadReturnedGoods(tx, piId, false), await loadChargedGoods(tx, piId));
      if ("error" in claim) return { ok: false, error: claim.error };
    }
    const twice = await checkUnlinkedReturns(tx, input);
    if (twice) return { ok: false, error: twice };
    return createPurchaseReturn(tx, input);
  });
}

/**
 * The inverse of createPurchaseReturn's give-back, for deleting an OPEN
 * return: put back the receivedQty each GRN-linked line took off its PO line.
 * Without it a deleted return left the PO line under-received, so the same
 * goods could be received (and stocked) again. Append the statements to the
 * delete's own batch; recompute the status of `poIds` after it.
 */
export async function purchaseReturnRestoreStatements(
  db: D1Database,
  returnId: string,
): Promise<{ statements: D1PreparedStatement[]; poIds: string[] }> {
  const res = await db
    .prepare("SELECT grn_item_id AS \"grnItemId\", quantity FROM purchase_return_items WHERE purchase_return_id = ?")
    .bind(returnId)
    .all<{ grnItemId: string | null; quantity: number }>();
  const rows = (res.results ?? []).filter((r) => r.grnItemId && Number(r.quantity) > 0);
  const links = await loadGrnLinePoLinks(db, [...new Set(rows.map((r) => String(r.grnItemId)))]);
  const statements: D1PreparedStatement[] = [];
  const poIds = new Set<string>();
  for (const r of rows) {
    const link = links.get(String(r.grnItemId));
    if (!link?.poItemId) continue;
    statements.push(db
      .prepare("UPDATE purchase_order_items SET receivedQty = ROUND(CAST(receivedQty + ? AS NUMERIC), 6) WHERE id = ?")
      .bind(Number(r.quantity), link.poItemId));
    if (link.poId) poIds.add(link.poId);
  }
  return { statements, poIds: [...poIds] };
}
