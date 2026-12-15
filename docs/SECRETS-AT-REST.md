# Secrets at rest: TOTP secrets and session tokens

> **Last verified: 2026-12-16** (branch `fix/security-secrets-at-rest`): written against `src/api/lib/totp-secret-crypto.ts`, `src/api/lib/session-token-hash.ts`, `src/api/routes/auth-totp.ts` and migration `0266_session_token_hash.sql` at this commit.

Two values that work as login credentials used to sit in the database in clear text: the two-factor secret (`users.totp_secret`) and the browser session token (`user_sessions.token`). Anyone who read the table or a backup could produce 2FA codes or reuse a session. Both are now protected.

## 1. TOTP secrets: AES-256-GCM

- **Format:** `v1:<iv>:<ciphertext>` (base64url). The key is the Worker secret `TOTP_ENCRYPTION_KEY`, which must be base64 of 32 random bytes. The user id is bound in as authenticated data, so a value copied onto another user's row does not decrypt.
- **Writes always encrypt** (`/enroll`, `/setup-start`). If the key is missing or malformed, a new 2FA setup is refused with 503 "temporarily unavailable". This is fail closed.
- **Reads accept both forms.** A value without `v1:` is legacy plaintext and is used as is. A `v1:` value that cannot be opened (no key, wrong key, tampered) fails the code check.
- **One-time conversion of existing rows:** `POST /api/auth/totp/admin/encrypt-secrets` (Super Admin only).
  - Body `{ "dryRun": true }` counts the rows first.
  - `{}` converts them in one batch of compare-and-set writes, then reports `legacyRemaining`.
  - It is idempotent: a second run converts 0.
  - Every run writes an audit row `totp.secrets-encrypted` with counts only.

### Rollout

1. Generate a key once, for example with `openssl rand -base64 32`, and store it with `wrangler pages secret put TOTP_ENCRYPTION_KEY` in each environment. Keep a copy in the password manager. **Losing the key disables every encrypted 2FA secret.** Those users then need Reset 2FA.
2. Deploy.
3. As Super Admin, call the endpoint with `dryRun`, then without.
4. Check `SELECT COUNT(*) FROM users WHERE totp_secret IS NOT NULL AND totp_secret NOT LIKE 'v1:%'` returns 0.

## 2. Session tokens: SHA-256

- The browser keeps the random token in its HttpOnly cookie. The table keeps only `h1:` + hex(SHA-256(token)) (`sessionRowKey`).
- The token is random enough that an unsalted hash is safe.
- A cookie value that itself starts with `h1:` is only ever matched through its own hash, so a leaked hash cannot be used as a session.
- The "Signed-in devices" ids and the KV session cache are derived from the hash. The cache key was already `sha256(token)`, so existing cache entries stay valid.

### Migration choice: nobody is signed out

The alternative was to delete every session at deploy, which signs everyone out at once. We chose the transition instead:

1. **Deploy the code.** New sessions are written hashed. Lookups, logout, sliding refresh and the device list accept either the hash or, for older rows, the raw token (`sessionLookupKeys`).
2. **Run `migrations-postgres/0266_session_token_hash.sql`.** It hashes the remaining raw rows in place with the same SHA-256 the code uses, and is idempotent. From then on no raw token is left in the table. Every open session keeps working, because its hash now matches.
3. **Follow-up:** once `SELECT COUNT(*) FROM user_sessions WHERE token NOT LIKE 'h1:%'` stays 0, remove the raw fallback from `sessionLookupKeys`.

If the migration is never run, nothing breaks. Raw rows simply stay raw until they expire or the user logs out.

The same pattern was already used for password-reset tokens (`lib/reset-token.ts`).
