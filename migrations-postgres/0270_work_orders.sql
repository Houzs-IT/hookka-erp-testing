-- ---------------------------------------------------------------------------
-- 0270 — Production Order document (PRD-YYMM-NNN)
--
-- The record of what src/api/lib/work-order-tables.ts applies at runtime:
-- migrations do not run on deploy. Rules: docs/PRODUCTION-ORDER-MODULE.md.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS work_orders (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_no TEXT NOT NULL,
  barcode_token TEXT NOT NULL UNIQUE,
  dept_code TEXT NOT NULL,
  source TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  due_date TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  created_by_name TEXT,
  sent_at TEXT,
  sent_by_name TEXT,
  cancelled_at TEXT,
  cancelled_by_name TEXT,
  UNIQUE (org_id, order_no),
  UNIQUE (org_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_work_orders_dept ON work_orders (org_id, dept_code, created_at);

CREATE TABLE IF NOT EXISTS work_order_lines (
  work_order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  line_key TEXT NOT NULL,
  wip_code TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  part_name TEXT NOT NULL DEFAULT '',
  size_label TEXT NOT NULL DEFAULT '',
  fabric_code TEXT NOT NULL DEFAULT '',
  special TEXT NOT NULL DEFAULT '',
  spec_json TEXT,
  PRIMARY KEY (work_order_id, line_no)
);

CREATE TABLE IF NOT EXISTS work_order_cards (
  work_order_id TEXT NOT NULL,
  job_card_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  production_order_id TEXT NOT NULL,
  is_stock INTEGER NOT NULL DEFAULT 0,
  qty INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  closed_reason TEXT,
  added_status TEXT NOT NULL CHECK (added_status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED')),
  stamped_sent INTEGER NOT NULL DEFAULT 0,
  in_spare INTEGER NOT NULL DEFAULT 0,
  spare_round INTEGER NOT NULL DEFAULT 0,
  adjustment_id TEXT,
  claim_id TEXT,
  claimed_at TEXT,
  PRIMARY KEY (work_order_id, job_card_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_work_order_active_card
  ON work_order_cards (job_card_id) WHERE active = 1;

CREATE INDEX IF NOT EXISTS idx_work_order_cards_card ON work_order_cards (job_card_id);

CREATE INDEX IF NOT EXISTS idx_work_order_cards_po ON work_order_cards (production_order_id);

CREATE TABLE IF NOT EXISTS work_order_scans (
  org_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, request_id)
);
