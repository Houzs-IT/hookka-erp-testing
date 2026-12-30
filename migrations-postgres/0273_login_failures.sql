-- login_failures: wrong passwords counted per account (lib/login-guard.ts).
-- account_key is a SHA-256 of the email, never the address.
-- Additive and safe to run twice. Record only: login-guard.ts creates the table
-- at runtime (deploys do not run migrations).
-- Reversal: DROP TABLE IF EXISTS login_failures;
CREATE TABLE IF NOT EXISTS login_failures (
  account_key TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  failures INTEGER NOT NULL
);
