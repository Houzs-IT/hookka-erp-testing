-- HK-08 review (2026-12-16): server-side 2FA hardening.
--   users.totp_last_step   — the last 30-second TOTP step accepted for the user;
--                            a code from the same or an older step is refused
--                            (no replay).
--   users.privileged_since — when the account was given SUPER_ADMIN / ADMIN /
--                            FINANCE; a promotion after the rollout means 2FA
--                            must be set up at the next sign-in.
--   totp_attempts          — the atomic per-user code-attempt counter
--                            (15-minute window), counted only after the
--                            password step is proven.
-- Also self-applied at runtime by ensureTotpGuardSchema
-- (src/api/lib/totp-guard.ts). Down: none needed (additive only).
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS privileged_since TEXT;
-- totp_reenroll_until: after a recovery-code sign-in, until when the person
-- may set up a new authenticator / turn 2FA off themselves (single-use).
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_reenroll_until TEXT;
-- totp_pending_*: a 2FA setup in progress. The new secret (stored like
-- totp_secret) waits here until the person proves a code; only then is it
-- swapped in. Until then the existing 2FA and recovery codes stay in force.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_expires TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_recovery TEXT;
CREATE TABLE IF NOT EXISTS totp_attempts (
  user_id TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  attempts INTEGER NOT NULL
);
