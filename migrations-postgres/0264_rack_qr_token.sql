-- HK-02 (security audit 2026-12-15): the public rack scan page (/r/<x>) now
-- resolves a rack ONLY by an unguessable 64-hex token, never by its plain id.
-- Tokens are minted lazily by the authed POST /api/warehouse/rack-qr-tokens.
-- Record of the schema: it also reaches each environment through
-- ensureRackQrTokenColumn (src/api/lib/rack-qr-token.ts), a guarded runtime
-- self-apply of the same statements.
-- Down: none needed (additive only).
ALTER TABLE rack_locations ADD COLUMN IF NOT EXISTS qr_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_rack_locations_qr_token ON rack_locations (qr_token);
