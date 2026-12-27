-- A fixed end time for sessions signed in with the "Remember me" rule (owner 2026-12-27).
-- The API adds both columns itself at the first such sign-in; this file is the record.
-- NULL means a session from before: the rule it was signed in under still applies.
-- Reversal: ALTER TABLE ... DROP COLUMN (sessions that had an end then follow the old rule).
ALTER TABLE worker_tokens ADD COLUMN IF NOT EXISTS expires_at BIGINT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS fixed_end BOOLEAN;
