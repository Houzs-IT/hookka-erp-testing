// ---------------------------------------------------------------------------
// session-token-hash.ts — user_sessions.token and worker_tokens.token hold
// "h1:" + hex(SHA-256(token)); only the browser or phone holds the token.
// The token is random (122+ bits), so no salt and no new secret.
//
// Change-over: look-ups match the hash and, for a row written before this, the
// token as it was; such a row is rewritten to the hash the first time it is
// used. A value that already looks like a stored hash is never matched as is.
// ---------------------------------------------------------------------------

export const SESSION_HASH_PREFIX = "h1:";

export async function sessionRowKey(token: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${SESSION_HASH_PREFIX}${hex}`;
}

/** The two values a presented token may be stored as. */
export async function sessionLookupKeys(token: string): Promise<[string, string]> {
  const hashed = await sessionRowKey(token);
  return [hashed, token.startsWith(SESSION_HASH_PREFIX) ? hashed : token];
}

/** A stored value (either form) in its hashed form. */
export async function normalizeStoredSessionToken(stored: string): Promise<string> {
  return stored.startsWith(SESSION_HASH_PREFIX) ? stored : sessionRowKey(stored);
}

/** Rewrites a row found in the old form. Best-effort: it works either way. */
export async function hashStoredToken(
  db: D1Database,
  table: "user_sessions" | "worker_tokens",
  token: string,
): Promise<void> {
  if (token.startsWith(SESSION_HASH_PREFIX)) return;
  try {
    await db.prepare(`UPDATE ${table} SET token = ? WHERE token = ?`).bind(await sessionRowKey(token), token).run();
  } catch {
    /* tried again on the next use */
  }
}
