-- 0269: spare WIP. Finished floor pieces no order owns, with every movement and
-- every use on an order. RECORD ONLY: migrations do not run on deploy. The
-- tables are created at runtime by ensureSpareWipTables (src/api/lib/spare-wip-store.ts).

CREATE TABLE IF NOT EXISTS spare_wip (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_key TEXT NOT NULL,
     wip_code TEXT NOT NULL,
     wip_type TEXT NOT NULL DEFAULT '',
     category TEXT NOT NULL DEFAULT '',
     model TEXT NOT NULL DEFAULT '',
     product_code TEXT NOT NULL DEFAULT '',
     product_specific INTEGER NOT NULL DEFAULT 0,
     part_name TEXT NOT NULL DEFAULT '',
     dept_code TEXT NOT NULL DEFAULT '',
     size_code TEXT NOT NULL DEFAULT '',
     size_label TEXT NOT NULL DEFAULT '',
     any_size INTEGER NOT NULL DEFAULT 0,
     special TEXT NOT NULL DEFAULT '',
     fabric_code TEXT NOT NULL DEFAULT '',
     divan_height_inches DOUBLE PRECISION,
     total_height_inches DOUBLE PRECISION,
     auto_match INTEGER NOT NULL DEFAULT 0,
     qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (org_id, spare_key)
   );

CREATE INDEX IF NOT EXISTS idx_spare_wip_code ON spare_wip (org_id, wip_code);

CREATE TABLE IF NOT EXISTS spare_wip_moves (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     qty INTEGER NOT NULL,
     adjustment_id TEXT,
     use_id TEXT,
     sales_order_id TEXT,
     sales_order_no TEXT,
     po_id TEXT,
     po_no TEXT,
     reason TEXT,
     notes TEXT,
     source_type TEXT,
     source_ref TEXT,
     created_at TEXT NOT NULL,
     created_by TEXT,
     created_by_name TEXT
   );

CREATE INDEX IF NOT EXISTS idx_spare_wip_moves_spare ON spare_wip_moves (spare_id, created_at);

CREATE TABLE IF NOT EXISTS spare_wip_uses (
     id TEXT PRIMARY KEY,
     org_id TEXT NOT NULL,
     spare_id TEXT NOT NULL,
     wip_code TEXT NOT NULL,
     dept_code TEXT NOT NULL,
     qty INTEGER NOT NULL,
     sales_order_id TEXT NOT NULL,
     sales_order_no TEXT,
     po_id TEXT NOT NULL,
     po_no TEXT,
     wip_key TEXT NOT NULL DEFAULT '',
     target_card_id TEXT NOT NULL,
     target_label TEXT NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     closed_at TEXT,
     closed_reason TEXT
   );

CREATE INDEX IF NOT EXISTS idx_spare_wip_uses_po ON spare_wip_uses (po_id, active);

CREATE INDEX IF NOT EXISTS idx_spare_wip_uses_so ON spare_wip_uses (sales_order_id, active);

CREATE TABLE IF NOT EXISTS spare_wip_use_cards (
     use_id TEXT NOT NULL,
     job_card_id TEXT NOT NULL,
     active INTEGER NOT NULL DEFAULT 1,
     prior_status TEXT NOT NULL CHECK (prior_status = 'WAITING'),
     PRIMARY KEY (use_id, job_card_id)
   );

CREATE UNIQUE INDEX IF NOT EXISTS uniq_spare_wip_active_card
     ON spare_wip_use_cards (job_card_id) WHERE active = 1;

CREATE TABLE IF NOT EXISTS spare_wip_posts (
     org_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     lines_json TEXT NOT NULL,
     result_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (org_id, request_id)
   );
