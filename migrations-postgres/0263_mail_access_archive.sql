-- #1764 follow-up (2026-12-15): mailbox grants kept as data when an account is
-- disabled through the AI connector (src/api/lib/mail-provision.ts).
-- Record of the schema: it also reaches each environment through ensureArchive
-- (a once-per-isolate guarded self-apply of the same statements).
-- Down: none needed (additive only; never DROP — the rows are kept as data).
CREATE TABLE IF NOT EXISTS email_address_access_archive (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL DEFAULT 'hookka',
  address_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT,
  created_by TEXT,
  archived_at TEXT NOT NULL,
  restored_at TEXT,
  grant_id TEXT,
  address_owner TEXT
);
ALTER TABLE email_address_access_archive ADD COLUMN IF NOT EXISTS grant_id TEXT;
ALTER TABLE email_address_access_archive ADD COLUMN IF NOT EXISTS address_owner TEXT;
CREATE INDEX IF NOT EXISTS ix_email_access_archive_user ON email_address_access_archive (user_id, restored_at);
