// ---------------------------------------------------------------------------
// stock-orders.ts — schema + constants for make-to-stock orders (DEV-05 / PRD
// T-014).
//
// WHY ITS OWN ENSURE, AND NOT production-orders' ensurePendingMigrations
//   That round is shared by the WIP cascade, which wraps it in a try/catch and
//   keeps going WITHOUT its idempotency guard when it throws (the 2026-05-12
//   wip_cascade_log incident). Seeding a row there means one unexpected INSERT
//   failure silently degrades a cascade that has nothing to do with stock
//   orders — tests/wip-quantity-drift.test.mjs catches exactly that, a replayed
//   transition applying twice. A seed belongs with the one endpoint that needs
//   it, not in a round every production write pays for.
//
// Deploys do not replay migration files in this repo, so this is the
// load-bearing copy of migrations-postgres/0251. Keep the two in step.
// ---------------------------------------------------------------------------
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { runSelfApply, memoizeSelfApply } from "./self-apply";

/**
 * The one internal customer every make-to-stock order is booked against
 * (owner 2026-09-07 — "stock orders sit under one internal customer rather
 * than a blank one").
 *
 * The endpoint used to bind the empty string into sales_orders.customer_id,
 * which is NOT NULL REFERENCES customers(id). That only survived because D1
 * does not enforce foreign keys; Supabase Postgres does. A real row makes the
 * write legal — and makes the order VISIBLE to the delivery note's
 * one-customer check, which builds its set from non-empty customer ids only
 * and therefore never conflicted on a blank one.
 */
export const STOCK_CUSTOMER_ID = "cust-factory-stock";
export const STOCK_CUSTOMER_NAME = "Factory Stock";

let _mig: Promise<void> | null = null;

/**
 * Must be awaited at the top of any handler that writes a stock order, before
 * the first INSERT that binds is_stock or STOCK_CUSTOMER_ID.
 *
 * Throws on a non-benign failure and drops the memo so the next request
 * retries, rather than remembering a failed round as done.
 */
export function ensureStockOrderSchema(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => _mig,
    (p) => {
      _mig = p;
    },
    () =>
      runSelfApply(db, "stock-orders", [
        "ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS is_stock BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE production_orders ADD COLUMN IF NOT EXISTS is_stock BOOLEAN NOT NULL DEFAULT FALSE",
        // 0252 — the stock order this production order was BORN against, kept
        // for life. salesOrderId is then free to move to the customer who is
        // allocated the goods, and "still unallocated" is simply
        // `sales_order_id = stock_origin_so_id` — one column, no second state
        // flag to drift out of step with the first. It also keeps the
        // provenance an invoice needs: this piece came from stock.
        "ALTER TABLE production_orders ADD COLUMN IF NOT EXISTS stock_origin_so_id TEXT",
        // The archive twins. fetchFilteredPOs reads
        // `SELECT *, '' AS archivedAt FROM production_orders UNION ALL
        //  SELECT * FROM production_orders_archive` — a UNION whose two sides
        // must have the same column count, so a column added to one side only
        // breaks the archive branch outright.
        "ALTER TABLE production_orders_archive ADD COLUMN IF NOT EXISTS is_stock BOOLEAN NOT NULL DEFAULT FALSE",
        "ALTER TABLE production_orders_archive ADD COLUMN IF NOT EXISTS stock_origin_so_id TEXT",
        `INSERT INTO customers (id, code, name, is_active, credit_limit_sen, outstanding_sen)
           VALUES ('${STOCK_CUSTOMER_ID}', 'FACTORY-STOCK', '${STOCK_CUSTOMER_NAME}', 0, 0, 0)
           ON CONFLICT (id) DO NOTHING`,
      ]),
  );
}

// ---------------------------------------------------------------------------
// The rows of a stock order. Used by Create Stock PO (POST
// /api/production-orders/stock) and by the extra pieces of a work order
// (work-orders.ts), so a stock piece looks the same whoever opened it.
// ---------------------------------------------------------------------------
type Nullable<T> = T | null | undefined;
export type StockPiece = {
  productId: Nullable<string>;
  productCode: Nullable<string>;
  productName: Nullable<string>;
  itemCategory: Nullable<string>;
  sizeCode: Nullable<string>;
  sizeLabel: Nullable<string>;
  fabricCode: Nullable<string>;
  gapInches: Nullable<number>;
  divanHeightInches: Nullable<number>;
  legHeightInches: Nullable<number>;
  specialOrder: Nullable<string>;
};
export type StockCard = {
  id: string;
  departmentId: Nullable<string>;
  departmentCode: Nullable<string>;
  departmentName: Nullable<string>;
  sequence: number;
  dueDate: string;
  wipKey: Nullable<string>;
  wipCode: Nullable<string>;
  wipType: Nullable<string>;
  wipLabel: Nullable<string>;
  wipQty: number;
  prerequisiteMet: 0 | 1;
  estMinutes: Nullable<number>;
  category: Nullable<string>;
  productionTimeMinutes: Nullable<number>;
  branchKey: Nullable<string>;
};

/** The placeholder sales order and its one line. */
export function stockSalesOrderStatements(
  db: D1Database,
  o: {
    soId: string; itemId: string; sohNo: string; today: string; nowIso: string; dueDate: string;
    quantity: number; piece: StockPiece; reference: string; itemNotes: string;
  },
): D1PreparedStatement[] {
  const p = o.piece;
  return [
    db
      .prepare(
        `INSERT INTO sales_orders (id, customerPO, customerPOId, customerPODate,
            customerSO, customerSOId, reference, customerId, customerName,
            customerState, hubId, hubName, companySO, companySOId, companySODate,
            customerDeliveryDate, hookkaExpectedDD, hookkaDeliveryOrder,
            subtotalSen, totalSen, status, overdue, isStock, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        o.soId, "", "", "", "", "",
        o.reference,
        // customer_id is NOT NULL REFERENCES customers(id). The empty string this
        // used to bind only survived because D1 did not enforce foreign keys;
        // Postgres does. cust-factory-stock is created by the self-apply above.
        STOCK_CUSTOMER_ID,
        STOCK_CUSTOMER_NAME,
        "", null, null,
        o.sohNo, o.sohNo, o.today, o.dueDate, o.dueDate,
        "", 0, 0, "DRAFT", "PENDING", true,
        // The old note promised this row would be "renamed to the customer SO
        // when a real order lands". That renaming was never written, and is not
        // the design: the goods are handed over by an allocation record, and
        // this order stays what it is.
        "Make-to-stock order. Goods are handed to a customer order by allocation.",
        o.nowIso, o.nowIso,
      ),
    // Minimal SO item so downstream readers don't crash.
    db
      .prepare(
        `INSERT INTO sales_order_items (id, salesOrderId, lineNo, lineSuffix,
           productId, productCode, productName, itemCategory, sizeCode, sizeLabel,
           fabricCode, quantity, gapInches, divanHeightInches,
           divanPriceSen, legHeightInches, legPriceSen, specialOrder,
           specialOrderPriceSen, basePriceSen, unitPriceSen, lineTotalSen, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        o.itemId, o.soId, 1, "-01",
        p.productId, p.productCode, p.productName, p.itemCategory, p.sizeCode, p.sizeLabel,
        p.fabricCode, o.quantity, p.gapInches, p.divanHeightInches,
        0, p.legHeightInches, 0, p.specialOrder || "",
        0, 0, 0, 0, o.itemNotes,
      ),
  ];
}

/** One stock piece: its production order and its job cards. */
export function stockPieceStatements(
  db: D1Database,
  o: {
    poId: string; poNo: string; soId: string; sohNo: string; lineNo: number; quantity: number;
    piece: StockPiece; reference: string; notes: string; firstDept: string; today: string; nowIso: string;
    targetEndDate: string; cards: StockCard[];
  },
): D1PreparedStatement[] {
  const p = o.piece;
  return [
    db
      .prepare(
        `INSERT INTO production_orders (id, poNo, salesOrderId, salesOrderNo, lineNo,
           customerPOId, customerReference, customerName, customerState, companySOId,
           productId, productCode, productName, itemCategory, sizeCode, sizeLabel,
           fabricCode, quantity, gapInches, divanHeightInches, legHeightInches,
           specialOrder, notes, status, currentDepartment, progress, startDate,
           targetEndDate, completedDate, rackingNumber, stockedIn, isStock,
           stockOriginSoId, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        o.poId, o.poNo, o.soId, o.sohNo, o.lineNo,
        "", o.reference, STOCK_CUSTOMER_NAME, "", o.sohNo,
        p.productId, p.productCode, p.productName, p.itemCategory, p.sizeCode, p.sizeLabel,
        p.fabricCode, o.quantity, p.gapInches, p.divanHeightInches, p.legHeightInches,
        p.specialOrder || "", o.notes, "PENDING", o.firstDept, 0, o.today,
        o.targetEndDate, null, "", 0, true,
        o.soId, o.nowIso, o.nowIso,
      ),
    ...o.cards.map((jc) =>
      db
        .prepare(
          `INSERT INTO job_cards (id, productionOrderId, departmentId, departmentCode,
             departmentName, sequence, status, dueDate, wipKey, wipCode, wipType,
             wipLabel, wipQty, prerequisiteMet, pic1Id, pic1Name, pic2Id, pic2Name,
             completedDate, estMinutes, actualMinutes, category,
             productionTimeMinutes, overdue, rackingNumber, branchKey)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          jc.id, o.poId, jc.departmentId, jc.departmentCode,
          jc.departmentName, jc.sequence, "WAITING", jc.dueDate, jc.wipKey, jc.wipCode, jc.wipType,
          jc.wipLabel, jc.wipQty, jc.prerequisiteMet, null, "", null, "",
          null, jc.estMinutes, null, jc.category,
          // branchKey: the same BOM branch as the card this one is built from.
          jc.productionTimeMinutes, "PENDING", null, jc.branchKey ?? "",
        ),
    ),
  ];
}
