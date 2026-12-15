// ---------------------------------------------------------------------------
// session-token-hash.ts — user_sessions.token holds a SHA-256 of the token.
//
// The browser keeps the random token (HttpOnly cookie). The database keeps
// only "h1:" + hex(SHA-256(token)), so a leaked table or backup cannot be
// replayed as a session. The token is 122+ bits of randomness, so a plain
// (unsalted) hash is enough: there is nothing to brute-force.
//
// MIGRATION (no forced sign-out — see docs/SECRETS-AT-REST.md):
//   1. This code writes only hashed rows, and LOOKS UP both forms: the hash,
//      and — for rows written before this change — the raw token.
//   2. migrations-postgres/0266_session_token_hash.sql hashes the old rows in
//      place (idempotent). After it has run, no raw token is left in the table.
//   3. A later change removes the raw-token fallback (legacyLookupKey).
// A cookie value that itself starts with "h1:" is never matched raw, so a
// leaked hash cannot be presented as a session.
// ---------------------------------------------------------------------------

export const SESSION_HASH_PREFIX = "h1:";

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** What is stored in user_sessions.token for a token the browser holds. */
export async function sessionRowKey(token: string): Promise<string> {
  return `${SESSION_HASH_PREFIX}${await sha256Hex(token)}`;
}

/**
 * The two values a request token may match during the transition: its hash,
 * and the raw token for a row written before hashing. A token that looks like
 * a stored hash only ever matches through its own hash.
 */
export async function sessionLookupKeys(token: string): Promise<[string, string]> {
  const hashed = await sessionRowKey(token);
  return [hashed, token.startsWith(SESSION_HASH_PREFIX) ? hashed : token];
}

/** A user_sessions.token value (hashed or legacy raw) in hashed form. */
export async function normalizeStoredSessionToken(stored: string): Promise<string> {
  return stored.startsWith(SESSION_HASH_PREFIX) ? stored : sessionRowKey(stored);
}
