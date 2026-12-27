-- idempotency_keys: one row per save that carries an Idempotency-Key (lib/idempotency.ts),
--   so a retry gets the first answer. Kept 24 hours.
-- ref_versions: one row per reference table (lib/ref-cache.ts), changed by every write
--   to it, so a stored list is never served after a save.
-- Both were keys in Cloudflare KV, where every save waited for them (2026-12-27).
-- Additive and safe to run twice. Record only: the API creates both tables itself
-- (deploys do not run migrations).
-- Reversal: DROP TABLE IF EXISTS idempotency_keys; DROP TABLE IF EXISTS ref_versions;
CREATE TABLE IF NOT EXISTS idempotency_keys (
  k TEXT PRIMARY KEY,
  body_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  status INTEGER,
  body TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS ref_versions (
  table_name TEXT PRIMARY KEY,
  version TEXT NOT NULL
);
