-- users.totp_last_step: the last 30-second two-step code step accepted for the
-- person, so a code works once (lib/totp-guard.ts).
-- Additive and safe to run twice. Record only: totp-guard.ts adds the column at
-- runtime (deploys do not run migrations).
-- Reversal: ALTER TABLE users DROP COLUMN IF EXISTS totp_last_step;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
