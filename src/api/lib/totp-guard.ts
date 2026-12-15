// ---------------------------------------------------------------------------
// totp-guard.ts — the server-side rules around two-factor sign-in (HK-08 and
// its 2026-12-16 review).
//
//   1. Policy: who MUST have 2FA, and from when (totpSeverity).
//   2. Setup-only sessions: a privileged account that must set 2FA up gets a
//      session that can do nothing but set it up (SETUP_SESSION_PREFIX; the
//      allow-list is enforced in auth-middleware.ts).
//   3. Second-factor checks shared by every route that accepts a code:
//      replay-proof TOTP (a used 30-second step is never accepted again),
//      atomic single-use recovery codes, and an atomic, fail-closed attempt
//      counter in the database.
//   4. Single-use pending-2FA tokens (claimPendingTotpToken).
//
// Runtime DDL (migrations do not run on deploy) is self-applied here and
// mirrored by migrations-postgres/0265_totp_hardening.sql.
// ---------------------------------------------------------------------------
import { memoizeSelfApply, runSelfApply } from "./self-apply";
import { verifyRecoveryCode, _internals } from "./totp";
import { verifyPassword } from "./password";
import { hashPendingToken, ensureTotpPendingTable } from "./totp-pending";

type Db = D1Database;

// ----- 1. Policy -----------------------------------------------------------

/** Roles that must use 2FA (the finding: "at least SUPER_ADMIN and FINANCE"). */
export const TOTP_PRIVILEGED_ROLES: ReadonlySet<string> = new Set(["SUPER_ADMIN", "ADMIN", "FINANCE"]);
/** The day the login gate came back on (HK-08). */
export const TOTP_ROLLOUT_START_MS = Date.parse("2026-12-15T00:00:00.000Z");
/** Accounts that were already privileged then have this long to set 2FA up. */
export const TOTP_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
export const TOTP_GRACE_END_MS = TOTP_ROLLOUT_START_MS + TOTP_GRACE_MS;

export type TotpPolicyUser = {
  role?: string | null;
  totpEnrolledAt?: string | null;
  createdAt?: string | null;
  privilegedSince?: string | null;
  privileged_since?: string | null;
};

export function isPrivilegedRole(role: unknown): boolean {
  return TOTP_PRIVILEGED_ROLES.has(String(role ?? "").toUpperCase());
}

/**
 * What a sign-in without 2FA must do:
 *   null   — nothing (not privileged, or already enrolled);
 *   "soft" — privileged, inside the grace window: a dismissible prompt;
 *   "hard" — must set 2FA up before using the app: account created, or
 *            promoted to a privileged role, on/after the rollout; or any
 *            privileged account once the grace window has ended.
 */
export function totpSeverity(user: TotpPolicyUser, nowMs: number = Date.now()): "soft" | "hard" | null {
  if (!isPrivilegedRole(user.role)) return null;
  if (user.totpEnrolledAt) return null;
  const createdMs = user.createdAt ? Date.parse(user.createdAt) : NaN;
  const promoted = user.privilegedSince ?? user.privileged_since ?? null;
  const promotedMs = promoted ? Date.parse(promoted) : NaN;
  if (Number.isFinite(createdMs) && createdMs >= TOTP_ROLLOUT_START_MS) return "hard";
  if (Number.isFinite(promotedMs) && promotedMs >= TOTP_ROLLOUT_START_MS) return "hard";
  if (nowMs >= TOTP_GRACE_END_MS) return "hard";
  return "soft";
}

// ----- 2. Setup-only sessions ---------------------------------------------

/** A session token starting with this can only set 2FA up. */
export const SETUP_SESSION_PREFIX = "setup2fa_";
/** A setup-only session lives this long. */
export const SETUP_SESSION_TTL_MS = 30 * 60 * 1000;

export function isSetupSessionToken(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith(SETUP_SESSION_PREFIX);
}

export function newSessionToken(scope: "full" | "setup"): string {
  const t = crypto.randomUUID();
  return scope === "setup" ? `${SETUP_SESSION_PREFIX}${t}${crypto.randomUUID()}` : t;
}

/** The only API paths a setup-only session may call. */
export const SETUP_SESSION_PATHS: readonly string[] = [
  "/api/auth/totp/setup-start",
  "/api/auth/totp/setup-confirm",
  "/api/auth/me",
  "/api/auth/logout",
];

export function setupSessionAllows(path: string): boolean {
  const p = path.replace(/\/+$/, "");
  return SETUP_SESSION_PATHS.includes(p);
}

// ----- runtime DDL ---------------------------------------------------------

let ddlPromise: Promise<void> | null = null;

/** users.totp_last_step, users.privileged_since and the attempt counter. */
export function ensureTotpGuardSchema(db: Db): Promise<void> {
  return memoizeSelfApply(
    () => ddlPromise,
    (p) => {
      ddlPromise = p;
    },
    () =>
      runSelfApply(db, "totp-guard", [
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS privileged_since TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_reenroll_until TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_expires TEXT",
        "ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_recovery TEXT",
        `CREATE TABLE IF NOT EXISTS totp_attempts (
           user_id TEXT PRIMARY KEY,
           window_start TEXT NOT NULL,
           attempts INTEGER NOT NULL
         )`,
      ]),
  );
}

// ----- 3. Second-factor checks ----------------------------------------------

export const TOTP_MAX_ATTEMPTS = 10;
export const TOTP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Count one code attempt for `userId`, atomically, in the database. Returns
 * the count in the current window. THROWS when the counter cannot be written
 * — callers must refuse (fail closed). Call it only AFTER the pending token
 * (the password step) has been verified, so nobody can lock an account out
 * without its password.
 */
export async function countTotpAttempt(db: Db, userId: string, nowMs: number = Date.now()): Promise<number> {
  await ensureTotpGuardSchema(db);
  const now = new Date(nowMs).toISOString();
  const windowFloor = new Date(nowMs - TOTP_ATTEMPT_WINDOW_MS).toISOString();
  const row = await db
    .prepare(
      `INSERT INTO totp_attempts (user_id, window_start, attempts) VALUES (?, ?, 1)
       ON CONFLICT (user_id) DO UPDATE SET
         attempts = CASE WHEN totp_attempts.window_start < ? THEN 1 ELSE totp_attempts.attempts + 1 END,
         window_start = CASE WHEN totp_attempts.window_start < ? THEN EXCLUDED.window_start ELSE totp_attempts.window_start END
       RETURNING attempts`,
    )
    .bind(userId, now, windowFloor, windowFloor)
    .first<{ attempts: number | string }>();
  if (!row) throw new Error("totp attempt counter returned no row");
  return Number(row.attempts);
}

export async function clearTotpAttempts(db: Db, userId: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM totp_attempts WHERE user_id = ?").bind(userId).run();
  } catch {
    /* best-effort: the window expires on its own */
  }
}

/** The 30-second step a 6-digit code belongs to (±window), or null. */
export async function matchTotpStep(
  secretBase32: string,
  code: string,
  windowSteps: number = 1,
  nowMs: number = Date.now(),
): Promise<number | null> {
  const trimmed = (code || "").trim();
  if (!/^\d{6}$/.test(trimmed)) return null;
  let secret: Uint8Array;
  try {
    secret = _internals.base32Decode(secretBase32);
  } catch {
    return null;
  }
  const step = Math.floor(nowMs / 1000 / 30);
  let found: number | null = null;
  for (let w = -windowSteps; w <= windowSteps; w++) {
    const candidate = await _internals.hotp(secret, step + w, 6);
    let diff = 0;
    for (let i = 0; i < 6; i++) diff |= candidate.charCodeAt(i) ^ trimmed.charCodeAt(i);
    if (diff === 0 && found === null) found = step + w;
  }
  return found;
}

/**
 * Accept a TOTP step for `userId` at most once: only a step NEWER than the
 * last one accepted. Atomic (one conditional UPDATE … RETURNING), so two
 * requests racing with the same code cannot both pass.
 */
export async function claimTotpStep(db: Db, userId: string, step: number): Promise<boolean> {
  await ensureTotpGuardSchema(db);
  const row = await db
    .prepare(
      `UPDATE users SET totp_last_step = ?
        WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)
        RETURNING id`,
    )
    .bind(step, userId, step)
    .first();
  return !!row;
}

type SecondFactorUser = {
  id: string;
  totpSecret?: string | null;
  totpRecoveryHashes?: string | null;
};

/**
 * Burn one recovery code atomically: the hash list is swapped only if it is
 * still the list we read (compare-and-swap), so the same code cannot be used
 * by two racing requests.
 */
export async function consumeRecoveryCode(db: Db, user: SecondFactorUser, code: string): Promise<boolean> {
  const raw = user.totpRecoveryHashes ?? null;
  if (!raw) return false;
  let hashes: string[];
  try {
    hashes = JSON.parse(raw) as string[];
  } catch {
    return false;
  }
  const idx = await verifyRecoveryCode(user.id, code, hashes);
  if (idx < 0) return false;
  const remaining = hashes.filter((_, i) => i !== idx);
  const row = await db
    .prepare(
      `UPDATE users SET totpRecoveryHashes = ?
        WHERE id = ? AND totpRecoveryHashes = ?
        RETURNING id`,
    )
    .bind(JSON.stringify(remaining), user.id, raw)
    .first();
  return !!row;
}

/**
 * The one check for "is this a valid second factor for this user, right now":
 * a 6-digit TOTP (replay-proof) or, when allowed, a recovery code (single-use).
 */
export async function verifySecondFactor(
  db: Db,
  user: SecondFactorUser,
  code: string,
  opts: { allowRecovery?: boolean; nowMs?: number } = {},
): Promise<{ ok: boolean; method?: "totp" | "recovery" }> {
  const trimmed = String(code ?? "").trim().toUpperCase();
  if (!trimmed || !user.totpSecret) return { ok: false };
  if (/^\d{6}$/.test(trimmed)) {
    const step = await matchTotpStep(user.totpSecret, trimmed, 1, opts.nowMs);
    if (step === null) return { ok: false };
    return (await claimTotpStep(db, user.id, step)) ? { ok: true, method: "totp" } : { ok: false };
  }
  if (opts.allowRecovery === false) return { ok: false };
  return (await consumeRecoveryCode(db, user, trimmed)) ? { ok: true, method: "recovery" } : { ok: false };
}

/** Step-up: the signed-in user re-enters their password. */
export async function verifyStepUpPassword(
  db: Db,
  userId: string,
  password: unknown,
): Promise<boolean> {
  if (typeof password !== "string" || !password) return false;
  const row = await db
    .prepare("SELECT passwordHash FROM users WHERE id = ?")
    .bind(userId)
    .first<{ passwordHash?: string; passwordhash?: string }>();
  const hash = row?.passwordHash ?? row?.passwordhash;
  if (!hash) return false;
  return verifyPassword(password, hash);
}

// ----- 4. Single-use pending-2FA tokens ------------------------------------

/**
 * Burn THIS pending token for THIS user, atomically (DELETE … RETURNING).
 * True only for the one request that wins; a second request carrying the same
 * token gets false. Call it after the code verified, before issuing a session.
 */
export async function claimPendingTotpToken(db: Db, userId: string, token: string | undefined): Promise<boolean> {
  if (!token) return false;
  await ensureTotpPendingTable(db);
  const row = await db
    .prepare("DELETE FROM totp_pending_logins WHERE token_hash = ? AND user_id = ? RETURNING token_hash")
    .bind(await hashPendingToken(token), userId)
    .first();
  return !!row;
}

/**
 * Record that `userId` was just given a privileged role (HK-08 review), so
 * totpSeverity treats the account as "must set 2FA up now" rather than letting
 * it ride the rollout grace window. Call it when a role change moves an
 * account from a non-privileged role into SUPER_ADMIN / ADMIN / FINANCE.
 */
export async function markPrivilegedSince(db: Db, userId: string, nowMs: number = Date.now()): Promise<void> {
  await ensureTotpGuardSchema(db);
  await db
    .prepare("UPDATE users SET privileged_since = ? WHERE id = ?")
    .bind(new Date(nowMs).toISOString(), userId)
    .run();
}

// ----- 5. Self-service recovery (HK-08 re-review) ---------------------------
//
// A person who signs in with a RECOVERY code (phone lost) gets a short window
// in which they may set up a new authenticator or turn 2FA off themselves,
// with their password — without needing another recovery code. Otherwise the
// last Super Admin who uses up their codes would lock everyone out (Reset 2FA
// cannot target yourself). The grant is single-use and audited by the caller.

/** How long after a recovery-code sign-in the person may re-enroll. */
export const RECOVERY_REENROLL_MS = 15 * 60 * 1000;

export async function grantRecoveryReenroll(db: Db, userId: string, nowMs: number = Date.now()): Promise<void> {
  await ensureTotpGuardSchema(db);
  await db
    .prepare("UPDATE users SET totp_reenroll_until = ? WHERE id = ?")
    .bind(new Date(nowMs + RECOVERY_REENROLL_MS).toISOString(), userId)
    .run();
}

/** Burn the grant atomically; true only if it was live. */
export async function claimRecoveryReenroll(db: Db, userId: string, nowMs: number = Date.now()): Promise<boolean> {
  await ensureTotpGuardSchema(db);
  const row = await db
    .prepare(
      `UPDATE users SET totp_reenroll_until = NULL
        WHERE id = ? AND totp_reenroll_until IS NOT NULL AND totp_reenroll_until > ?
        RETURNING id`,
    )
    .bind(userId, new Date(nowMs).toISOString())
    .first();
  return !!row;
}

/** Is the recovery-sign-in window open? (Read only; the swap burns it.) */
export async function recoveryReenrollLive(db: Db, userId: string, nowMs: number = Date.now()): Promise<boolean> {
  await ensureTotpGuardSchema(db);
  const row = await db
    .prepare("SELECT totp_reenroll_until AS ru FROM users WHERE id = ?")
    .bind(userId)
    .first<{ ru?: string | null }>();
  return !!row?.ru && row.ru > new Date(nowMs).toISOString();
}

// ----- 6. Pending setup (HK-08 re-review #3) --------------------------------
//
// Starting a 2FA setup never touches the live secret. The new secret waits in
// totp_pending_secret until the person proves a code from it; the confirm then
// swaps it in with fresh recovery codes in ONE conditional UPDATE. Abandoning a
// setup therefore leaves the account exactly as it was — the old authenticator
// and recovery codes keep working, and the account never drops to password-only.

/** How long a started setup may be confirmed. */
export const TOTP_PENDING_SETUP_MS = 30 * 60 * 1000;

export async function startPendingSetup(
  db: Db,
  userId: string,
  secret: string,
  recoveryHashesJson: string | null,
  nowMs: number = Date.now(),
): Promise<void> {
  await ensureTotpGuardSchema(db);
  await db
    .prepare(
      "UPDATE users SET totp_pending_secret = ?, totp_pending_expires = ?, totp_pending_recovery = ? WHERE id = ?",
    )
    .bind(secret, new Date(nowMs + TOTP_PENDING_SETUP_MS).toISOString(), recoveryHashesJson, userId)
    .run();
}

/** The live pending setup, or null when none was started or it has expired. */
export async function readPendingSetup(
  db: Db,
  userId: string,
  nowMs: number = Date.now(),
): Promise<{ secret: string; recoveryHashesJson: string | null } | null> {
  await ensureTotpGuardSchema(db);
  const row = await db
    .prepare(
      "SELECT totp_pending_secret AS ps, totp_pending_expires AS pe, totp_pending_recovery AS pr FROM users WHERE id = ?",
    )
    .bind(userId)
    .first<{ ps?: string | null; pe?: string | null; pr?: string | null }>();
  if (!row?.ps || !row.pe || !(row.pe > new Date(nowMs).toISOString())) return null;
  return { secret: row.ps, recoveryHashesJson: row.pr ?? null };
}

/**
 * Swap the pending secret in, atomically: only if it is still the one the code
 * was checked against, not expired, and — for an account that already has 2FA —
 * only inside a live recovery-sign-in window (burned here). True on success.
 */
export async function commitPendingSetup(
  db: Db,
  userId: string,
  secret: string,
  recoveryHashesJson: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  await ensureTotpGuardSchema(db);
  const nowIso = new Date(nowMs).toISOString();
  const row = await db
    .prepare(
      `UPDATE users SET totpSecret = totp_pending_secret, totpEnrolledAt = ?, totpRecoveryHashes = ?,
              totp_pending_secret = NULL, totp_pending_expires = NULL, totp_pending_recovery = NULL,
              totp_reenroll_until = NULL
        WHERE id = ? AND totp_pending_secret = ? AND totp_pending_expires > ?
          AND (totpEnrolledAt IS NULL OR totp_reenroll_until > ?)
        RETURNING id`,
    )
    .bind(nowIso, recoveryHashesJson, userId, secret, nowIso, nowIso)
    .first();
  return !!row;
}

/**
 * Turn 2FA off for one account: the live secret, enrolment and recovery codes,
 * any setup in progress and any recovery-sign-in window — in ONE statement, so
 * a setup-confirm cannot land between two writes and switch a pending secret
 * back on after the reset (HK-08 re-review #4). totp_last_step is kept: it
 * only ever refuses replays.
 */
export async function clearAllTotp(db: Db, userId: string): Promise<void> {
  await ensureTotpGuardSchema(db);
  await db
    .prepare(
      `UPDATE users SET totpSecret = NULL, totpEnrolledAt = NULL, totpRecoveryHashes = NULL,
              totp_pending_secret = NULL, totp_pending_expires = NULL, totp_pending_recovery = NULL,
              totp_reenroll_until = NULL
        WHERE id = ?`,
    )
    .bind(userId)
    .run();
}
