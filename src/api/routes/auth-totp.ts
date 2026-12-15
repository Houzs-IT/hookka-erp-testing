// ---------------------------------------------------------------------------
// TOTP 2FA enrollment + verification routes (Phase C.6).
//
// Mounted at `/api/auth/totp` from worker.ts.
//
// Routes:
//   POST /enroll           — auth-required. Generates a fresh secret +
//                             recovery codes, returns the otpauth URL
//                             (the client draws the QR locally — the secret
//                             never goes to a third party) and the
//                             plaintext recovery codes (shown ONCE).
//                             Does NOT mark the user as enrolled — they
//                             must confirm by submitting a real code.
//   POST /verify           — auth-required. Body { code }. If TOTP code
//                             matches the in-flight (un-confirmed) secret,
//                             flips users.totpEnrolledAt to now. From here on
//                             the password-login path requires TOTP.
//   POST /login-verify     — PUBLIC. Body { userId, code, pendingToken }.
//                             Used right after /api/auth/login when the
//                             response was { totpRequired: true }. The
//                             pendingToken is that response's proof that the
//                             PASSWORD verified — without it this endpoint was
//                             a password-free login (BUG-2026-08-13-101).
//                             Issues a session on success.
//   POST /disable          — auth-required. Body { password }. Re-auth
//                             gate, then nulls out totp* columns.
//
// Pending-secret design: enrollment generates a secret, returns it, and
// stores it in users.totpSecret IMMEDIATELY but leaves totpEnrolledAt NULL.
// auth.ts only treats a user as TOTP-enrolled when totpEnrolledAt is non-null
// — so an aborted enrollment leaves a dangling secret that's harmless. A
// re-enrollment overwrites it. Recovery codes are generated at this stage
// too (they share the user's enrollment lifecycle).
// ---------------------------------------------------------------------------
import { Hono, type Context } from "hono";
import type { Env } from "../worker";
import {
  generateSecret,
  enrollUrl,
  generateRecoveryCodes,
  hashRecoveryCode,
} from "../lib/totp";
import { verifyPassword } from "../lib/password";
import { checkLoginRateLimit } from "../lib/rate-limit";
import {
  TOTP_MAX_ATTEMPTS,
  countTotpAttempt,
  clearTotpAttempts,
  verifySecondFactor,
  matchTotpStep,
  claimTotpStep,
  claimPendingTotpToken,
  verifyStepUpPassword,
  grantRecoveryReenroll,
  claimRecoveryReenroll,
  recoveryReenrollLive,
  startPendingSetup,
  readPendingSetup,
  commitPendingSetup,
  clearPendingSetup,
  isSetupSessionToken,
  newSessionToken,
} from "../lib/totp-guard";
import {
  readCookie,
  SESSION_COOKIE,
  invalidateSessionCache,
} from "../lib/auth-middleware";
import { emitAudit } from "../lib/audit";
import { stampSessionDevice } from "../lib/user-sessions";
import {
  sessionCookieHeader,
  csrfCookieHeader,
} from "../lib/session-cookie";
import {
  checkPendingTotpToken,
  consumePendingTotpToken,
} from "../lib/totp-pending";

const app = new Hono<Env>();

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOTP_ISSUER = "Hookka Manufacturing ERP";

type UserRow = {
  id: string;
  email: string;
  passwordHash: string;
  role: string;
  isActive: number;
  displayName: string | null;
  totpSecret: string | null;
  totpEnrolledAt: string | null;
  totpRecoveryHashes: string | null;
};

function ctxUserId(c: unknown): string | undefined {
  return (c as { get: (k: string) => unknown }).get("userId") as
    | string
    | undefined;
}

type Ctx = Context<Env>;

/**
 * HK-08 review: the code-attempt throttle — an ATOMIC counter in the database
 * (lib/totp-guard.ts countTotpAttempt). Fails CLOSED: if the counter cannot be
 * written, the attempt is refused.
 */
async function totpThrottle(c: Ctx, userId: string): Promise<Response | null> {
  let n: number;
  try {
    n = await countTotpAttempt(c.var.DB, userId);
  } catch (err) {
    console.warn(
      "[auth-totp] attempt counter failed — refusing:",
      err instanceof Error ? err.message : String(err),
    );
    return c.json(
      { success: false, error: "Sign-in service is busy right now — please try again in a moment." },
      503,
    );
  }
  if (n > TOTP_MAX_ATTEMPTS) {
    return c.json(
      { success: false, error: "Too many attempts. Please wait 15 minutes and try again." },
      429,
    );
  }
  return null;
}

/**
 * HK-08 review: step-up — the signed-in user re-enters their PASSWORD before
 * binding or confirming an authenticator, so a stolen / left-open session
 * cannot attach the thief's phone. Audited either way; throttled per user.
 */
async function requirePasswordStepUp(
  c: Ctx,
  userId: string,
  password: unknown,
  step: string,
): Promise<Response | null> {
  const rl = await checkLoginRateLimit(c, `stepup:${userId}`);
  if (rl) return rl;
  const ok = await verifyStepUpPassword(c.var.DB, userId, password);
  await emitAudit(c, {
    resource: "auth-totp",
    resourceId: userId,
    action: ok ? "totp.step-up" : "totp.step-up.fail",
    after: { step },
  }).catch(() => undefined);
  if (!ok) {
    return c.json(
      { success: false, error: "Enter your current password to continue.", stepUpRequired: true },
      // 403, not 401: the web client treats any 401 as "signed out".
      403,
    );
  }
  return null;
}

/** The session token this request came in on (cookie first, then bearer). */
function currentSessionToken(c: Ctx): string | null {
  const fromCookie = readCookie(c.req.header("cookie"), SESSION_COOKIE);
  if (fromCookie) return fromCookie;
  const m = (c.req.header("authorization") || "").match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

// ----- POST /api/auth/totp/enroll ------------------------------------------
// Auth-required. Body: {}.  Returns {otpauthUrl, recoveryCodes}.
app.post("/enroll", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  const enrollBody = (await c.req.json().catch(() => ({}))) as { password?: string };
  const enrollDenied = await requirePasswordStepUp(c, userId, enrollBody.password, "enroll");
  if (enrollDenied) return enrollDenied;

  const user = await c.var.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
  if (!user) return c.json({ success: false, error: "User not found" }, 404);

  // If the user is already enrolled, force them through /disable first.
  // Re-enrolling without disabling is dangerous — old recovery codes would
  // silently survive past the rotation otherwise.
  if (user.totpEnrolledAt) {
    return c.json(
      {
        success: false,
        error:
          "TOTP already enrolled. Use /api/auth/totp/disable first to rotate.",
      },
      409,
    );
  }

  const secret = generateSecret();
  const otpauth = enrollUrl(user.email, secret, TOTP_ISSUER);
  const { plaintext, hashes } = await generateRecoveryCodes(userId, 8);

  // Park the in-flight secret + recovery hashes as a PENDING setup. The live
  // columns are untouched until /verify proves a code (HK-08 re-review #3).
  await startPendingSetup(c.var.DB, userId, secret, JSON.stringify(hashes));

  // Sprint 2 task 5 — audit TOTP enrollment kickoff. Snapshot only the fact
  // that an enrollment started — never the secret or recovery codes.
  await emitAudit(c, {
    resource: "auth-totp",
    resourceId: userId,
    action: "totp.enroll-start",
  });

  return c.json({
    success: true,
    data: {
      otpauthUrl: otpauth,
      secret, // shown so users can type it manually if QR scan fails
      recoveryCodes: plaintext, // ⚠️ shown ONCE
    },
  });
});

// ----- POST /api/auth/totp/verify ------------------------------------------
// Auth-required. Body: {code}. Confirms enrollment.
app.post("/verify", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);

  const body = (await c.req.json().catch(() => ({}))) as { code?: string; password?: string };
  const code = (body.code || "").trim();
  if (!/^\d{6}$/.test(code)) {
    return c.json({ success: false, error: "code must be 6 digits" }, 400);
  }
  const verifyDenied = await requirePasswordStepUp(c, userId, body.password, "verify");
  if (verifyDenied) return verifyDenied;

  const user = await c.var.DB.prepare(
    "SELECT * FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<UserRow>();
  if (!user) return c.json({ success: false, error: "User not found" }, 404);
  if (user.totpEnrolledAt) {
    return c.json({ success: false, error: "TOTP already enrolled." }, 409);
  }
  const pending = await readPendingSetup(c.var.DB, userId);
  if (!pending || !pending.recoveryHashesJson) {
    return c.json(
      { success: false, error: "No pending TOTP enrollment (or it expired). Start again." },
      400,
    );
  }

  const verifyStep = await matchTotpStep(pending.secret, code, 1);
  if (verifyStep === null || !(await claimTotpStep(c.var.DB, userId, verifyStep))) {
    return c.json({ success: false, error: "code invalid" }, 401);
  }

  const nowIso = new Date().toISOString();
  if (!(await commitPendingSetup(c.var.DB, userId, pending.secret, pending.recoveryHashesJson))) {
    return c.json({ success: false, error: "Setup expired. Start again." }, 409);
  }

  // Sprint 2 task 5 — audit completed TOTP enrollment. From here on the
  // user MUST present a TOTP code on /login.
  await emitAudit(c, {
    resource: "auth-totp",
    resourceId: userId,
    action: "totp.enroll",
    after: { enrolledAt: nowIso },
  });

  return c.json({ success: true, enrolledAt: nowIso });
});

// ----- POST /api/auth/totp/login-verify ------------------------------------
// PUBLIC. Used after /api/auth/login returns
// { totpRequired: true, userId, pendingToken }.
// Body: { userId, code, pendingToken }. The `code` may be either a 6-digit TOTP
// or a recovery code (matched by length: 6-digit numeric → TOTP, anything else
// is treated as recovery).
//
// `pendingToken` is REQUIRED (BUG-2026-08-13-101). Without it this endpoint
// accepted { userId, code } and issued a full session, so for an enrolled user
// the password was never checked at all: a user id — which is not a secret —
// plus one TOTP code or one recovery code was the entire credential. The token
// is the proof that step 1 happened; see src/api/lib/totp-pending.ts.
app.post("/login-verify", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    userId?: string;
    code?: string;
    rememberMe?: boolean;
    pendingToken?: string;
  };
  const { userId, code, rememberMe, pendingToken } = body;
  // Carry "Remember me" through the 2FA step so an enrolled user gets the
  // same persist-or-session cookie choice a password-only user gets.
  const persistSession = rememberMe === true;
  if (!userId || !code) {
    return c.json(
      { success: false, error: "userId and code required" },
      400,
    );
  }

  // Step 1 must have happened, for THIS user, within the last five minutes.
  // Checked before anything is read about the user, and BEFORE the attempt
  // counter (HK-08 review): a caller without the password cannot spend this
  // user's attempts, so nobody can lock a Super Admin out without the password.
  //
  // The row is NOT burned here. A mistyped 6-digit code would otherwise cost
  // the operator their password step; the attempt counter below bounds the
  // retries. It is burned (atomically) once the code is right.
  let pending: Awaited<ReturnType<typeof checkPendingTotpToken>>;
  try {
    pending = await checkPendingTotpToken(c.var.DB, userId, pendingToken);
  } catch (err) {
    console.warn(
      "[auth-totp/login-verify] pending-token lookup failed:",
      err instanceof Error ? err.message : String(err),
    );
    // Fail CLOSED. This is the check that stands in for the password.
    return c.json(
      {
        success: false,
        error: "Sign-in service is busy right now — please try again in a moment.",
      },
      503,
    );
  }
  if (!pending.ok) {
    await emitAudit(c, {
      resource: "auth-totp",
      resourceId: userId,
      action: "totp.login-verify.fail",
      after: { reason: `pending-${pending.reason}` },
    });
    // An expired token gets its own message — "start again" is actionable,
    // "invalid credentials" would send the operator hunting for a wrong
    // password. Every other reason stays indistinguishable.
    return c.json(
      {
        success: false,
        error:
          pending.reason === "expired"
            ? "That sign-in attempt timed out. Please enter your password again."
            : "Invalid credentials",
      },
      401,
    );
  }

  // Brute-force throttle (HK-08 review): an ATOMIC per-user counter in the
  // database (lib/totp-guard.ts), 10 codes / 15 min. Fails CLOSED.
  const throttled = await totpThrottle(c, userId);
  if (throttled) return throttled;

  const user = await c.var.DB.prepare(
    "SELECT * FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<UserRow>();
  if (!user || !user.totpEnrolledAt || !user.totpSecret) {
    // Don't tell the attacker whether the user exists or has TOTP.
    return c.json({ success: false, error: "Invalid credentials" }, 401);
  }
  if (user.isActive !== 1) {
    return c.json({ success: false, error: "Account disabled" }, 403);
  }

  // A 6-digit TOTP is accepted once per 30-second step (no replay); a recovery
  // code is burned atomically (lib/totp-guard.ts verifySecondFactor).
  const factor = await verifySecondFactor(c.var.DB, user, code);
  if (!factor.ok) {
    // Sprint 2 task 5 — audit failed login-verify so brute-force runs are
    // visible in the journal even when the rate limiter caps them.
    await emitAudit(c, {
      resource: "auth-totp",
      resourceId: userId,
      action: "totp.login-verify.fail",
    });
    return c.json({ success: false, error: "Invalid credentials" }, 401);
  }

  // One password step, one session: burn THIS pending token atomically. A
  // second request racing with the same token loses here.
  if (!(await claimPendingTotpToken(c.var.DB, userId, pendingToken))) {
    return c.json(
      {
        success: false,
        error: "That sign-in attempt timed out. Please enter your password again.",
      },
      401,
    );
  }

  // Issue session — same shape as /api/auth/login.
  const sessionToken = crypto.randomUUID();
  const csrfToken = crypto.randomUUID();
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  await c.var.DB.batch([
    c.var.DB
      .prepare(
        "INSERT INTO user_sessions (token, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)",
      )
      .bind(sessionToken, userId, now.toISOString(), expires.toISOString()),
    c.var.DB
      .prepare("UPDATE users SET lastLoginAt = ? WHERE id = ?")
      .bind(now.toISOString(), userId),
  ]);

  // "Signed-in devices" — record browser + IP on the new session (best-effort,
  // never blocks sign-in). See lib/user-sessions.ts.
  await stampSessionDevice(c, sessionToken);

  // Sweep any sibling pending rows left by earlier password attempts.
  await consumePendingTotpToken(c.var.DB, userId);
  await clearTotpAttempts(c.var.DB, userId);

  // Signed in with a RECOVERY code (lost phone): open the short self-service
  // window to set up a new authenticator (HK-08 re-review — no lockout).
  let reenroll = false;
  if (factor.method === "recovery") {
    try {
      await grantRecoveryReenroll(c.var.DB, userId);
      reenroll = true;
    } catch (err) {
      console.warn("[auth-totp/login-verify] re-enroll grant failed:", err instanceof Error ? err.message : String(err));
    }
  }

  // Sprint 2 task 5 — audit successful login-verify. Pairs with the .fail
  // entry above for clean brute-force timeline reconstruction.
  await emitAudit(c, {
    resource: "auth-totp",
    resourceId: userId,
    action: "totp.login-verify",
    after: { role: user.role, method: factor.method },
  });

  // Sprint 7: set the two auth cookies; body keeps user + csrfToken only.
  c.header("Set-Cookie", sessionCookieHeader(sessionToken, persistSession), { append: true });
  c.header("Set-Cookie", csrfCookieHeader(csrfToken, persistSession), { append: true });
  return c.json({
    success: true,
    data: {
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        displayName: user.displayName ?? "",
      },
      csrfToken,
      ...(reenroll ? { recoveryReenroll: true } : {}),
    },
  });
});

// ---------------------------------------------------------------------------
// Soft-enforcement 2FA setup flow (2026-05-27).
//
// These wrappers exist BECAUSE the original /enroll endpoint blocks re-running
// when totpEnrolledAt is already set AND returns recovery codes (heavy ceremony).
// For the soft-prompt setup screen we want a lightweight "show me a QR" flow
// that the operator can hit even if they previously started but didn't finish.
//
// Schema note: there is NO `user_totp_secrets` table in this codebase. TOTP
// state lives on the `users` table as totpSecret + totpEnrolledAt +
// totpRecoveryHashes. The "pending vs enabled" distinction is encoded by
// totpEnrolledAt being NULL (pending) vs ISO timestamp (enabled). No ALTER
// is required.
//
// Audit actions: "totp.setup-start" and "totp-enabled" (chosen to match the
// spec; complements the existing "totp.enroll" / "totp.enroll-start" actions
// used by /enroll + /verify).
// ---------------------------------------------------------------------------

// ----- POST /api/auth/totp/setup-start -------------------------------------
// Auth-required (passes through authMiddleware). Returns the otpauth URL,
// the raw base32 secret, and a QR image URL the FE can render as an <img>.
// Idempotent — re-running before /setup-confirm rotates the pending secret.
// Once the user has already confirmed (totpEnrolledAt non-null), refuse so
// they don't accidentally clobber their working secret without going through
// /disable first.
app.post("/setup-start", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  // HK-08 review: step-up — re-enter the password before an authenticator
  // can be bound to this account.
  const startBody = (await c.req.json().catch(() => ({}))) as { password?: string };
  const startDenied = await requirePasswordStepUp(c, userId, startBody.password, "setup-start");
  if (startDenied) return startDenied;

  const user = await c.var.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
  if (!user) return c.json({ success: false, error: "User not found" }, 404);

  // Already enrolled? Only right after a recovery-code sign-in (lost phone):
  // then the person may bind a new authenticator (HK-08 re-review). Otherwise
  // force the rotation path so the old secret doesn't silently survive.
  // The window is only checked here; the confirm burns it in the same UPDATE
  // that swaps the new secret in, so an abandoned setup costs nothing.
  if (user.totpEnrolledAt && (await recoveryReenrollLive(c.var.DB, userId))) {
    await emitAudit(c, { resource: "auth-totp", resourceId: userId, action: "totp.recovery-reenroll-start" }).catch(() => undefined);
  } else if (user.totpEnrolledAt) {
    return c.json(
      {
        success: false,
        error:
          "Two-factor sign-in is already on. Turn it off first before setting up again.",
      },
      409,
    );
  }

  // Generate or rotate the pending secret. We overwrite any prior pending
  // secret because the user may have abandoned the setup once and is now
  // restarting it — no recovery codes are issued at this stage (the soft
  // flow defers them to a future enhancement per spec).
  const secret = generateSecret();
  const otpauthUrl = enrollUrl(user.email, secret, TOTP_ISSUER);
  // No QR image URL: the otpauth URL carries the TOTP SECRET, so it must never
  // be sent to an external QR service (security review 2026-12-16). The setup
  // page draws the QR locally from otpauthUrl (lib/qr-utils getQRCodeDataURL).

  // Park the new secret as a PENDING setup (HK-08 re-review #3). The live
  // secret, enrolment and recovery codes are untouched: abandoning here leaves
  // the account exactly as it was. /setup-confirm swaps it in after a code.
  try {
    await startPendingSetup(c.var.DB, userId, secret, null);
  } catch (err) {
    console.warn(
      "[auth-totp/setup-start] DB write failed:",
      err instanceof Error ? err.message : String(err),
    );
    return c.json(
      { success: false, error: "Could not start setup. Try again." },
      500,
    );
  }

  // Best-effort audit (failure must not block setup — that would lock the
  // user out from finishing 2FA setup if the audit table is wedged).
  try {
    await emitAudit(c, {
      resource: "auth-totp",
      resourceId: userId,
      action: "totp.setup-start",
    });
  } catch {
    /* swallow */
  }

  return c.json({
    success: true,
    secret,
    otpauthUrl,
  });
});

// ----- POST /api/auth/totp/setup-confirm -----------------------------------
// Auth-required. Body { code }. Verifies the 6-digit TOTP matches the pending
// secret, flips totpEnrolledAt = now, audit-logs "totp-enabled". On wrong
// code returns 400 with a plain-English message so the FE can show it inline.
app.post("/setup-confirm", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);

  const body = (await c.req.json().catch(() => ({}))) as { code?: string; password?: string };
  const code = (body.code || "").trim();
  if (!/^\d{6}$/.test(code)) {
    return c.json(
      { success: false, error: "Wrong code, try again" },
      400,
    );
  }
  // HK-08 review: step-up on the confirm too.
  const confirmDenied = await requirePasswordStepUp(c, userId, body.password, "setup-confirm");
  if (confirmDenied) return confirmDenied;

  const user = await c.var.DB.prepare("SELECT * FROM users WHERE id = ?")
    .bind(userId)
    .first<UserRow>();
  if (!user) return c.json({ success: false, error: "User not found" }, 404);
  const pending = await readPendingSetup(c.var.DB, userId);
  if (!pending) {
    return c.json(
      {
        success: false,
        error: "Setup hasn't been started yet, or it expired. Start again.",
      },
      400,
    );
  }
  const replacing = !!user.totpEnrolledAt;
  if (replacing && !(await recoveryReenrollLive(c.var.DB, userId))) {
    return c.json({ success: false, error: "Two-factor sign-in is already on." }, 409);
  }

  // The code must be right (from the NEW secret) AND its step not used before.
  const confirmStep = await matchTotpStep(pending.secret, code, 1);
  if (confirmStep === null || !(await claimTotpStep(c.var.DB, userId, confirmStep))) {
    return c.json({ success: false, error: "Wrong code, try again" }, 400);
  }

  // Recovery codes (shown ONCE): the way back in on a lost phone without
  // waiting for a Super Admin.
  const { plaintext: recoveryCodes, hashes } = await generateRecoveryCodes(userId, 8);
  const nowIso = new Date().toISOString();
  try {
    // One conditional UPDATE: new secret + enrolment + new recovery codes in,
    // pending columns and the recovery-sign-in window out. The old secret and
    // the old recovery codes stop working only here.
    if (!(await commitPendingSetup(c.var.DB, userId, pending.secret, JSON.stringify(hashes)))) {
      return c.json({ success: false, error: "Setup expired. Start again." }, 409);
    }
  } catch (err) {
    console.warn(
      "[auth-totp/setup-confirm] DB write failed:",
      err instanceof Error ? err.message : String(err),
    );
    return c.json(
      { success: false, error: "Could not save. Try again." },
      500,
    );
  }

  // Audit row uses the spec-mandated action name "totp-enabled" so dashboards
  // / queries searching for "did this user finish setup?" find a single
  // canonical event.
  try {
    await emitAudit(c, {
      resource: "auth-totp",
      resourceId: userId,
      action: replacing ? "totp.recovery-reenroll" : "totp-enabled",
      after: { enabledAt: nowIso },
    });
  } catch {
    /* swallow */
  }

  // A SETUP-ONLY session (HK-08 review) has done its one job: swap it for a
  // full session. Password (login + step-up) and the new code are both proven.
  const current = currentSessionToken(c);
  if (current && isSetupSessionToken(current)) {
    const fullToken = newSessionToken("full");
    const csrfToken = crypto.randomUUID();
    const now = new Date();
    await c.var.DB.batch([
      c.var.DB.prepare("DELETE FROM user_sessions WHERE token = ?").bind(current),
      c.var.DB
        .prepare("INSERT INTO user_sessions (token, userId, createdAt, expiresAt) VALUES (?, ?, ?, ?)")
        .bind(fullToken, userId, now.toISOString(), new Date(now.getTime() + SESSION_TTL_MS).toISOString()),
    ]);
    await invalidateSessionCache(c.env.SESSION_CACHE, current).catch(() => undefined);
    await stampSessionDevice(c, fullToken);
    c.header("Set-Cookie", sessionCookieHeader(fullToken, false), { append: true });
    c.header("Set-Cookie", csrfCookieHeader(csrfToken, false), { append: true });
    return c.json({ success: true, enabledAt: nowIso, recoveryCodes, csrfToken, sessionUpgraded: true });
  }

  return c.json({ success: true, enabledAt: nowIso, recoveryCodes });
});

// ----- POST /api/auth/totp/dismiss-prompt ----------------------------------
// Auth-required. Body: {}. Writes an audit row "totp-dismissed" so the next
// login check sees that the user just dismissed and skips the prompt for the
// 24h cool-off window. Returns 200 even if the audit write fails — the user
// shouldn't be stuck in a modal because of a journal hiccup.
app.post("/dismiss-prompt", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);

  try {
    await emitAudit(c, {
      resource: "auth-totp",
      resourceId: userId,
      action: "totp-dismissed",
    });
  } catch (err) {
    console.warn(
      "[auth-totp/dismiss-prompt] audit failed:",
      err instanceof Error ? err.message : String(err),
    );
  }

  return c.json({ success: true });
});

// ----- POST /api/auth/totp/disable -----------------------------------------
// Auth-required + re-auth: body { password }. Nulls out the TOTP columns.
app.post("/disable", async (c) => {
  const userId = ctxUserId(c);
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);

  const body = (await c.req.json().catch(() => ({}))) as {
    password?: string;
    code?: string;
  };
  if (!body.password) {
    return c.json(
      { success: false, error: "password required for re-auth" },
      400,
    );
  }
  // HK-08 review: turning 2FA off also needs the CURRENT authenticator code
  // (or a recovery code / a fresh recovery sign-in — checked below).

  const user = await c.var.DB.prepare(
    "SELECT * FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<UserRow>();
  if (!user) return c.json({ success: false, error: "User not found" }, 404);

  const ok = await verifyPassword(body.password, user.passwordHash);
  if (!ok) {
    return c.json({ success: false, error: "Invalid password" }, 401);
  }
  let disableMethod = "none";
  if (user.totpEnrolledAt) {
    const throttled = await totpThrottle(c, userId);
    if (throttled) return throttled;
    // The current code, or (HK-08 re-review: no lockout) a recovery code, or
    // the self-service window opened by a recovery-code sign-in.
    const factor = await verifySecondFactor(c.var.DB, user, body.code ?? "", { allowRecovery: true });
    if (factor.ok) disableMethod = factor.method ?? "totp";
    else if (await claimRecoveryReenroll(c.var.DB, userId)) disableMethod = "recovery-sign-in";
    else {
      await emitAudit(c, { resource: "auth-totp", resourceId: userId, action: "totp.disable.fail" }).catch(() => undefined);
      return c.json({ success: false, error: "Wrong code, try again" }, 403);
    }
  }

  await c.var.DB.prepare(
    "UPDATE users SET totpSecret = NULL, totpEnrolledAt = NULL, totpRecoveryHashes = NULL WHERE id = ?",
  )
    .bind(userId)
    .run();
  await clearPendingSetup(c.var.DB, userId).catch(() => undefined);

  // Sprint 2 task 5 — audit TOTP disable. Compliance-critical: the journal
  // must show every step from a 2FA-protected account back to a 1-factor
  // account, with the actor.
  await emitAudit(c, {
    resource: "auth-totp",
    resourceId: userId,
    action: "totp.disable",
    after: { method: disableMethod },
  });

  return c.json({ success: true });
});

// Re-export hashRecoveryCode for tests that want to seed rows directly.
export { hashRecoveryCode };

export default app;
