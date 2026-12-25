-- 0270: finished dead stock. One row per production order that was put in as a
-- finished piece through Stock Adjustments. RECORD ONLY: migrations do not run on
-- deploy. Created at runtime by ensureDeadStockTable (src/api/lib/dead-stock-marks.ts).

CREATE TABLE IF NOT EXISTS dead_stock_orders (
     po_id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     product_code TEXT NOT NULL,
     in_use INTEGER NOT NULL DEFAULT 0 CONSTRAINT dead_stock_one_owner CHECK (in_use IN (0, 1)),
     in_adjustment_id TEXT NOT NULL,
     out_adjustment_id TEXT,
     created_at TEXT NOT NULL,
     created_by TEXT,
     created_by_name TEXT
   );

CREATE INDEX IF NOT EXISTS idx_dead_stock_orders_shelf ON dead_stock_orders (org_id, in_use);
