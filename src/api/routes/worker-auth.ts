// ---------------------------------------------------------------------------
// D1-backed worker-auth route.
//
// Replaces the in-memory pinStore / tokenStore of the old
// src/api/routes/worker-auth.ts with the `worker_pins` and `worker_tokens`
// tables in D1. The HTTP surface (login / reset-pin / logout / me) stays
// identical so the /worker mobile portal needs no changes.
//
// PINs are stored as lib/auth-utils.ts says. A session ends at a fixed time set
// at sign-in: 30 days with "Remember me" ticked, 12 hours without, never renewed
// (owner 2026-12-27). A session from before that has no end time and keeps the
// old rule: 30 days without use, renewed by use (resolveWorkerToken).
// ---------------------------------------------------------------------------
import { Hono, type Context } from "hono";
import { hashStoredToken, sessionLookupKeys, sessionRowKey } from "../lib/session-token-hash";
import { emitAudit } from "../lib/audit";
import { recordLoginFailure } from "../lib/login-guard";
import { tellDeciders } from "../lib/worker-request-notice";
import type { Env } from "../worker";
import { pinMatches, pinNeedsUpgrade, storedPin } from "../lib/auth-utils";
import { onceSelfApply } from "../lib/self-apply";
import { canUseWorkerApp } from "../../lib/employment";
import { todayYmdMY } from "../../lib/utils";
import {
  checkLoginRateLimit,
  clearWorkerSignInBlock,
  clientIp,
} from "../lib/rate-limit";
import { empNoKey } from "../../lib/emp-no";

const app = new Hono<Env>();

// ============================================================
// Default-protect middleware (audit S2 — closes the "new endpoint
// added under /api/worker-auth without auth" exposure class).
//
// The global authMiddleware exempts the entire /api/worker-auth/
// prefix so login can run without a Bearer token. That worked when
// the only public endpoints here were login/reset-pin, but new
// endpoints (logout, future "rotate-token", etc.) inherit that
// exemption automatically.
//
// Fix: list the routes that MUST stay public in WORKER_AUTH_PUBLIC
// and require a valid X-Worker-Token for everything else.
// ============================================================
// Both the mounted path (production) and the bare sub-app path are listed
// so the middleware behaves identically whether the app is mounted at
// /api/worker-auth (production) or at "/" (unit tests / future remounts).
const WORKER_AUTH_PUBLIC: ReadonlySet<string> = new Set<string>([
  "/api/worker-auth/login",
  "/api/worker-auth/reset-pin",
  "/login",
  "/reset-pin",
]);

app.use("*", async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (WORKER_AUTH_PUBLIC.has(path)) return next();

  const token = c.req.header("x-worker-token");
  // Signing out only removes the row, so it needs the row and nothing more.
  const known = path.endsWith("/logout")
    ? token && (await c.var.DB.prepare("SELECT workerId FROM worker_tokens WHERE token IN (?, ?)")
        .bind(...(await sessionLookupKeys(token)))
        .first<{ workerId: string }>())
    : await resolveWorkerToken(c.var.DB, token);
  if (!known) {
    return c.json({ success: false, error: "Not authenticated" }, 401);
  }
  return next();
});

type WorkerRow = {
  id: string;
  empNo: string;
  name: string;
  departmentId: string | null;
  departmentCode: string | null;
  position: string | null;
  phone: string | null;
  status: string;
  resignedAt: string | null;
  basicSalarySen: number;
  workingHoursPerDay: number;
  workingDaysPerMonth: number;
  joinDate: string | null;
  icNumber: string | null;
  passportNumber: string | null;
  nationality: string | null;
};

type PinRow = {
  workerId: string;
  pin: string;
  updatedAt: string | null;
  // Sprint 2: PIN length grew from 4 → 6 digits. Existing 4-digit PINs are
  // flagged must_reset=true by migration 0079; they must reset to a 6-digit PIN
  // before they can sign in again. (Postgres boolean — old D1/SQLite era used 0/1.)
  // The database driver hands the column over as mustReset.
  mustReset?: boolean | number | null;
  must_reset?: boolean | number | null;
};
// The per-connection limit on setting and resetting PINs: it counts everybody on
// the network, so it must not say the reader typed anything wrong.
const NETWORK_BUSY = "Too many PIN set-ups from this network. Wait 15 minutes or ask the office.";

/**
 * Tries are counted in the database, one statement each, so two at once are two.
 * Keys run narrowest first: a connection over its own limit adds nothing to the
 * person's count. If the count cannot be written, the KV limiter decides.
 */
async function tooManyTries(c: Context<Env>, action: "login" | "reset", empNo: string): Promise<Response | null> {
  const who = empNoKey(empNo);
  const ip = clientIp(c);
  const limits: [string, number, string?][] =
    action === "login"
      ? [[`w1:login:${who}|${ip}`, 10], [`w1:login:${who}`, 30]]
      : [[`w1:reset:${who}|${ip}`, 10], [`w1:reset|${ip}`, 20, NETWORK_BUSY], [`w1:reset:${who}`, 10]];
  for (const [key, max, message] of limits) {
    const count = await recordLoginFailure(c.var.DB, key);
    if (count === 0) return checkLoginRateLimit(c, `w${action}:${who}`);
    if (count > max) {
      return c.json({ success: false, error: message ?? "Too many login attempts. Please wait 15 minutes before trying again." }, 429);
    }
  }
  return null;
}

// The last 4 phone digits are all that stands between a stranger and a PIN, so
// wrong ones lock that step for the employee number for a day. The office lifts
// it by setting the PIN. Signing in with a PIN is not affected.
const PHONE_TRIES = 5;
const PHONE_LOCK_MS = 24 * 60 * 60 * 1000;

/** Counted before the digits are compared, so two tries at once are two. `tries` is 0 when only the KV limiter could count. */
async function phoneProofTry(c: Context<Env>, empNo: string): Promise<{ denied: Response | null; tries: number }> {
  const who = empNoKey(empNo);
  const locked = () => c.json({ success: false, error: "Too many wrong tries. Ask your supervisor or HR to set a new PIN for you." }, 429);
  if ((await recordLoginFailure(c.var.DB, `w1:phone|${clientIp(c)}`)) > 20) {
    return { denied: c.json({ success: false, error: NETWORK_BUSY }, 429), tries: 0 };
  }
  const tries = await recordLoginFailure(c.var.DB, `w1:phone:${who}`, Date.now(), PHONE_LOCK_MS);
  if (tries === 0) return { denied: await checkLoginRateLimit(c, `wphone:${who}`, PHONE_TRIES, PHONE_LOCK_MS / 1000), tries };
  return { denied: tries > PHONE_TRIES ? locked() : null, tries };
}

/** The one answer for every refused phone proof, so it does not say whether the number exists. */
async function refusePhoneProof(c: Context<Env>, worker: WorkerRow | null, tries: number): Promise<Response> {
  if (worker && tries === PHONE_TRIES) {
    await emitAudit(c, { resource: "workers", resourceId: worker.id, action: "pin-phone-locked" });
    await tellDeciders(c, {
      workerId: worker.id,
      resource: "workers",
      action: "update",
      title: "Worker PIN setup locked",
      message: `Somebody typed wrong phone digits ${PHONE_TRIES} times for ${worker.name} (${worker.empNo}). Setting a PIN with the phone number is locked for a day. If it was them, set a new PIN for them on the Employees page.`,
      link: "/employees",
    });
  }
  return c.json({ success: false, error: "Phone last-4 does not match" }, 401);
}

/** The worker an entered number means: the exact number, else the only one it can be. */
async function findWorker(db: D1Database, empNo: string): Promise<WorkerRow | null> {
  const exact = await db
    .prepare("SELECT * FROM workers WHERE LOWER(empNo) = LOWER(?) LIMIT 1")
    .bind(empNo.trim())
    .first<WorkerRow>();
  if (exact) return exact;
  const key = empNoKey(empNo);
  if (!key) return null;
  const all = await db.prepare("SELECT id, empNo FROM workers").all<Pick<WorkerRow, "id" | "empNo">>();
  const matches = (all.results ?? []).filter((w) => empNoKey(w.empNo) === key);
  if (matches.length !== 1) return null;
  return db.prepare("SELECT * FROM workers WHERE id = ?").bind(matches[0].id).first<WorkerRow>();
}

const ensureTokenExpiry = onceSelfApply("worker-token-expiry", [
  "ALTER TABLE worker_tokens ADD COLUMN IF NOT EXISTS expires_at BIGINT",
]);

function newToken(): string {
  // 32 char random hex — opaque bearer token for the worker portal.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function publicWorker(w: WorkerRow) {
  return {
    id: w.id,
    empNo: w.empNo,
    name: w.name,
    departmentCode: w.departmentCode ?? "",
    position: w.position ?? "",
    phone: w.phone ?? "",
    nationality: w.nationality ?? "",
  };
}

// ----- POST /api/worker-auth/login -----
// Body: { empNo, pin, firstTimePin?, phoneLast4?, rememberMe? }
// Returns: { token, worker: { id, empNo, name, departmentCode, position, phone, nationality } }
//
// First-time login (no PIN set yet): body must carry `firstTimePin` AND
// `phoneLast4`. Writing a PIN takes the same proof of identity on both paths
// here — this one and /reset-pin below. empNo identifies a worker; it does not
// authenticate one, so it is never the only thing a PIN write rests on.
app.post("/login", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { empNo, pin, firstTimePin, phoneLast4, rememberMe } = body as {
    rememberMe?: unknown;
    empNo?: string;
    pin?: string;
    firstTimePin?: string;
    phoneLast4?: string;
  };
  if (!empNo) return c.json({ success: false, error: "empNo required" }, 400);

  const rlDenied = await tooManyTries(c, "login", empNo);
  if (rlDenied) return rlDenied;

  const worker = await findWorker(c.var.DB, empNo);
  // A number nobody has is answered like a wrong PIN (and, on the setup screen,
  // like wrong phone digits), so sign-in does not say which numbers exist.
  const existing = worker
    ? await c.var.DB.prepare("SELECT * FROM worker_pins WHERE workerId = ?").bind(worker.id).first<PinRow>()
    : null;
  // A leaver keeps the app up to and including their last working day
  // (owner 2026-11-21); from the next day sign-in is refused.
  const active = !!worker && canUseWorkerApp(worker, todayYmdMY());

  // First-time registration path.
  if (!existing) {
    if (!firstTimePin || !/^\d{6}$/.test(firstTimePin)) {
      if (!active) return c.json({ success: false, error: "Wrong PIN" }, 401);
      // 200 so the client treats it as info, not a failure, and shows the setup screen.
      return c.json(
        { success: false, error: "PIN_NOT_SET", needsSetup: true },
        200,
      );
    }
    // Same verifier and lock as /reset-pin: a worker with no phone on file
    // cannot self-onboard and is sent to HR, who can issue a PIN directly
    // (POST /api/workers/:id/set-pin, gated by workers:update).
    if (!phoneLast4 || !/^\d{4}$/.test(phoneLast4)) {
      return c.json(
        { success: false, error: "PIN_SETUP_NEEDS_PHONE", needsSetup: true },
        200,
      );
    }
    const proof = await phoneProofTry(c, empNo);
    if (proof.denied) return proof.denied;
    const storedLast4 = (worker?.phone || "").replace(/\D/g, "").slice(-4);
    if (!worker || !active || !storedLast4 || storedLast4 !== phoneLast4) {
      return refusePhoneProof(c, worker, proof.tries);
    }
    const hashed = await storedPin(firstTimePin);
    await c.var.DB.prepare(
      "INSERT INTO worker_pins (workerId, pin, updatedAt, must_reset) VALUES (?, ?, ?, false)",
    )
      .bind(worker.id, hashed, new Date().toISOString())
      .run();
    await emitAudit(c, { resource: "workers", resourceId: worker.id, action: "pin-first-setup" });
    await tellDeciders(c, {
      workerId: worker.id,
      resource: "workers",
      action: "update",
      title: "Worker PIN created",
      message: `${worker.name} (${worker.empNo}) created their first worker app PIN using their phone number. If this was not them, set a new PIN for them on the Employees page.`,
      link: "/employees",
    });
  } else if (!worker) {
    return c.json({ success: false, error: "Wrong PIN" }, 401);
  } else {
    // An old 4-digit PIN (migration 0079) is replaced through the reset step,
    // which needs a phone number on file.
    const mustReset = existing.mustReset ?? existing.must_reset;
    if (mustReset === 1 || mustReset === true) {
      const onFile = (worker.phone || "").replace(/\D/g, "").length >= 4;
      return c.json(
        onFile
          ? { success: false, error: "PIN_RESET_REQUIRED", needsReset: true }
          : { success: false, error: "PIN_RESET_NEEDS_OFFICE" },
        200,
      );
    }
    if (!pin || !(await pinMatches(pin, existing.pin))) {
      return c.json({ success: false, error: "Wrong PIN" }, 401);
    }
    // Said only to somebody who knows the PIN.
    if (!canUseWorkerApp(worker, todayYmdMY())) {
      return c.json({ success: false, error: "Employee account inactive" }, 403);
    }
    if (pinNeedsUpgrade(existing.pin)) {
      await c.var.DB.prepare(
        "UPDATE worker_pins SET pin = ?, updatedAt = ? WHERE workerId = ?",
      )
        .bind(await storedPin(pin), new Date().toISOString(), worker.id)
        .run();
    }
  }

  const token = newToken();
  await ensureTokenExpiry(c.var.DB);
  const now = Date.now();
  await c.var.DB.prepare(
    "INSERT INTO worker_tokens (token, workerId, issuedAt, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await sessionRowKey(token), worker.id, now, now + (rememberMe === true ? WORKER_REMEMBERED_MS : WORKER_SHORT_MS))
    .run();

  await clearWorkerSignInBlock(c, worker.empNo);

  return c.json({
    success: true,
    token,
    worker: publicWorker(worker),
  });
});

// ----- POST /api/worker-auth/reset-pin -----
// Body: { empNo, phoneLast4, newPin }
// Self-service for a forgotten PIN, and for an old PIN that must be replaced.
// The proof is the empNo and the last 4 digits of the stored phone. Colleagues
// who know a worker's digits could use it (accepted by the owner), so wrong
// digits lock for a day, every other device is signed out and the office is
// told. With no phone or the wrong one on file, a supervisor or HR sets the PIN
// (POST /api/workers/:id/set-pin).
app.post("/reset-pin", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { empNo, phoneLast4, newPin } = body as {
    empNo?: string;
    phoneLast4?: string;
    newPin?: string;
  };
  if (!empNo || !phoneLast4 || !newPin) {
    return c.json({ success: false, error: "Missing fields" }, 400);
  }
  if (!/^\d{6}$/.test(newPin)) {
    return c.json({ success: false, error: "PIN must be 6 digits" }, 400);
  }

  const rlDenied = await tooManyTries(c, "reset", empNo);
  if (rlDenied) return rlDenied;

  const proof = await phoneProofTry(c, empNo);
  if (proof.denied) return proof.denied;

  const worker = await findWorker(c.var.DB, empNo);
  // Strip non-digits from stored phone, compare last 4.
  const storedLast4 = (worker?.phone || "").replace(/\D/g, "").slice(-4);
  if (
    !worker ||
    !canUseWorkerApp(worker, todayYmdMY()) ||
    !storedLast4 ||
    storedLast4 !== phoneLast4
  ) {
    return refusePhoneProof(c, worker, proof.tries);
  }

  const hashedNew = await storedPin(newPin);
  await c.var.DB.prepare(
    `INSERT INTO worker_pins (workerId, pin, updatedAt, must_reset) VALUES (?, ?, ?, false)
     ON CONFLICT (workerId) DO UPDATE SET pin = EXCLUDED.pin, updatedAt = EXCLUDED.updatedAt, must_reset = false`,
  )
    .bind(worker.id, hashedNew, new Date().toISOString())
    .run();

  // Invalidate any active tokens for this worker — force re-login.
  await c.var.DB.prepare("DELETE FROM worker_tokens WHERE workerId = ?")
    .bind(worker.id)
    .run();

  // A new PIN works at once, however many tries came before it.
  await clearWorkerSignInBlock(c, worker.empNo);

  await emitAudit(c, { resource: "workers", resourceId: worker.id, action: "pin-self-reset" });
  await tellDeciders(c, {
    workerId: worker.id,
    resource: "workers",
    action: "update",
    title: "Worker PIN changed",
    message: `${worker.name} (${worker.empNo}) set a new worker app PIN using their phone number. If this was not them, set a new PIN for them on the Employees page.`,
    link: "/employees",
  });

  return c.json({ success: true });
});

// ----- POST /api/worker-auth/logout -----
// Body: { token }  — or X-Worker-Token header.
app.post("/logout", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const token =
    c.req.header("x-worker-token") || (body as { token?: string }).token;
  if (token) {
    await c.var.DB.prepare("DELETE FROM worker_tokens WHERE token IN (?, ?)")
      .bind(...(await sessionLookupKeys(token)))
      .run();
  }
  return c.json({ success: true });
});

// ----- GET /api/worker-auth/me -----
// Resolve the current worker from the token header. Used by the portal
// layout on every page load to refresh the current identity.
app.get("/me", async (c) => {
  const token = c.req.header("x-worker-token");
  if (!token) {
    return c.json({ success: false, error: "Not authenticated" }, 401);
  }
  const workerId = await resolveWorkerToken(c.var.DB, token);
  if (!workerId) {
    return c.json({ success: false, error: "Not authenticated" }, 401);
  }
  const worker = await c.var.DB.prepare("SELECT * FROM workers WHERE id = ?")
    .bind(workerId)
    .first<WorkerRow>();
  if (!worker) {
    return c.json({ success: false, error: "Worker vanished" }, 404);
  }
  return c.json({ success: true, worker: publicWorker(worker) });
});

const DAY_MS = 24 * 60 * 60 * 1000;
export const WORKER_IDLE_MS = 30 * DAY_MS;
const WORKER_REMEMBERED_MS = 30 * DAY_MS;
const WORKER_SHORT_MS = 12 * 60 * 60 * 1000;
// Sessions from before this rule count their 30 days from the day it began.
const IDLE_RULE_START = Date.parse("2026-12-27T00:00:00+08:00");

// Helper used by other routes to authenticate worker requests.
// Returns the workerId or null if the token is invalid/missing.
// Now async because it must query D1.
export async function resolveWorkerToken(
  db: D1Database,
  token: string | undefined,
): Promise<string | null> {
  return (await resolveWorkerSession(db, token))?.workerId ?? null;
}

/**
 * The same check for a route that needs more about the worker: `more` is read in
 * the one question. `cols` start with a comma; `w` is the workers row.
 */
export async function resolveWorkerSession<T extends object>(
  db: D1Database,
  token: string | undefined,
  more: { cols: string; joins: string; args: unknown[] } = { cols: "", joins: "", args: [] },
): Promise<(T & { workerId: string }) | null> {
  if (!token) return null;
  // The token is only good while the worker may use the app: a leaver keeps
  // it up to and including their last working day, then every worker-token
  // route (scan-complete, announcements, outsource issues, /api/worker/*)
  // refuses it (owner 2026-11-21). Checked here, at the one resolver, so no
  // route can forget it.
  const row = await db
    .prepare(
      // t.*: expires_at is read without naming it, so the query still answers
      // before the first sign-in after a release has added the column.
      `SELECT t.*, t.workerId AS "workerId", w.status AS "status", w.resignedAt AS "resignedAt", t.token AS "stored", t.issuedAt AS "issuedAt"${more.cols}
         FROM worker_tokens t JOIN workers w ON w.id = t.workerId${more.joins}
        WHERE t.token IN (?, ?)`,
    )
    .bind(...more.args, ...(await sessionLookupKeys(token)))
    .first<T & { workerId: string; status: string | null; resignedAt: string | null; stored?: string; issuedAt?: number | string | null; expiresAt?: number | string | null; expires_at?: number | string | null }>();
  if (!row) return null;
  const now = Date.now();
  const end = Number(row.expiresAt ?? row.expires_at) || 0;
  if (end) {
    if (now >= end) return null;
  } else {
    // A session from before "Remember me": issuedAt is when it was last renewed.
    const renewed = Number(row.issuedAt) || 0;
    if (now - Math.max(renewed, IDLE_RULE_START) > WORKER_IDLE_MS) return null;
    if (now - renewed > DAY_MS && row.stored) {
      await db.prepare("UPDATE worker_tokens SET issuedAt = ? WHERE token = ?").bind(now, row.stored).run().catch(() => undefined);
    }
  }
  if (row.stored === token) await hashStoredToken(db, "worker_tokens", token);
  return canUseWorkerApp(row, todayYmdMY()) ? row : null;
}

export default app;
