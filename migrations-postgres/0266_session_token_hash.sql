-- Session tokens hashed at rest (security follow-up to PR #1768, 2026-12-16).
-- user_sessions.token holds "h1:" || hex(SHA-256(token)) instead of the token
-- the browser presents (src/api/lib/session-token-hash.ts).
--
-- RUN ORDER — nobody is signed out:
--   1. Deploy the code first. It writes hashed rows and looks a session up by
--      its hash OR (for rows written before) by the raw token.
--   2. Then run this statement. It converts every remaining raw row in place to
--      the hash the code computes (same SHA-256 over the UTF-8 token, lowercase
--      hex), so every open session keeps working.
-- Idempotent: rows already hashed are skipped. Safe to run more than once.
-- KV session cache keys are sha256(token) already, so cached entries stay valid.
-- Down: none (a hash cannot be turned back into a token). To sign everyone out
-- instead, DELETE FROM user_sessions — not needed for this change.
UPDATE user_sessions
   SET token = 'h1:' || encode(sha256(convert_to(token, 'UTF8')), 'hex')
 WHERE token NOT LIKE 'h1:%';
