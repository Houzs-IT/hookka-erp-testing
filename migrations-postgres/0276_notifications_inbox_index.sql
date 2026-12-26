-- The bell list and unread count read one person's rows, newest first.
-- Deploys do not replay this file; ensureInboxIndex in
-- src/api/routes/notifications.ts applies it at runtime.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_notifications_inbox
  ON notifications (org_id, user_id, is_read, created_at DESC);
