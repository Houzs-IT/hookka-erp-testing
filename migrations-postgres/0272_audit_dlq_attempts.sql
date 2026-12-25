-- audit_dlq.attempts: tries so far; audit-replay.ts gives up after 10.
-- Record only: audit-replay.ts applies this at runtime (deploys do not run migrations).
ALTER TABLE audit_dlq ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
