// ---------------------------------------------------------------------------
// login-guard.ts — wrong passwords counted per ACCOUNT, beside the per
// email-and-address limiter in rate-limit.ts.
//
// Policy: LOGIN_FAIL_MAX failed passwords inside LOGIN_FAIL_WINDOW_MS lock the
// account's password step until that window ends. Unknown emails are counted
// the same way. A successful sign-in or a new password clears the count. The
// key is a SHA-256 of the lower-cased email; the address is not stored.
//
// A counter that cannot be read or written allows the attempt, as the KV
// limiter does: the sign-in needs the same database, and the per-address
// limiter still applies.
// ---------------------------------------------------------------------------
import { memoizeSelfApply, runSelfApply } from "./self-apply";

type Db = D1Database;

export const LOGIN_FAIL_MAX = 20;
export const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;

let ddlPromise: Promise<void> | null = null;

export function ensureLoginGuardSchema(db: Db): Promise<void> {
  return memoizeSelfApply(
    () => ddlPromise,
    (p) => {
      ddlPromise = p;
    },
    () =>
      runSelfApply(db, "login-guard", [
        `CREATE TABLE IF NOT EXISTS login_failures (
           account_key TEXT PRIMARY KEY,
           window_start TEXT NOT NULL,
           failures INTEGER NOT NULL
         )`,
      ]),
  );
}

/** The counter key for an email: "e1:" + hex(SHA-256(lower-cased, trimmed email)). */
export async function loginAccountKey(email: string): Promise<string> {
  const norm = email.trim().toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(norm));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `e1:${hex}`;
}

/** True when the account has reached LOGIN_FAIL_MAX failures in the current window. */
export async function isLoginLocked(db: Db, key: string, nowMs: number = Date.now()): Promise<boolean> {
  try {
    await ensureLoginGuardSchema(db);
    const row = await db
      .prepare("SELECT window_start, failures FROM login_failures WHERE account_key = ?")
      .bind(key)
      .first<{ window_start: string; failures: number | string }>();
    if (!row) return false;
    const floor = new Date(nowMs - LOGIN_FAIL_WINDOW_MS).toISOString();
    return row.window_start >= floor && Number(row.failures) >= LOGIN_FAIL_MAX;
  } catch (err) {
    console.warn("[login-guard] lock check failed, allowing:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

/** Count one failed password for `key`, atomically. Returns the count in the window (0 on error). A window longer than a day would be pruned early. */
export async function recordLoginFailure(db: Db, key: string, nowMs: number = Date.now(), windowMs: number = LOGIN_FAIL_WINDOW_MS): Promise<number> {
  try {
    await ensureLoginGuardSchema(db);
    const now = new Date(nowMs).toISOString();
    const floor = new Date(nowMs - windowMs).toISOString();
    const row = await db
      .prepare(
        `INSERT INTO login_failures (account_key, window_start, failures) VALUES (?, ?, 1)
         ON CONFLICT (account_key) DO UPDATE SET
           failures = CASE WHEN login_failures.window_start < ? THEN 1 ELSE login_failures.failures + 1 END,
           window_start = CASE WHEN login_failures.window_start < ? THEN EXCLUDED.window_start ELSE login_failures.window_start END
         RETURNING failures`,
      )
      .bind(key, now, floor, floor)
      .first<{ failures: number | string }>();
    if (Math.random() < 0.02) {
      await db
        .prepare("DELETE FROM login_failures WHERE window_start < ?")
        .bind(new Date(nowMs - PRUNE_AFTER_MS).toISOString())
        .run()
        .catch(() => undefined);
    }
    return row ? Number(row.failures) : 0;
  } catch (err) {
    console.warn("[login-guard] failure count failed:", err instanceof Error ? err.message : String(err));
    return 0;
  }
}

export async function clearAccountSignInBlock(db: Db, email: string): Promise<void> {
  await clearLoginFailures(db, await loginAccountKey(email));
}

export async function clearLoginFailures(db: Db, key: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM login_failures WHERE account_key = ?").bind(key).run();
  } catch {
    /* best-effort: the window expires on its own */
  }
}
