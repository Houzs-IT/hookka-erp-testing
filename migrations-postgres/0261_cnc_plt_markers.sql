-- HK-0036 rework (2026-11-30): a bedframe .plt is attached to the Fab Cut cards
-- the user ticked (same Sent time + colour), not to an export batch.
-- Record only: the table reaches each environment through ensureCutListTables
-- (src/api/lib/cnc-cut-list.ts, awaited by the /api/cnc-cut-list middleware).
-- 0260's cnc_cut_batches / cnc_cut_items / cnc_cut_markers are no longer
-- self-applied or read. They are left in place (no DROP) on staging.
-- Down: DROP TABLE cnc_plt_markers;
CREATE TABLE IF NOT EXISTS cnc_plt_markers (
  id TEXT PRIMARY KEY, org_id TEXT NOT NULL, sent_at TEXT, colour TEXT NOT NULL DEFAULT '',
  job_card_ids TEXT NOT NULL DEFAULT '[]', file_name TEXT NOT NULL, storage_key TEXT NOT NULL,
  metres DOUBLE PRECISION, size_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded_at TEXT NOT NULL, uploaded_by TEXT);
CREATE INDEX IF NOT EXISTS idx_cnc_plt_markers_org ON cnc_plt_markers (org_id, uploaded_at);
