// ---------------------------------------------------------------------------
// reset-token.ts — password_reset_tokens keeps a SHA-256 of the token, never
// the token itself (#1764 security review). The emailed link carries the raw
// token; the table holds "sha256:<hex>", so a read of the table (a backup, a
// log) cannot be turned into a working reset link.
//
// The outbox is a different matter: when the direct send fails, forgot-
// password queues the email WITH its link (the drain has to deliver it), so
// email_outbox can hold a live link for up to an hour. The outbox log shows it
// masked to everyone but a Mail Center admin (mail-outbox-mask.ts), and the AI
// connector never reads the outbox. The admin set-password email (users.ts)
// queues a no-link fallback instead.
//
// Transition: rows written before this change hold the raw token (forgot-
// password, 1 hour). The reset lookup tries the hash first, then the raw value
// — but never a value that itself looks like a stored hash, so the hashes in
// the table can't be replayed as tokens.
// ---------------------------------------------------------------------------
export const RESET_HASH_PREFIX = "sha256:";

export async function hashResetToken(raw: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return RESET_HASH_PREFIX + Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The stored values a presented token may match: its hash, and (transition) the legacy raw row. */
export async function resetTokenCandidates(presented: string): Promise<string[]> {
  if (!presented || presented.startsWith(RESET_HASH_PREFIX)) return [];
  return [await hashResetToken(presented), presented];
}

/** Every link for this address that has not been used stops working. */
export async function retireResetTokens(db: D1Database, email: string): Promise<void> {
  await db
    .prepare("UPDATE password_reset_tokens SET usedAt = ? WHERE LOWER(email) = LOWER(?) AND usedAt IS NULL")
    .bind(new Date().toISOString(), email)
    .run();
}
