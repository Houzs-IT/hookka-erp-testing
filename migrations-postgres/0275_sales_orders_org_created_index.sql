-- S-1: the Sales list reads one page of one company, newest first.
-- Deploys do not replay this file; ensurePendingMigrations in
-- src/api/routes/sales-orders/_helpers.ts applies it at runtime.
CREATE INDEX IF NOT EXISTS idx_sales_orders_org_created
  ON sales_orders (org_id, created_at DESC, id DESC);
