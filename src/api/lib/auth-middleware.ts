// ---------------------------------------------------------------------------
// Global auth middleware for the D1-backed Hono app.
//
// Sprint 7: dashboard sessions moved from `Authorization: Bearer <token>`
// (read from localStorage on the client) to a HttpOnly `hookka_session`
// cookie set by the server on login. To defend against CSRF the server also
// sets a non-HttpOnly `hookka_csrf` cookie at login time; on every mutating
// request (POST/PUT/PATCH/DELETE) the client must echo that value in the
// `X-CSRF-Token` header. The middleware compares cookie vs header — they
// have to match for the request to land. This is the standard
// double-submit-cookie pattern; an attacker on a cross-origin page can
// neither read the cookie (SameSite=Strict + HttpOnly is irrelevant for the
// CSRF cookie, but cross-origin reads are blocked by SameSite) nor force a
// matching header.
//
// Worker portal (/api/worker/*) keeps its own header-based token flow —
// it's mobile-friendly and out of scope for this migration.
//
// Paths in PUBLIC_PATHS (login/logout/health) bypass the middleware so the
// client can authenticate before acquiring a session. OPTIONS preflight
// always passes through (CORS already handled by the top-level cors()
// middleware).
// ---------------------------------------------------------------------------
import type { MiddlewareHandler } from "hono";
import { hashStoredToken, sessionLookupKeys, SESSION_HASH_PREFIX } from "./session-token-hash";
import type { Env } from "../worker";
import { copyOrAsk } from "./behind-reply";
import { UNCACHED } from "./db-reads";
import { MCP_TOKEN_PREFIX, resolveAccessToken, revokeUserTokens, type McpIdentity } from "./mcp-store";
import { MCP_ACTION_HEADER, MCP_APPROVED_HEADER, MCP_INNER_HEADER, isAllowlisted, isMcpInner, recallVerified, takeApprovedWrite, takeConfirmedAction } from "./mcp-inner";
import { currentTrial } from "./mcp-trial";

// Exact-match endpoints that always bypass the dashboard auth gate.
export const PUBLIC_PATHS = [
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/accept-invite",
  // Self-service password reset (added 2026-05-27). Both endpoints
  // are PUBLIC by definition — the caller has no session to present
  // because they're trying to recover one.
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  // Phase C.6 — TOTP step-2 of password login. The caller already proved
  // possession of the password (got back { totpRequired: true, userId }) and
  // must now prove possession of the second factor. No bearer yet.
  "/api/auth/totp/login-verify",
  // Houzs Connect checking a Hookka account, server to server. The handler
  // checks Connect's own key (CONNECT_LOGIN_KEY) before anything else.
  "/api/connect/verify-login",
  "/api/connect/users",
  // Note: /api/auth/totp/setup-start, /setup-confirm and /dismiss-prompt
  // are NOT public — they require an active dashboard session (the caller
  // is already logged in). They flow through the normal cookie/bearer
  // check below.
  "/api/health",
  // Front-End RUM telemetry sink. Fire-and-forget error/perf beacons from
  // the browser — they fire on page load, longtasks, and unhandled errors,
  // INCLUDING when the session has expired or hasn't resolved yet, which was
  // generating a flood of 401s (and silently dropping the very error data we
  // want to see). Made public 2026-05-28 so beacons always land. Soft-auth
  // still sets userId when a valid session is present (attribution preserved);
  // anonymous beacons record with empty userId. Abuse-capped at 50 events
  // per batch in the handler (routes/fe-rum.ts).
  "/api/fe-rum/event",
  // Google Sheets onEdit webhook. Apps Script can't carry the dashboard JWT,
  // so auth boils down to the HMAC signature (SHEETS_SYNC_SECRET) + 5-minute
  // timestamp window inside the handler. See docs/SHEETS-SYNC.md.
  "/api/sheets-sync/apps-script-webhook",
];

// Prefix-match endpoints that bypass the dashboard auth gate. These cover the
// shop-floor Worker Portal (its own PIN/token flow via /api/worker-auth and
// /api/worker) and the invite preflight (GET /api/auth/invite/:token —
// anyone with the token URL can hit it).
// Anything else under /api/* goes through the Bearer token check.
const PUBLIC_PREFIXES = [
  "/api/worker-auth/",
  "/api/worker/",
  "/api/auth/invite/",
  // Phase B.3 — Google Workspace OAuth handshake. /start mints CSRF state +
  // 302's to Google; /callback consumes Google's redirect, finds-or-links
  // the local user, and issues a session. Both are pre-auth by definition.
  "/api/auth/oauth/",
  // 2026-05-27 — daily-report cron triggers. The endpoint itself does its
  // own CRON_SECRET HMAC check (constant-time SHA-256) before doing any
  // work. No session — external cron services can't carry one anyway.
  "/api/internal/reports/",
  // 2026-07-12 — Delivery Agent cron trigger. Same model as the report
  // triggers above: the handler does its own CRON_SECRET constant-time
  // check before any work. See routes/delivery-agent.ts (POST /run-trigger).
  "/api/internal/delivery-agent/",
  // 2026-07-12 — agents self-scheduling heartbeat (every 30 min). Same
  // model: routes/agent-heartbeat.ts does its own CRON_SECRET constant-time
  // check before any work; each beat, lib/agent-scheduler.ts decides which
  // agents want to run and only those execute.
  "/api/internal/agents/",
  // 2026-06-12 — QR dispatch/deliver scan flow. Drivers scan the QR printed
  // on a DO / Packing List with a normal phone camera — no session exists.
  // The handler's gate is the unguessable 64-hex qrtoken (migration 0167):
  // GET returns a minimal no-price summary; POST /advance only performs the
  // forward DO transitions (DRAFT→LOADED, LOADED/IN_TRANSIT→DELIVERED)
  // through the SAME office PUT path. See routes/public-do-qr.ts.
  "/api/public/do-qr/",
  // 2026-06-17 — public rack STOCK-IN scan flow. A worker scans a printed rack
  // QR (HKRACK:<rack id>) with a normal phone camera — no session — then scans
  // items to stock them into that rack. The token is the plain rack id. Only the
  // reads are open: POST /stock-in needs a worker or office session (see
  // isPublicPath below) and writes via the SAME helper the worker route uses.
  // See routes/public-rack-qr.ts.
  "/api/public/rack-qr/",
  // 2026-06-24 — public packing-sticker → RACK assignment (the ITEM→RACK
  // direction). A storekeeper scans the QR on a Packing (FG) sticker with a
  // normal phone camera — no session — and lands on /p/<token> to set the rack
  // for THAT piece. The sticker is the unguessable 64-hex job_card qr_token
  // (migration 0187), minted lazily only by the AUTHED sticker-print endpoint,
  // and opens the read only: POST /rack needs a worker or office session (see
  // isScanPageWrite below).
  // GET returns a minimal no-price summary; POST /rack performs ONLY set/clear
  // of the rackingNumber on the one token-resolved PACKING card, via the SAME
  // applyPackingRack helper the worker /packing-rack path uses. See
  // routes/public-rack-write.ts.
  "/api/public/rack-write/",
  // 2026-08-07 — public CUSTOMER SATISFACTION SURVEY. The office sends a
  // customer a link; the customer opens /s/<token> on their own phone and
  // rates five questions. There is no session and never will be — they are a
  // customer, not a user. The gate is the unguessable 64-hex
  // kpi_survey_tokens.token, minted ONLY by the Super-Admin endpoint
  // POST /api/kpi/survey/:kpiKey/link. The token is SINGLE USE (claimed by an
  // atomic UPDATE … WHERE used_at IS NULL) and time-limited. GET returns just
  // the catalogue's five questions + the named 1–5 scale — no employee, no
  // customer, no ids; POST writes exactly one kpi_survey_responses row whose
  // person/KPI/month come off the token's OWN row, never off the body. See
  // routes/public-kpi-survey.ts and tests/kpi-survey-public.test.mjs.
  "/api/public/survey/",
];

// Customer QR tracking lookup: only the single-unit GET is public. The list
// endpoint and all writes (scan/generate) require auth — otherwise anyone on
// the internet can dump inventory or mutate unit status. A named GET under
// /api/fg-units is not a unit: list it here when one is added.
const FG_UNIT_PUBLIC_GET_RE = /^\/api\/fg-units\/(?!ledger-reconciliation$)[^/]+$/;

// Shop-floor QR scan completion for the two merged-sticker departments
// (Fab Cut / Fab Sew). The /worker phone portal carries only X-Worker-Token —
// no dashboard session — so this POST must bypass the dashboard gate. It is
// NOT unguarded: the handler (production-orders.ts /:id/scan-complete-dept)
// binds body.workerId to the token via resolveWorkerToken (403 on mismatch)
// AND hard-rejects any deptCode other than FAB_CUT / FAB_SEW. So opening just
// this one POST lets a Fab Cut/Fab Sew worker complete their own dept's cards
// and nothing else under /api/production-orders. The sibling /scan-complete
// (per-piece, any dept) stays dashboard-only on purpose.
const WORKER_SCAN_COMPLETE_DEPT_RE =
  /^\/api\/production-orders\/[^/]+\/scan-complete-dept$/;

// Shared per-compartment Sew/Uph scan (the merged sticker scanned by either a
// sewing or an upholstery worker; the handler resolves the dept from WHO scans
// and binds the worker token + restricts to FAB_SEW/UPHOLSTERY by construction).
// Same safety shape as scan-complete-dept: open the path, the handler is the gate.
const WORKER_SCAN_COMPLETE_SHARED_RE =
  /^\/api\/production-orders\/[^/]+\/scan-complete-shared$/;

// Per-piece worker scan completion — the PACKING phone sticker routes here. The
// `$` anchor keeps this from matching scan-complete-dept / scan-complete-shared.
// The handler rejects any non-PACKING dept for worker-token callers, so opening
// the path only enables "a logged-in worker completing PACKING".
const WORKER_SCAN_COMPLETE_RE =
  /^\/api\/production-orders\/[^/]+\/scan-complete$/;

// The scanned warehouse pages (rack QR, packing sticker): reading is open, a
// change needs somebody signed in.
function isScanPageWrite(path: string, method: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  return path.startsWith("/api/public/rack-qr/") || path.startsWith("/api/public/rack-write/");
}

function isPublicPath(path: string, method: string, hasWorkerToken: boolean): boolean {
  // With no worker token the office session gate below applies to a change from
  // a scanned page; a worker token is checked by the handler.
  if (isScanPageWrite(path, method) && !hasWorkerToken) return false;
  if (PUBLIC_PATHS.includes(path)) return true;
  if (method === "GET" && FG_UNIT_PUBLIC_GET_RE.test(path)) return true;
  if (method === "POST" && WORKER_SCAN_COMPLETE_DEPT_RE.test(path)) return true;
  if (method === "POST" && WORKER_SCAN_COMPLETE_SHARED_RE.test(path)) return true;
  if (method === "POST" && WORKER_SCAN_COMPLETE_RE.test(path)) return true;
  for (const pfx of PUBLIC_PREFIXES) {
    if (path === pfx || path.startsWith(pfx)) return true;
  }
  return false;
}

type SessionJoinRow = {
  userId: string;
  expiresAt: string;
  role: string;
  isActive: number;
  // Carried on the session (KV-cached) so tenantMiddleware doesn't re-query
  // `SELECT orgId FROM users` on EVERY request — that was the only uncached
  // per-request DB round-trip (perf audit 2026-07-31). orgId is as stable as
  // role (also cached here) and the session cache already invalidates on
  // user/role/password change, so the freshness contract is identical.
  // Optional: an old cached row (pre-this-change) has no orgId → tenant falls
  // back to its live query, so this is fully backward-compatible.
  orgId?: string | null;
  // 'true' while the password is one someone else set. Read through to_jsonb so a
  // database without the column answers null instead of failing every request.
  mustChange?: string | null;
  // 'true' for a session with a fixed end (ticked "Remember me" in the phone
  // app): never renewed. Read through to_jsonb like mustChange.
  fixedEnd?: string | null;
};

// KV session cache (Phase 2.6a).  Key = "sess:" + sha256(token) to avoid
// storing tokens in plaintext as KV keys.  Value = SessionJoinRow JSON.
// TTL = 5 minutes — long enough to absorb the hot API-call pattern
// (dashboard loads fire 5-10 calls/sec per user) without round-tripping
// to D1 every time.
//
// P3.8 — TTL alone is NOT the security boundary for role/session changes.
// Every write that mutates a cached field (role flip, deactivation, logout,
// password reset, delete) explicitly purges the KV entry via
// invalidateSessionCache / purgeUserSessions, so revocation propagates on
// the next request rather than waiting up to TTL seconds. Path A from the
// P3.8 ticket: keep the cheap 5-min TTL, pay the explicit-invalidate cost
// on the rare write side instead of 5x'ing read traffic to D1.
const SESSION_CACHE_TTL_S = 300;

// Sprint 4 — sliding session refresh.
// The /login handler issues a 7-day expiry. authMiddleware (below) extends
// that expiry by SESSION_TTL_MS whenever the remaining lifetime drops below
// SLIDING_REFRESH_THRESHOLD_MS — gated by remaining-lifetime so we don't
// fire a DB write on every request, only ~once per day per active user.
// Net: an active user stays logged in indefinitely; an inactive user logs
// out after 7 days.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SLIDING_REFRESH_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 1 day

// Constant-time string equality — hashes both sides before comparing so the
// comparison time depends only on the hash output length, never the secret
// contents. Same pattern as worker.ts's `constantTimeEqual`. Lives here so
// the scan-worker bypass above can call it without a circular import.
async function constantTimeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

// Refresh user_sessions.last_seen_at for the "Signed-in devices" list
// (lib/user-sessions.ts), skipping the write when it is under 15 minutes old.
// Every error is swallowed — including "column does not exist" before
// ensureSessionDeviceColumns has run on this database: a stale "last active"
// is cosmetic, a failed request is not. Lives here (not in user-sessions.ts)
// because that module imports this one.
const LAST_SEEN_STALE_MS = 15 * 60 * 1000;
async function touchLastSeen(db: D1Database, token: string): Promise<void> {
  const now = Date.now();
  try {
    await db
      .prepare(
        "UPDATE user_sessions SET last_seen_at = ? WHERE token IN (?, ?) AND (last_seen_at IS NULL OR last_seen_at < ?)",
      )
      .bind(new Date(now).toISOString(), ...(await sessionLookupKeys(token)), new Date(now - LAST_SEEN_STALE_MS).toISOString())
      .run();
  } catch {
    /* cosmetic — see comment above */
  }
}

export async function sessionCacheKey(token: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sess:${hex}`;
}

/**
 * Called from /api/auth/logout and any endpoint that deletes user_sessions
 * rows — invalidates the KV cache entry so a logged-out user cannot keep
 * using the token for up to TTL seconds.
 */
export async function invalidateSessionCache(
  kv: KVNamespace | undefined,
  token: string,
): Promise<void> {
  if (!kv || !token) return;
  // A stored "h1:<hex>" already holds the digest the cache key is made from.
  const key = token.startsWith(SESSION_HASH_PREFIX)
    ? `sess:${token.slice(SESSION_HASH_PREFIX.length)}`
    : await sessionCacheKey(token);
  await kv.delete(key);
}

/**
 * Purge ALL active sessions for a user — both the DB rows AND the KV cache
 * entries keyed by each token's hash.  Used when deactivating or deleting
 * a user, resetting a password, or rotating roles.  Without the KV purge a
 * banned user would keep API access for up to SESSION_CACHE_TTL_S.
 */
export async function purgeUserSessions(
  db: D1Database,
  kv: KVNamespace | undefined,
  userId: string,
): Promise<void> {
  // Collect tokens BEFORE deleting the rows — once rows are gone we have no
  // way to know which KV keys to purge.
  const tokensRes = await db
    .prepare("SELECT token FROM user_sessions WHERE userId = ?")
    .bind(userId)
    .all<{ token: string }>();
  const tokens = (tokensRes.results ?? []).map((r) => r.token);

  await db
    .prepare("DELETE FROM user_sessions WHERE userId = ?")
    .bind(userId)
    .run();

  if (kv && tokens.length > 0) {
    await Promise.all(tokens.map((t) => invalidateSessionCache(kv, t)));
  }
  // The AI connector's tokens go with the sessions (deactivate / delete /
  // password reset / role change): an AI app must not outlive the login.
  try {
    await revokeUserTokens(db, userId);
  } catch (err) {
    console.warn("[auth] MCP token revoke failed:", err instanceof Error ? err.message : String(err));
  }
}

// Parse a single cookie value out of the Cookie header, RFC-6265-lite.
// Returns null if the cookie isn't present or the header is missing.
export function readCookie(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  // Cookies are separated by "; " — split is good enough; we URL-decode
  // values just in case (login-issued tokens are URL-safe so this is a no-op
  // for them, but invite-acceptance flows could in theory percent-encode).
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    const v = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return null;
}

// Names used by the dashboard cookie session (Sprint 7). Worker portal does
// NOT use these — it stays on `x-worker-token`.
export const SESSION_COOKIE = "hookka_session";
export const CSRF_COOKIE = "hookka_csrf";
export const CSRF_HEADER = "x-csrf-token";

// Methods that need CSRF protection. GET/HEAD/OPTIONS never mutate state and
// are exempt — also matches what browser-issued same-origin requests can do
// from a cross-origin form/img/script tag without scripting.
const CSRF_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const authMiddleware: MiddlewareHandler<Env> = async (c, next) => {
  const path = c.req.path;

  // CORS preflight — let the cors() middleware handle it.
  if (c.req.method === "OPTIONS") return next();

  // Anything outside /api/* is served as a static asset — the middleware is
  // only registered under /api/* in worker.ts, but guard here too.
  if (!path.startsWith("/api/")) return next();

  // Background scan worker bypass (added 2026-06-29 — async scan queue).
  // The /api/scan-queue/* upload endpoint stores file bytes and returns a
  // batchId; processBatch() runs under waitUntil() and self-calls the
  // existing /api/scan-po/extract or /api/scan-supplier/extract endpoint
  // with the stashed bytes. That fetch carries NO user session (the
  // operator may have closed their tab), so the only credential is a
  // shared secret. Same constant-time pattern as MAIL_INBOUND_SECRET /
  // PUSH_CRON_SECRET — only those two extract paths are eligible.
  const scanWorkerHeader = c.req.header("x-scan-worker") || "";
  const scanWorkerSecret = (
    c.env as unknown as { SCAN_WORKER_TOKEN?: string }
  ).SCAN_WORKER_TOKEN;
  if (
    scanWorkerHeader &&
    scanWorkerSecret &&
    scanWorkerSecret.length >= 16 &&
    (path === "/api/scan-po/extract" || path === "/api/scan-supplier/extract") &&
    c.req.method === "POST" &&
    (await constantTimeEqualStr(scanWorkerHeader, scanWorkerSecret))
  ) {
    // Stamp a system actor so requirePermission() inside the route allows
    // through. SUPER_ADMIN bypass is unconditional (see lib/rbac.ts).
    (c as unknown as { set: (k: string, v: unknown) => void }).set(
      "userId",
      "scan-worker",
    );
    (c as unknown as { set: (k: string, v: unknown) => void }).set(
      "userRole",
      "SUPER_ADMIN",
    );
    return next();
  }

  const isPublic = isPublicPath(path, c.req.method, !!c.req.header("x-worker-token"));
  // Not 401 for a scanned page's change: the app's fetch wrapper would leave for
  // the office sign-in; the page shows its own sign-in card and keeps its list.
  const noSession = () =>
    isScanPageWrite(path, c.req.method)
      ? c.json({ success: false, error: "Sign in first.", code: "SIGN_IN_REQUIRED" }, 403)
      : c.json({ success: false, error: "Unauthorized" }, 401);

  // -------- Token resolution -------------------------------------------
  // Sprint 7: prefer the HttpOnly `hookka_session` cookie. Fall back to the
  // legacy `Authorization: Bearer <token>` for one release while clients
  // roll over (and to keep ad-hoc `curl` workflows working).
  const cookieHeader = c.req.header("cookie");
  const cookieToken = readCookie(cookieHeader, SESSION_COOKIE);
  let token: string | null = cookieToken;
  if (!token) {
    const authHeader = c.req.header("authorization") || "";
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match) token = match[1].trim();
  }
  if (!token) {
    if (isPublic) return next();
    return noSession();
  }

  // -------- MCP connector token (docs/plans/mcp-connector.md) ----------
  // An AI app's `hkmcp_` token is honoured ONLY on the in-process call the
  // MCP tool runner makes (routes/mcp.ts innerGet, proven by MCP_INNER_HEADER)
  // and ONLY for GET: the connector is read-only by construction, and the
  // token cannot be replayed straight at /api/* to skip its module gate and
  // field redaction (owner 2026-11-25 「确保安全性问题」).
  // The ONE exception to GET-only (owner 2026-11-26 「先确认再做」): a meeting
  // or an email the person confirmed — inner secret + action header + an action
  // armed for this token/method/path in this request + ACTION_ALLOWLIST, all in
  // mcp-inner.ts takeConfirmedAction. Anything else stays 403.
  // A trial of a proposed change is no such action: it passes on a database that
  // cannot write, only for its own token, method and path (mcp-trial.ts). It is
  // not read from the request, so nobody can ask for one from outside.
  if (!cookieToken && token.startsWith(MCP_TOKEN_PREFIX)) {
    if (!isMcpInner(c.req.header(MCP_INNER_HEADER))) {
      return c.json({ success: false, error: "AI connector tokens are only accepted through /api/mcp" }, 403);
    }
    const mcpWrite = c.req.method !== "GET" && c.req.method !== "HEAD";
    const trial = currentTrial();
    if (mcpWrite && !trial && !c.req.header(MCP_ACTION_HEADER)) {
      return c.json({ success: false, error: "The AI connector is read-only" }, 403);
    }
    // Verified at the door of this same request (routes/mcp.ts); else check now.
    const id = recallVerified<McpIdentity>(token) ?? (await resolveAccessToken(c.var.DB, token).catch(() => null));
    if (!id) return c.json({ success: false, error: "Unauthorized" }, 401);
    const allowed = (): boolean =>
      trial
        ? c.var.DB === trial.db && trial.tokenId === id.tokenId && trial.method === c.req.method && trial.path === path && isAllowlisted(c.req.method, path)
        : takeConfirmedAction(c.req.header(MCP_ACTION_HEADER), id.tokenId, c.req.method, path);
    if (mcpWrite && !allowed()) {
      return c.json({ success: false, error: "The AI connector is read-only" }, 403);
    }
    const setVar = (c as unknown as { set: (k: string, v: unknown) => void }).set;
    setVar.call(c, "userId", id.userId);
    setVar.call(c, "userRole", id.role);
    if (id.orgId) setVar.call(c, "orgId", id.orgId);
    setVar.call(c, "mcpTokenId", id.tokenId);
    return next();
  }

  // -------- CSRF: double-submit cookie ---------------------------------
  // Only enforce when the caller authenticated via the cookie path (the
  // browser session). Bearer-token callers (legacy + scripts) are immune to
  // browser-style CSRF because no browser auto-attaches the bearer header
  // cross-origin.
  if (cookieToken && CSRF_METHODS.has(c.req.method)) {
    const csrfCookie = readCookie(cookieHeader, CSRF_COOKIE);
    const csrfHeader = c.req.header(CSRF_HEADER);
    if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
      return c.json(
        { success: false, error: "CSRF token missing or invalid" },
        403,
      );
    }
  }

  // The key store's copy first — saves the database round trip — but never waited for long.
  const cacheKey = await sessionCacheKey(token);
  let row: SessionJoinRow | null = null;
  const kv = c.env.SESSION_CACHE;
  const askSession = async (): Promise<SessionJoinRow | null> =>
    c.var.DB.prepare(
      `SELECT s.userId AS userId, s.expiresAt AS expiresAt,
              u.role AS role, u.isActive AS isActive, u.orgId AS orgId,
              (to_jsonb(u) ->> 'must_change_password') AS must_change,
              (to_jsonb(s) ->> 'fixed_end') AS fixed_end
         FROM user_sessions s
         JOIN users u ON u.id = s.userId
        WHERE s.token IN (?, ?) AND ${UNCACHED}
        LIMIT 1`,
    )
      .bind(...(await sessionLookupKeys(token)))
      .first<SessionJoinRow>();
  const keepSession = async (session: SessionJoinRow): Promise<void> => {
    // expirationTtl capped at the session expiry to avoid serving a stale
    // session past its real expiry.  min(300s, remaining-lifetime).
    const remainingMs = new Date(session.expiresAt).getTime() - Date.now();
    const ttl = Math.max(
      1,
      Math.min(SESSION_CACHE_TTL_S, Math.floor(remainingMs / 1000)),
    );
    // "Signed-in devices" last-active time (lib/user-sessions.ts). Only when
    // there was no copy, so at most once per SESSION_CACHE_TTL_S per session,
    // and never awaited — it cannot slow or fail this request.
    await Promise.all([
      kv.put(cacheKey, JSON.stringify(session), { expirationTtl: ttl }),
      touchLastSeen(c.var.DB, token),
      hashStoredToken(c.var.DB, "user_sessions", token),
    ]);
  };
  try {
    row = kv
      ? await copyOrAsk<SessionJoinRow | null>(
          c,
          () => kv.get<SessionJoinRow>(cacheKey, { type: "json" }),
          askSession,
          { put: keepSession, drop: () => kv.delete(cacheKey) },
        )
      : await askSession();
  } catch (err) {
    // DB unreachable while verifying the session (the adapter already
    // retried a transient connection-create failure once). This is NOT a
    // "logged out" condition — returning 401 here would force-bounce an
    // authenticated user to /login on a momentary DB blip (the weak-wifi
    // "一直被登出"). Return a retriable 503 instead; the client keeps its
    // session and retries. Public routes still fall through to next().
    if (isPublic) return next();
    console.warn(
      "[auth] session verify failed (DB):",
      err instanceof Error ? err.message : String(err),
    );
    return c.json(
      { success: false, error: "Auth service busy — please retry." },
      503,
    );
  }

  if (!row) {
    if (isPublic) return next();
    return noSession();
  }
  if (row.isActive !== 1) {
    if (isPublic) return next();
    return noSession();
  }

  // Rollup: keep S4's millisecond-style time comparison (sliding-refresh
  // below uses these locals). Keep S1's soft-auth fallback so an expired
  // session on a public route falls through to next() instead of 401.
  const nowMs = Date.now();
  const expiresMs = new Date(row.expiresAt).getTime();
  if (expiresMs <= nowMs) {
    if (isPublic) return next();
    return noSession();
  }

  // A password someone else set opens only the account's own pages (change it, sign
  // out). Changing it ends the session, so the cached row cannot outlive the flag.
  if (row.mustChange === "true" && !isPublic && !path.startsWith("/api/auth/")) {
    return c.json({ success: false, error: "Choose your own password first, then continue." }, 403);
  }

  // Sprint 4 — sliding session refresh.
  // Gate the DB write by remaining-lifetime so an active user fires the
  // UPDATE at most ~once per day, not on every request. After the push,
  // expiresAt is now+SESSION_TTL_MS; the KV cache is invalidated so the
  // next request reads the fresh row from Postgres (slight extra latency
  // for that one request, but cheaper than wedging a stale expiry into
  // every cached entry).
  const remainingMs = expiresMs - nowMs;
  if (remainingMs < SLIDING_REFRESH_THRESHOLD_MS && row.fixedEnd !== "true") {
    const newExpires = new Date(nowMs + SESSION_TTL_MS).toISOString();
    // Fire-and-forget — extending a session is non-critical to the
    // current request. If it fails the user just gets a normal expiry
    // window and re-logs-in next time. waitUntil keeps the Worker alive
    // long enough for the write to land without blocking the response.
    c.executionCtx.waitUntil(
      Promise.all([
        sessionLookupKeys(token).then(([hashed, asIs]) =>
          c.var.DB.prepare("UPDATE user_sessions SET expiresAt = ? WHERE token IN (?, ?)")
            .bind(newExpires, hashed, asIs)
            .run(),
        ),
        invalidateSessionCache(kv, token),
      ]).catch((err) => {
        console.warn("[auth] sliding-refresh failed:", err);
      }),
    );
  }

  // Stash on ctx so downstream handlers can read via c.get('userId').
  // Cast avoids needing to touch the exported Env in worker.ts.
  (c as unknown as { set: (k: string, v: unknown) => void }).set(
    "userId",
    row.userId,
  );
  (c as unknown as { set: (k: string, v: unknown) => void }).set(
    "userRole",
    row.role,
  );
  // Hand the resolved orgId to tenantMiddleware so it can skip its own
  // `SELECT orgId FROM users` DB round-trip (perf audit 2026-07-31). Only set
  // when the (possibly KV-cached) session row actually carries it; an old
  // cached row without orgId leaves this unset and tenant falls back to its
  // live query — fail-closed and backward-compatible.
  if (row.orgId) {
    (c as unknown as { set: (k: string, v: unknown) => void }).set(
      "orgId",
      row.orgId,
    );
  }
  // A write the person approved in Hookka for their AI app (mcp-admin.ts
  // /me/approvals/:id/approve): marked so the audit says ai-connector.
  const approvedNonce = c.req.header(MCP_APPROVED_HEADER);
  if (approvedNonce && c.req.method !== "GET" && takeApprovedWrite(approvedNonce, String(row.userId), c.req.method, path)) {
    (c as unknown as { set: (k: string, v: unknown) => void }).set("mcpApprovedWrite", true);
  }

  await next();
};
