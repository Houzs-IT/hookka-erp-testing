-- BUG-2026-12-25-895: revenue reports look up each production order's invoice price.
-- Deploys do not replay this file; src/api/lib/invoice-po-link.ts applies it at runtime.
CREATE INDEX IF NOT EXISTS idx_invoice_items_production_order_id
  ON invoice_items (production_order_id);
