// ---------------------------------------------------------------------------
// Hono app for Cloudflare Pages Functions — the hookka-erp backend.
//
// Data layer:
//   Browser → Pages Functions (this app) → SupabaseAdapter (c.var.DB)
//     → postgres.js → Hyperdrive (CF pool) → Supabase Postgres (Singapore)
//
// Note: TypeScript types still reference `D1Database` because route code
// uses the SQLite-flavoured prepare/bind/all interface. SupabaseAdapter
// implements that interface over Postgres. There is no real D1 binding —
// it was retired 2026-04-27 (commit 7059259); see docs/archive/d1-retirement-plan.md.
//
// Key bindings (wrangler.toml):
//   HYPERDRIVE       — production/preview Postgres pool to Supabase
//   SESSION_CACHE    — KV cache for auth sessions + hot lookup tables
//
// Per-request lifecycle:
//   1. CORS       — allow Pages origin + local Vite dev
//   2. timingMdw  — emits [req] / [slow-req] log lines for wrangler tail
//   3. dbInject   — constructs a SupabaseAdapter over Hyperdrive and
//                   stashes it on c.var.DB. Every authenticated route
//                   below this line transacts via c.var.DB.
//   4. authMdw    — Bearer-token gate with KV session cache (see
//                   lib/auth-middleware.ts); public endpoints registered
//                   BEFORE this line bypass auth by virtue of order.
//   5. Route handlers — imported from routes/* (Supabase-backed).
// ---------------------------------------------------------------------------
import { Hono, type Context } from "hono";
import { customerScopeMiddleware, customerScopeWriteGuard } from "./lib/customer-scope";
import { currentTrial } from "./lib/mcp-trial";
import { isTransientDbError } from "./lib/supabase-compat";
import { refusedReads } from "./lib/refused-reads";
import { CAME_AT_HEADER } from "./lib/system-upgrade";
import { runNightlyGlPostings } from "./lib/nightly-gl-post";
import { noteJob, noteMailIn } from "./lib/job-notes";
import { cors } from "hono/cors";

export type Env = {
  Bindings: {
    // D1 binding removed 2026-04-27 (Phase 7). Every route uses c.var.DB
    // which is the SupabaseAdapter→Postgres adapter set up in middleware below.
    // The Bindings shape no longer exposes a raw D1Database — if a route
    // accidentally reaches for `c.env.DB`, TypeScript will catch it.
    ENVIRONMENT: string;
    API_CORS_ORIGIN: string;
    APP_URL: string;              // e.g. "http://localhost:8788" or "https://hookka-erp-testing.pages.dev"
    RESEND_API_KEY?: string;      // Optional — set via wrangler secret for prod, .dev.vars for local
    RESEND_FROM_EMAIL: string;    // e.g. "Hookka Manufacturing ERP <onboarding@resend.dev>"
    ANTHROPIC_API_KEY?: string;   // Claude API key — Pages secret, see MISSING_ANTHROPIC_KEY_ERROR in lib/claude-fetch.ts. Used by routes/scan-po.ts.
    // Per-user daily cap on AI Assistant questions (routes/assistant.ts).
    // String so it can be set as a plain wrangler [var]; parsed to int with
    // a default of 10 in src/api/lib/assistant-daily-quota.ts. Applies to
    // every user including SUPER_ADMIN. Set to "0" to disable the cap.
    ASSISTANT_DAILY_LIMIT?: string;
    // Temporary kill-switch for the Hookka AI assistant (routes/assistant.ts).
    // When exactly "false", POST /api/assistant/chat returns a normal 200 SSE
    // reply with a "turned off" message before any model call. Unset or any
    // other value leaves behavior unchanged. Set "true" or remove to re-enable.
    ASSISTANT_ENABLED?: string;
    // Supabase (Phase 2+). Transaction-mode pooler on port 6543.
    // Local dev uses DATABASE_URL directly from .dev.vars.
    // Production / preview use the HYPERDRIVE binding below (required to
    // avoid Workers subrequest limits; see wrangler.toml).
    DATABASE_URL?: string;
    SUPABASE_URL?: string;
    SUPABASE_SERVICE_KEY?: string;
    HYPERDRIVE: Hyperdrive;
    // Staging Hyperdrive — bound on every deploy alongside prod. Worker
    // routes to it when c.env.ENVIRONMENT === 'preview'. See
    // wrangler.toml comment for why this is necessary.
    HYPERDRIVE_STAGING?: Hyperdrive;
    // Shared secret expected on /api/internal/* routes that are meant to
    // be invoked by cron / ops tooling only (not public traffic).
    CRON_SECRET?: string;
    // Shared secret expected on POST /api/mail-center/inbound — the standalone
    // Cloudflare Email Worker presents it as the x-mail-secret header so the
    // userless inbound-mail ingestion can bypass authMiddleware safely. Set
    // via `wrangler secret put MAIL_INBOUND_SECRET` (>= 16 chars).
    MAIL_INBOUND_SECRET?: string;
    // Per-request hot cache — auth sessions + hot lookup tables (Phase 2.6/4).
    SESSION_CACHE: KVNamespace;
    // Supabase Storage credentials — replaces the legacy FILES (R2) binding.
    // SUPABASE_PROJECT_REF is the project slug (public, set in wrangler.toml
    // [vars]); SUPABASE_SERVICE_KEY is the service_role key (set via
    // `wrangler secret put SUPABASE_SERVICE_KEY`). Both optional during
    // rollout — src/api/lib/supabase-storage.ts throws
    // SupabaseStorageNotConfiguredError when missing, and the file-asset
    // routes (src/api/routes/files.ts) map that to 503.
    SUPABASE_PROJECT_REF?: string;
    // Cloudflare Queues binding for async PO emission cascade (Phase C #3).
    // Optional — falls back to synchronous inline call when absent.
    PO_EMISSION_QUEUE?: Queue;
    // OAuth client credentials (Phase B.3 / C #6).  Set via `wrangler secret put`.
    OAUTH_GOOGLE_CLIENT_ID?: string;
    OAUTH_GOOGLE_CLIENT_SECRET?: string;
    OAUTH_GOOGLE_REDIRECT_URI?: string;
    OAUTH_GOOGLE_HOSTED_DOMAIN?: string;
    JWT_SECRET?: string;
    // Optional: Sentry / GlitchTip DSN for worker-side error reporting.
    // Set via `wrangler secret put SENTRY_DSN`. When unset, app.onError
    // logs to wrangler-tail only (no third-party hop).
    SENTRY_DSN?: string;
    // Google Sheets bidirectional sync (see docs/SHEETS-SYNC.md). All three
    // are optional — when any is missing the sheets-sync helpers silently
    // no-op and the webhook + backfill routes return 503.
    GOOGLE_SHEETS_SA_KEY?: string;     // Full service-account JSON (stringified)
    SHEETS_SYNC_SECRET?: string;       // HMAC secret shared with Apps Script
    SHEETS_SPREADSHEET_ID?: string;    // Target spreadsheet id
    // Daily reports — efficiency / schedule / overdue. Optional override:
    // comma-separated list of email addresses that receive the cron-pushed
    // reports. When unset, the worker falls back to every active SUPER_ADMIN's
    // email (matched on the role NAME via users.role / roles.name — NOT on
    // users.roleId, which is a FK holding 'role_super_admin'; that mismatch was
    // BUG-2026-07-17-003 and silently sent the morning brief to nobody). See
    // resolveRecipients in src/api/routes/reports.ts.
    DAILY_REPORT_RECIPIENTS?: string;
    // GitHub Actions health — surfaces CI / automation failures on
    // IT Support instead of emailing the owner on every failure.
    // GITHUB_TOKEN: a fine-grained, READ-ONLY PAT (Actions: read-only on this
    // repo) set via `wrangler secret put GITHUB_TOKEN`. When unset, the
    // dashboard panel shows a "not connected" note and nothing is fetched.
    // GITHUB_REPO: optional "owner/repo" override (var, public); defaults to
    // the known slug in admin-health.ts. See routes/admin-health.ts
    // GET /github-runs.
    GITHUB_TOKEN?: string;
    GITHUB_REPO?: string;
    // Web Push (Worker Portal notifications). VAPID keypair for signing the
    // push requests + encrypting payloads (see src/api/lib/web-push.ts).
    // VAPID_PUBLIC_KEY is a public value (also baked into the client as a
    // fallback); VAPID_PRIVATE_KEY is a secret (`wrangler secret put`).
    // VAPID_SUBJECT is the mailto:/https: contact RFC 8292 requires.
    VAPID_PUBLIC_KEY?: string;
    VAPID_PRIVATE_KEY?: string;
    VAPID_SUBJECT?: string;
    // Shared secret the clock-reminder cron presents as x-push-secret on
    // POST /api/push/clock-reminder (server→server, not CSRF). Set via
    // `wrangler secret put PUSH_CRON_SECRET` (>= 16 chars).
    PUSH_CRON_SECRET?: string;
    // Background scan-queue worker (2026-06-29). The processBatch() helper
    // in routes/scan-queue.ts re-uploads stashed file bytes to the existing
    // /api/scan-po/extract / /api/scan-supplier/extract endpoints WITHOUT a
    // user session (the operator may have closed their tab). It presents
    // this shared secret as the x-scan-worker header; auth-middleware
    // bypasses the dashboard gate on a constant-time match. Set via
    // `wrangler secret put SCAN_WORKER_TOKEN` (>= 16 chars). When unset,
    // the queue worker cannot drive extractions — uploads still queue but
    // every row will land in 'failed' with a clear error message.
    SCAN_WORKER_TOKEN?: string;
    // IT Support (routes/it-support.ts). Tickets live in the Houzs IT Hub;
    // IT_HUB_URL is its origin (public, a [vars] entry or a Pages variable),
    // IT_HUB_API_KEY is Hookka's key for it (`wrangler pages secret put`).
    // With either unset the routes answer 503 and the page says so.
    IT_HUB_URL?: string;
    IT_HUB_API_KEY?: string;
    // The hub sends this as x-it-hub-secret when it pushes a ticket event to
    // /api/it-support/hub-events (>= 16 chars). Unset: that endpoint answers 503.
    IT_HUB_WEBHOOK_SECRET?: string;
    // Houzs Connect (the company chat) sends this as a Bearer token to
    // /api/connect/verify-login when Hookka staff sign in there; the same value
    // is HOOKKA_LOGIN_KEY on the houzs-connect Worker (`wrangler pages secret
    // put`). Unset: that endpoint answers 503.
    CONNECT_LOGIN_KEY?: string;
    // Where Connect is told that a password changed or an account was switched
    // off (lib/connect-notify.ts). Unset: the built-in address.
    CONNECT_BASE_URL?: string;
    // Houzs HRMS clock-record push (lib/hrms-push.ts): HRMS_ATTENDANCE_KEY is
    // HOOKKA_ATTENDANCE_KEY on the houzs-hrms-api Worker (`wrangler pages secret
    // put`, 32+ characters). Unset: nothing is sent. HRMS_ATTENDANCE_URL
    // overrides the built-in address.
    HRMS_ATTENDANCE_KEY?: string;
    HRMS_ATTENDANCE_URL?: string;
    // The maintenance switch (docs/MAINTENANCE-SWITCH.md). CODE is a [vars] entry;
    // HOLD_KEYS is a secret, "1:<32 random bytes, base64>"; FORCE_OPEN_UNTIL is set
    // by hand in an emergency only, a time at most 24 hours ahead.
    SYSTEM_UPGRADE_CODE?: string;
    SYSTEM_UPGRADE_HOLD_KEYS?: string;
    SYSTEM_UPGRADE_FORCE_OPEN_UNTIL?: string;
  };
  // Per-request variables.  DB is the Supabase-backed D1-compat adapter
  // installed by the middleware below; typed as D1Database so existing route
  // code keeps its D1 type surface without any `any` casts.  dbTimer is the
  // per-request DB-time aggregator created by timingMiddleware and consumed
  // by instrumentD1 (see lib/observability.ts).
  Variables: {
    DB: D1Database;
    dbTimer: import("./lib/observability").DbTimer;
    /** Set by a streamed list that already dropped other salespeople's rows. */
    rowsCustomerScoped?: true;
    /** This reader waits for an up-to-date answer: no older copy with the rebuild behind it. */
    freshCopy?: true;
  };
};

const app = new Hono<Env>();

// Before anything else: the cache this request sees is its own site's, never the
// other site's (lib/site-scope.ts).
app.use("*", (c, next) => {
  c.env = scopeEnv(c.env, c.req.url);
  return next();
});

// Stickers printed while a browser sat on the bare pages.dev domain carry
// that origin, so floor phones split across two hosts (seen in the
// 2026-12-26 stuck-board stack traces). Fold the bare domain back onto the
// custom one — path and query kept, so every old sticker still resolves;
// 308 keeps the method for any stale phone still POSTing here. Preview
// deployments (staging.…pages.dev etc.) are subdomains and do not match.
app.use("*", async (c, next) => {
  const u = new URL(c.req.url);
  // Pages and assets only: the cron jobs (warm-lists / warm-daily) and other
  // service callers POST /api/* on the bare domain, and a 308 would silently
  // kill them (curl does not follow by default). Browsers are the ones split
  // across hosts; APIs are host-agnostic.
  if (u.hostname === "hookka-erp-testing.pages.dev" && !u.pathname.startsWith("/api/")) {
    u.hostname = "erp.hookka.com";
    return c.redirect(u.toString(), 308);
  }
  return next();
});

// CORS — allow the Pages origin + local Vite dev server. Override via
// wrangler.toml [vars] API_CORS_ORIGIN for preview/prod.
//

// MCP connector (docs/plans/mcp-connector.md): AI apps call discovery, client
// registration, token and /api/mcp from their own servers or browsers. These
// endpoints use no cookies (Bearer / PKCE only), so an open CORS policy is
// safe and needed by browser-based MCP clients. Registered BEFORE cors().
const MCP_OPEN_CORS = /^\/(\.well-known\/oauth-[a-z-]+(\/.*)?|api\/mcp(\/oauth\/(token|register))?)$/;
app.use("*", async (c, next) => {
  if (!MCP_OPEN_CORS.test(c.req.path)) return next();
  const h = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "600",
  };
  if (c.req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
  await next();
  for (const [k, v] of Object.entries(h)) c.res.headers.set(k, v);
});

// 2026-05-27 — Custom-domain transition (erp.hookka.com.my). The
// allowlist now accepts a comma-separated list so we can serve BOTH
// the new prod domain AND the old hookka-erp-testing.pages.dev URL
// during the cutover window. Example wrangler.toml value:
//
//   API_CORS_ORIGIN = "https://erp.hookka.com.my,https://hookka-erp-testing.pages.dev"
//
// Trailing whitespace tolerated. Trailing slashes stripped. Empty
// entries dropped. Once the cutover is verified live and the old
// domain has had its grace period, simplify back to a single value.
app.use(
  "*",
  cors({
    origin: (origin, c) => {
      const raw: string[] = (c.env.API_CORS_ORIGIN || "http://localhost:3000")
        .split(",")
        .map((s: string) => s.trim().replace(/\/+$/, ""))
        .filter((s: string) => s.length > 0);
      const incoming = (origin ?? "").replace(/\/+$/, "");
      // Accept any configured origin and the wrangler-dev default.
      if (raw.includes(incoming) || incoming === "http://localhost:8787") {
        return origin;
      }
      return null;
    },
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);

// Request timing — emits `[req] ...` / `[slow-req] ...` lines to console so
// `wrangler tail` surfaces per-request duration. Registered before auth so
// even 401s are timed.
app.use("/api/*", timingMiddleware);

// No-cache headers on every API response. Cloudflare's edge / browser HTTP
// cache MUST NOT cache dynamic data — when the user resets D1 (or any backend
// data changes), the next API call has to hit Pages Functions, not a stale
// edge response. Without this, after a wrangler `--remote` UPDATE the user
// kept seeing pre-reset rows for minutes (Wei Siang Apr 26 2026).
//
// Also applies HTTP security headers — defence in depth in case a future
// XSS sink slips in. Today the SPA has no `dangerouslySetInnerHTML`, no
// JSX text rendering of unsanitised HTML, and the auth flow uses Bearer
// tokens (so CSRF isn't applicable yet) — but headers are cheap and
// catch regressions.
app.use("/api/*", async (c, next) => {
  await next();
  // Product photos only (routes/files.ts): a file id never gets another picture.
  const kept = c.res.status === 200 && c.res.headers.get("Cache-Control") === KEPT_PICTURE;
  // An ETag reply (the production-orders list, and the polled lists tagged by
  // lib/poll-etag.ts) may be kept by this browser
  // only, and must be revalidated every time: the server answers 304 when it
  // is unchanged. Everything else stays no-store.
  c.res.headers.set(
    "Cache-Control",
    kept ? KEPT_PICTURE
      : c.res.headers.has("ETag")
        ? "private, no-cache"
        : "no-store, no-cache, must-revalidate, max-age=0",
  );
  if (!kept) {
    c.res.headers.set("Pragma", "no-cache");
    c.res.headers.set("Expires", "0");
  }

  // Don't sniff MIME — protects /api/files/:id/stream and any future
  // attachment-serving endpoint from polyglot files.
  c.res.headers.set("X-Content-Type-Options", "nosniff");
  // Block embedding in iframes — clickjacking protection.
  c.res.headers.set("X-Frame-Options", "DENY");
  // HSTS — force HTTPS for one year. Cloudflare already enforces this
  // at the edge, but an explicit header survives proxy chains.
  c.res.headers.set(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  // Don't leak full URLs (which carry record IDs) when the user clicks
  // a link to an external site.
  c.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  // Disable powerful APIs by default. Camera (QR scan + punch photo) and
  // geolocation (punch soft-geofence) are kept on `self` — WITHOUT geolocation=(self)
  // the browser blocks navigator.geolocation and every punch records NO GPS, so the
  // off-site geofence can never fire. The rest stay off.
  c.res.headers.set(
    "Permissions-Policy",
    "camera=(self), microphone=(), geolocation=(self), payment=(), usb=()",
  );
});

// Security headers on non-/api/* routes too (the SPA HTML shell + static
// assets). Pages serves these directly when the request path doesn't match
// a Function route; we still want headers.
app.use("*", async (c, next) => {
  await next();
  if (!c.req.path.startsWith("/api/")) {
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    c.res.headers.set("X-Frame-Options", "DENY");
    c.res.headers.set(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
    c.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    c.res.headers.set(
      "Permissions-Policy",
      "camera=(self), microphone=(), geolocation=(self), payment=(), usb=()",
    );
    // Report-only: nothing is blocked. The same policy as public/_headers; tests/push-headers-heartbeat.test.mjs keeps the two equal.
    c.res.headers.set(
      "Content-Security-Policy-Report-Only",
      [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https://*.sentry.io",
        "worker-src 'self' blob:",
        "frame-src 'self' blob: data:",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
      ].join("; "),
    );
  }
});

/** The database was briefly away or too busy: "try again", which the screens do by themselves. */
const databaseAway = (c: { json: Context<Env>["json"] }, ref?: string): Response =>
  c.json({ success: false, error: "The database is briefly unavailable. Please try again.", transient: true, ref }, 503, { "Retry-After": "2" });

// DB injection — wraps the Hyperdrive-pooled Supabase client in a D1-compatible
// adapter and exposes it as `c.var.DB`.  Routes use this instead of raw D1.
// Which database: see lib/db-url.ts.
// Must run before authMiddleware (which itself hits the DB to verify tokens).
// The adapter is further wrapped in instrumentD1 so every prepare/all/first/
// run/batch emits a [slow-query] line when it exceeds SLOW_QUERY_MS.
app.use("/api/*", async (c, next) => {
  // A proposed AI change that is only tried (lib/mcp-trial.ts): its own read-only
  // handle, no cache versions to move, and never the scope of the request around it.
  const trial = currentTrial();
  if (trial) {
    c.set("DB", trial.db);
    const { aiUsageScope } = await import("./lib/ai-usage");
    return aiUsageScope.run({ db: trial.db, waitUntil: null }, next);
  }
  const { SupabaseAdapter } = await import("./lib/supabase-compat");
  const { getSql } = await import("./lib/db-pg");
  const { instrumentD1 } = await import("./lib/observability");
  // Prefer Hyperdrive binding (production / preview on Cloudflare).  Fall
  // back to DATABASE_URL env var only for local dev without Hyperdrive.
  const url = pickDbUrl(c.env, c.req.url);
  if (!url) throw new Error("No database connection string available (HYPERDRIVE or DATABASE_URL)");
  const base = new SupabaseAdapter(getSql(url));
  const adapter = base as unknown as D1Database;
  const timer = c.get("dbTimer"); // set by timingMiddleware
  const timed = instrumentD1(adapter, new URL(c.req.url).pathname, timer, c.env);
  // The test site's Hyperdrive keeps the answer to a plain SELECT for a minute,
  // the live one keeps none: there every read goes inside a transaction. This wrap
  // stands outside the timer, or a route's own freshReads cannot open its statements.
  const { freshReads } = await import("./lib/db-reads");
  c.set("DB", isPreviewHostname(c.req.url) ? freshReads(timed) : timed);
  // Every write to a reference table moves its cache version (lib/ref-cache.ts).
  const { refWriteTracker } = await import("./lib/ref-cache");
  const refWrites = refWriteTracker(c.var.DB);
  base.onWrite = refWrites.onWrite;
  // Claude calls made while handling this request (or in its waitUntil work) are
  // logged to ai_usage_events through this scope; see lib/ai-usage.ts.
  const { aiUsageScope } = await import("./lib/ai-usage");
  let waitUntil: ((p: Promise<unknown>) => void) | null = null;
  try {
    const ctx = c.executionCtx;
    waitUntil = (p) => ctx.waitUntil(p);
  } catch {
    /* no ExecutionContext (tests): the write is not kept alive past the request */
  }
  try {
    await aiUsageScope.run({ db: c.var.DB, waitUntil }, next);
  } finally {
    await refWrites.flush();
  }
  // A route that catches its own errors answers 500 also when the database was only
  // too busy to answer. The screens ask a 503 again by themselves, a 500 never.
  // Reads only: nobody may repeat a save because of this.
  if (c.res.status === 500 && ["GET", "HEAD"].includes(c.req.method) && refusedReads(base).some(isTransientDbError)) {
    c.res = databaseAway(c);
  }
});

// ---------------------------------------------------------------------------
// Public routes (registered BEFORE authMiddleware)
// ---------------------------------------------------------------------------

// Health check — used by Pages build step and uptime monitors.
app.get("/api/health", (c) =>
  c.json({
    ok: true,
    runtime: "cloudflare-workers",
    env: c.env.ENVIRONMENT,
    isPreview: isPreviewHostname(c.req.url),
    host: new URL(c.req.url).hostname,
    // The commit this deploy was built from (deploy.yml stamps it).
    commit: BUILD_COMMIT,
    ts: Date.now(),
  }),
);

// Heartbeat — used to monitor the Hyperdrive → Supabase path stays healthy.
// Reveals only Postgres `NOW()` and a table count — no business data.  Kept
// public so uptime monitors and the CI smoke run without an auth dance.
app.get("/api/pg-ping", async (c) => {
  try {
    const { getSql } = await import("./lib/db-pg");
    const url = pickDbUrl(c.env, c.req.url);
    if (!url) throw new Error("No database connection string");
    const sql = getSql(url);
    const t0 = Date.now();
    const rows = (await sql`SELECT NOW() AS now, (SELECT count(*)::int FROM pg_tables WHERE schemaname = current_schema()) AS table_count`) as unknown as { now: unknown; tableCount: number }[];
    const ms = Date.now() - t0;
    return c.json({
      ok: true,
      elapsedMs: ms,
      via: c.env.HYPERDRIVE ? "hyperdrive" : "direct",
      ...rows[0],
    });
  } catch (e) {
    // Do NOT echo driver error messages — they can leak schema / table names.
    console.error("[pg-ping] error:", e);
    return c.json({ ok: false, error: "health check failed" }, 500);
  }
});

// PR 2 (2026-05-20) — /api/internal/refresh-mvs deleted along with the
// 9901/9902 Materialized Views it served. The dashboard now reads from
// the application-managed dashboard_snapshot table (PR 1). The Layer 3
// equivalent of this endpoint is /api/internal/rebuild-dashboard-snapshot
// (in PR 1), also CRON_SECRET-gated, called nightly at 02:00 SGT.

// PR 1 (2026-05-20) — Dashboard snapshot Layer 3 reconciliation.
//
// Nightly cron at 02:00 SGT (.github/workflows/rebuild-dashboard-snapshot.yml)
// hits this endpoint to force-invalidate the dashboard_snapshot for every
// tenant. The next read of /api/dashboard/overview re-computes against
// fresh data and writes the new row. This is belt-and-braces protection
// vs any silent drift that escaped Layer 1 (write-through) and Layer 2
// (read-time MAX(updated_at) check) — e.g. an admin script that UPDATEs
// a source table without bumping its updated_at column.
//
// Same CRON_SECRET pattern as /api/internal/refresh-mvs.
// Floor Live daily snapshot (owner 2026-11-10: "每天存一份"). Saves each
// closed day once into floor_live_snapshots; an existing day is never
// overwritten. Body: {} = yesterday (Malaysia) and any of the 6 days before it
// that was missed; {"date":"Y-M-D"}; or
// {"from":"Y-M-D","to":"Y-M-D"} to back-fill (max 120 days, never today).
// Nightly at 02:15 MYT by agent-heartbeat-worker, after the automatic clock-outs;
// .github/workflows/floor-live-snapshot.yml is the second chance.
app.post("/api/internal/floor-live-snapshot", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[floor-live-snapshot] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  const body = (await c.req.json().catch(() => ({}))) as { date?: string; from?: string; to?: string };
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const YMD = /^\d{4}-\d{2}-\d{2}$/;
  const { floorLiveDaysToSave, saveFloorLiveSnapshots } = await import("./lib/floor-live-data");
  let dates: string[] = [];
  if (body.from || body.to) {
    if (!YMD.test(body.from ?? "") || !YMD.test(body.to ?? "") || body.from! > body.to!) {
      return c.json({ ok: false, error: "from/to must be YYYY-MM-DD, from <= to" }, 400);
    }
    for (let d = body.from!; d <= body.to! && d < today && dates.length < 120; ) {
      dates.push(d);
      d = new Date(Date.parse(d + "T00:00:00Z") + 86400_000).toISOString().slice(0, 10);
    }
  } else if (body.date) {
    if (!YMD.test(body.date) || body.date >= today) return c.json({ ok: false, error: "date must be a past day" }, 400);
    dates = [body.date];
  } else {
    dates = floorLiveDaysToSave(today);
  }
  try {
    const r = await saveFloorLiveSnapshots(c.var.DB, dates);
    return c.json({ ok: true, days: dates.length, written: r.written, existing: r.existing, orgs: r.orgs, elapsedMs: Date.now() - t0 });
  } catch (e) {
    console.error("[floor-live-snapshot]", e);
    return c.json({ ok: false, error: e instanceof Error ? e.message : "snapshot failed" }, 500);
  }
});

// Board Report pre-build (owner 2026-11-10: the first open of a month was
// slow). Daily at 00:30 MYT (.github/workflows/board-report-prebuild.yml):
// builds and keeps the LAST CLOSED month's report if it is not kept yet, so
// the first open after month end is instant. Body: {} or {"month":"YYYY-MM"}
// (+ "force": true to rebuild). Runs as a system super-admin for the default
// org — the report only reads.
app.post("/api/internal/board-report-prebuild", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[board-report-prebuild] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  const body = (await c.req.json().catch(() => ({}))) as { month?: string; force?: boolean; check?: boolean };
  try {
    const { resolveBoardMonth, shapeBoardReport } = await import("../lib/board-report");
    const { loadBoardSources } = await import("./lib/board-report-sources");
    const cache = await import("./lib/board-report-cache");
    const { DEFAULT_ORG_ID } = await import("./lib/tenant");
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const month = resolveBoardMonth(body.month, today);
    const db = c.var.DB;
    type Kept = { generatedAt?: string };
    // {check:true}: when was the kept copy built, and is a build running? The
    // workflow polls this after starting a build.
    if (body.check) {
      const kept = await cache.readBoardCache<Kept>(db, month);
      return c.json({ ok: true, month, generatedAt: kept?.generatedAt ?? null, building: !!(await cache.buildStartedAt(db, month)), elapsedMs: Date.now() - t0 });
    }
    if (!body.force && (await cache.readBoardCache(db, month))) {
      return c.json({ ok: true, month, built: false, note: "already kept", elapsedMs: Date.now() - t0 });
    }
    if (!(await cache.takeBuildLock(db, month))) {
      return c.json({ ok: true, month, built: false, note: "a build is already running", elapsedMs: Date.now() - t0 });
    }
    const setVar = c.set as unknown as (k: string, v: unknown) => void;
    setVar("orgId", DEFAULT_ORG_ID);
    setVar("userRole", "SUPER_ADMIN");
    setVar("userId", "system:board-report-prebuild");
    // Build in the background exactly like Refresh on the page (GET
    // /api/reports/board?rebuild=1): answer within BUILD_WAIT_MS and let
    // waitUntil finish. Building inside the request instead died with
    // "Worker exceeded resource limits" (503, 17 Nov 2026) — every scheduled
    // run before that only ever answered "already kept", so it never built.
    const build = (async () => {
      try {
        const sources = await loadBoardSources(c as never, month, today);
        const report = shapeBoardReport(sources, month, today, new Date().toISOString());
        await cache.writeBoardCache(db, month, report);
        return report;
      } finally {
        await cache.releaseBuildLock(db, month).catch(() => {});
      }
    })();
    try {
      c.executionCtx.waitUntil(build.catch((e) => console.error("[board-report-prebuild] background build failed:", e)));
    } catch {
      void build.catch(() => {});
    }
    const done = await cache.within(build, cache.BUILD_WAIT_MS);
    return c.json({ ok: true, month, built: !!done, building: !done, elapsedMs: Date.now() - t0 }, done ? 200 : 202);
  } catch (e) {
    console.error("[board-report-prebuild]", e);
    return c.json({ ok: false, error: e instanceof Error ? e.message : "prebuild failed" }, 500);
  }
});

app.post("/api/internal/rebuild-dashboard-snapshot", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error(
      "[rebuild-dashboard-snapshot] CRON_SECRET unset or too short — refusing",
    );
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  try {
    // Wipe every tenant's dashboard_snapshot row. Next /api/dashboard/
    // overview read for each tenant re-computes and writes a fresh
    // row via the cache-aside path in routes/dashboard-overview.ts.
    // DELETE then COUNT gives us an observable "tenants invalidated"
    // figure for the cron logs.
    const beforeRes = await c.var.DB.prepare(
      "SELECT COUNT(*) AS n FROM dashboard_snapshot",
    ).first<{ n: number }>();
    await c.var.DB.prepare("DELETE FROM dashboard_snapshot").run();
    // Rides along: the only nightly clean-up there is.
    const { pruneIdempotencyKeys } = await import("./lib/idempotency");
    const keysRemoved = await pruneIdempotencyKeys(c.var.DB).catch((err) => {
      console.warn("[rebuild-dashboard-snapshot] idempotency keys not removed:", err);
      return null;
    });
    return c.json({
      ok: true,
      tenantsInvalidated: beforeRes?.n ?? 0,
      keysRemoved,
      elapsedMs: Date.now() - t0,
      note: "Snapshots invalidated; next /api/dashboard/overview read re-computes per tenant.",
    });
  } catch (e) {
    console.error("[rebuild-dashboard-snapshot] error:", e);
    return c.json({ ok: false, error: "rebuild failed" }, 500);
  }
});

// Once a night, build the report copies the morning's first readers would
// otherwise wait for (.github/workflows/warm-daily.yml). Same CRON_SECRET
// pattern as warm-lists; same compute and copy keys as the live handlers
// (lib/warm-daily.ts), so no figure changes.
app.post("/api/internal/warm-daily", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[warm-daily] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  const { DEFAULT_ORG_ID } = await import("./lib/tenant");
  const { warmDaily, warmDailyPaths } = await import("./lib/warm-daily");
  const { runningMonthYm } = await import("./lib/labour-to-date");
  // One report per call when asked (?only=pl-trend or body {"only":[...]}):
  // the cash flow forecast alone has measured 55-105s on prod, so the cron
  // dispatches each target as its own request instead of one giant call.
  let only: string[] = [];
  try {
    const body = (await c.req.json().catch(() => ({}))) as { only?: unknown };
    if (Array.isArray(body.only)) only = body.only.map(String);
  } catch { /* empty body */ }
  const q = (c.req.query("only") || "").trim();
  if (q) only = only.concat(q.split(","));
  const paths = warmDailyPaths(runningMonthYm()).filter(
    ([name]) => only.length === 0 || only.some((o) => name.startsWith(o)),
  );
  const { warmed, failed } = await warmDaily(c.var.DB, c.env, DEFAULT_ORG_ID, paths);
  const elapsedMs = Date.now() - t0;
  console.log(
    `[warm-daily] ${elapsedMs}ms warmed=[${warmed.map((w) => `${w.name} ${w.ms}ms`).join(", ")}] failed=[${failed.map((f) => f.name).join(", ")}]`,
  );
  return c.json({ ok: true, elapsedMs, warmed, failed });
});

// Owner 2026-12-26: complete every job card someone DID scan but the old
// every-piece rule left hanging ("以前旧卡 scan 到一半…全部 mark complete").
// Dry-run by default — the owner reads the list, says the word, THEN the
// workflow re-dispatches with {"apply":true}. The write path is the scan's
// own (rollup + WIP/labour/material cascade), dated the day of the scan.
app.post("/api/internal/complete-partial-scans", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[complete-partial-scans] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  let apply = false;
  try {
    apply = ((await c.req.json()) as { apply?: unknown })?.apply === true;
  } catch { /* empty body = dry run */ }
  const { DEFAULT_ORG_ID } = await import("./lib/tenant");
  const { completePartialScans } = await import("./lib/complete-partial-scans");
  const t0 = Date.now();
  const out = await completePartialScans(c.var.DB, DEFAULT_ORG_ID, apply, () => Date.now() - t0 < 60_000);
  if (out.completed.length > 0 || out.finishedOrders.length > 0) {
    const { invalidateProductionListCaches } = await import("./lib/po-list-cache");
    await invalidateProductionListCaches(c, DEFAULT_ORG_ID).catch((err) =>
      console.warn("[complete-partial-scans] the sheets were not refreshed", err),
    );
  }
  console.log(
    `[complete-partial-scans] dryRun=${out.dryRun} count=${out.count} completed=${out.completed.length} finished=${out.finishedOrders.length} posted=${out.goodsPosted} skipped=${out.skipped.length} left=${out.remaining} in ${Date.now() - t0}ms`,
  );
  return c.json({ ok: true, ...out });
});

// Seconds of a 5-minute tick the warm job may use before it leaves the rest.
const WARM_BUDGET_MS = 20_000;

// Pre-warm the heavy list snapshots so the Delivery + Production pages never hit
// the empty-snapshot cold recompute (~25s) after a deploy busts the caches. Same
// CRON_SECRET pattern as the internal endpoints above; .github/workflows/
// warm-lists.yml hits it every few minutes. Warming stores BYTE-IDENTICAL
// payloads (same compute, same snapshot keys) — only the timing of the recompute
// moves off the request path, no figure changes (owner red line: input/output
// figures must stay exact).
app.post("/api/internal/warm-lists", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[warm-lists] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  const hasTime = () => Date.now() - t0 < WARM_BUDGET_MS;
  const slot = Math.floor(t0 / 300_000);
  const { DEFAULT_ORG_ID } = await import("./lib/tenant");
  const out: Record<string, unknown> = {};
  const warm = { warmed: [] as string[], skipped: [] as string[], deferred: [] as string[], failed: [] as string[] };
  // "warmed" = rebuilt on this tick; "skipped" = the stored copy was still current.
  const note = (name: string, rebuilt: boolean) => warm[rebuilt ? "warmed" : "skipped"].push(name);
  const fail = (name: string, e: unknown) => {
    console.error(`[warm-lists] ${name} failed:`, e);
    out[name] = { ok: false };
    warm.failed.push(name);
  };
  const steps: [string, () => Promise<void>][] = [];
  // Milliseconds of each step that ran, for the log line and the reply.
  const ms: Record<string, number> = {};
  const timed = async (name: string, step: () => Promise<void>) => {
    const started = Date.now();
    await step();
    ms[name] = Date.now() - started;
  };
  // 1. The production lists (Planning, each department sheet) are not built
  // here: the copies were stored under a name no page asks for
  // (BUG-2026-12-25-940). Bring this back once a department list is small
  // enough to rebuild on every tick, with the route's own key.
  // 1b. Overdue counts — every dept page requests this on open, and health
  // 2026-08-01 measured p50 7,990ms / p95 30,010ms on it: half of all calls
  // paid an ~8s cold recompute and the slowest hit the client's 30s abort.
  // Same cold-snapshot class as the dept sheet (#167), just a different
  // endpoint the warm cron never covered.
  steps.push(["overdueCounts", async () => {
    try {
      const { warmOverdueCounts } = await import("./routes/production-orders");
      const { DEPT_ORDER } = await import("./lib/lead-times");
      const r = await warmOverdueCounts(c, DEPT_ORDER, DEFAULT_ORG_ID, { from: slot, hasTime });
      out.overdueCounts = { ok: r.failed.length === 0, warmed: r.warmed, failed: r.failed };
      if (r.warmed) warm.warmed.push(`overdueCounts x${r.warmed}`);
      if (r.skipped) warm.skipped.push(`overdueCounts x${r.skipped}`);
      if (r.deferred) warm.deferred.push(`overdueCounts x${r.deferred}`);
      if (r.failed.length) warm.failed.push(`overdueCounts x${r.failed.length}`);
    } catch (e) {
      fail("overdueCounts", e);
    }
  }]);

  // 2. Delivery-orders list value map (keeps the DO list warm post-deploy too).
  steps.push(["doValueMap", async () => {
    try {
      const { loadDoValueMapCached } = await import("./lib/do-value");
      let rebuilt = false;
      // No context: with one a slow probe hands back the old copy and rebuilds after this step.
      const m = await loadDoValueMapCached(c.var.DB, DEFAULT_ORG_ID, undefined, () => (rebuilt = true));
      out.doValueMap = { ok: true, entries: m.size };
      note("doValueMap", rebuilt);
    } catch (e) {
      fail("doValueMap", e);
    }
  }]);
  // 3. Daily Report (compliance) — the ~6s cold-recompute one. Warm today's key
  // so the first open of the day never blocks.
  //
  // The morning brief is NOT warmed here any more (BUG-2026-08-13-143): the only
  // thing that read the warmed `<date>` key was `GET /api/reports/brief.json`,
  // which had no caller and is gone. The HTML brief caches under `<date>|html`
  // and was never served by this warmer.
  steps.push(["compliance", async () => {
    try {
      const { warmComplianceReport } = await import("./routes/reports");
      const r = await warmComplianceReport(c, DEFAULT_ORG_ID);
      out.compliance = r;
      if (r.ok) note("compliance", !!r.rebuilt);
      else warm.failed.push("compliance");
    } catch (e) {
      fail("compliance", e);
    }
  }]);
  // 4. Missed-target alert — every dashboard open asks for it, and the first ask
  // of the day ran the department-revenue query past the client's timeout.
  steps.push(["missedTarget", async () => {
    try {
      const { warmMissedTarget } = await import("./routes/dashboard-overview");
      let rebuilt = false;
      const onBuild = () => (rebuilt = true);
      await warmMissedTarget(c, DEFAULT_ORG_ID, { awaitStale: true, onBuild });
      out.missedTarget = { ok: true };
      note("missedTarget", rebuilt);
    } catch (e) {
      fail("missedTarget", e);
    }
  }]);
  // 5. The revenue card for this month and last month: a cold call took 20-30 s.
  const { warmRevenueSplit, revenueSplitWarmPeriods } = await import("./routes/dashboard-overview");
  const today = new Date(t0 + 8 * 3_600_000).toISOString().slice(0, 10);
  for (const period of revenueSplitWarmPeriods(today)) {
    const name = `revenueSplit ${period}`;
    steps.push([name, async () => {
      try {
        let rebuilt = false;
        const onBuild = () => (rebuilt = true);
        await warmRevenueSplit(c, DEFAULT_ORG_ID, period, { awaitStale: true, onBuild });
        note(name, rebuilt);
      } catch (e) {
        fail(name, e);
      }
    }]);
  }
  // 6. The printed codes of the cards made since the last tick, so a scan finds
  // its card without reading every card of the department.
  steps.push(["barcodes", async () => {
    try {
      const { addMissingBarcodes } = await import("./lib/card-barcodes");
      const r = await addMissingBarcodes(c.var.DB, hasTime);
      out.barcodes = { ok: true, ...r };
      note("barcodes", r.added > 0);
    } catch (e) {
      fail("barcodes", e);
    }
  }]);
  // 7. The goods of orders that were finished while the posting of those goods
  // failed: without this they never show in stock.
  steps.push(["finishedGoods", async () => {
    try {
      const { finishOrdersLeft } = await import("./lib/finish-left-orders");
      const { finishFibreLeft } = await import("./lib/fibre-with-packing");
      // Packed orders with only Fibre open come first: this finishes them. Goods
      // that are left are posted also when that fails.
      const fibre = await finishFibreLeft(c.var.DB, hasTime).catch((e) => {
        console.error("[warm-lists] finishFibreLeft failed", e);
        warm.failed.push("fibreWithPacking");
        return { orders: 0, older: 0, cards: [] };
      });
      const r = await finishOrdersLeft(c.var.DB);
      const { takeLeftGoodsOffFloor } = await import("./lib/floor-left");
      const offFloor = await takeLeftGoodsOffFloor(c.var.DB);
      if (r.done > 0 || fibre.cards.length > 0) {
        const { fireAndForgetSyncJc, invalidateProductionCachesAfterScan } = await import("./routes/production-orders/_helpers");
        for (const { po, card } of fibre.cards) await fireAndForgetSyncJc(c, card, po);
        await invalidateProductionCachesAfterScan(c);
      }
      out.finishedGoods = { ok: r.failed === 0, ...r, offFloor, fibreWithPacking: fibre.orders, fibreOlder: fibre.older };
      if (r.failed > 0) warm.failed.push(`finishedGoods x${r.failed}`);
      else note("finishedGoods", r.done > 0);
    } catch (e) {
      fail("finishedGoods", e);
    }
  }]);
  // 8. What each department finished per day: the Scan page of every phone, Floor
  // Live and the dashboards read this one copy.
  steps.push(["deptCompleted", async () => {
    try {
      const { deptCompletedByDay } = await import("./lib/dept-completed");
      const days = await deptCompletedByDay(c, DEFAULT_ORG_ID, { awaitStale: true });
      out.deptCompleted = { ok: true, days: days.length };
      note("deptCompleted", true);
    } catch (e) {
      fail("deptCompleted", e);
    }
  }]);
  // 9. Every worker's own Home, History and My Pay, before the shift starts.
  steps.push(["workerPages", async () => {
    try {
      const { warmWorkerPages } = await import("./routes/worker");
      const r = await warmWorkerPages(c.var.DB, hasTime);
      if (!r) return;
      out.workerPages = { ok: r.failed === 0, ...r };
      if (r.failed > 0) warm.failed.push(`workerPages x${r.failed}`);
      else note("workerPages", r.made > 0);
      if (r.made + r.failed < r.due) warm.deferred.push(`workerPages x${r.due - r.made - r.failed}`);
    } catch (e) {
      fail("workerPages", e);
    }
  }]);
  // 10. A bulk change of the AI that stopped part way: the person is told, once.
  steps.push(["aiStopped", async () => {
    try {
      const { tellStoppedBulks } = await import("./lib/mcp-bulk-stopped");
      note("aiStopped", (await tellStoppedBulks(c.var.DB)) > 0);
    } catch (e) {
      fail("aiStopped", e);
    }
  }]);
  // Hours and docks of punches whose work was cut off or failed. This is pay, so it
  // does not take turns with the others: always first, one short question when there
  // is nothing.
  await timed("punches", async () => {
    try {
      const { finishPunchesLeft } = await import("./lib/after-punch");
      const r = await finishPunchesLeft(c.var.DB, hasTime);
      out.punches = { ok: r.failed === 0, ...r };
      if (r.failed > 0) warm.failed.push(`punches x${r.failed}`);
      else note("punches", r.done > 0);
    } catch (e) {
      fail("punches", e);
    }
  });
  // No step starts past the budget; a different one goes first in each 5-minute
  // slot, so none is left out every time.
  const first = slot % steps.length;
  for (const [name, step] of [...steps.slice(first), ...steps.slice(0, first)]) {
    if (hasTime()) await timed(name, step);
    else warm.deferred.push(name);
  }
  // Read by the health report: a step that keeps failing must not go unnoticed.
  await import("./lib/background-run")
    .then((m) => m.keepRun(c.env.SESSION_CACHE, warm.failed, warm.deferred))
    .catch((e) => console.warn("[warm-lists] the run was not noted:", e));
  const elapsedMs = Date.now() - t0;
  console.log(
    `[warm-lists] ${elapsedMs}ms ` +
      Object.entries(warm).map(([k, v]) => `${k}=[${v.join(", ")}]`).join(" ") +
      ` ms=[${Object.entries(ms).map(([k, v]) => `${k} ${v}`).join(", ")}]`,
  );
  return c.json({ ok: true, elapsedMs, ms, ...out, warm });
});

// Sprint 4 — email outbox drain cron entry. Same CRON_SECRET pattern as
// /api/internal/refresh-mvs above. The cron workflow at
// .github/workflows/process-email-outbox.yml hits this every 5 min; the
// handler reads pending rows from outbox_emails, calls Resend for each,
// and marks status. 3 retries with exponential backoff before FAILED.
// Runtime logic lives in src/api/lib/email-outbox.ts (processOutbox).
app.post("/api/internal/process-email-outbox", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[process-email-outbox] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  // P4: System Health red-alert email rides this 5-minute tick, BEFORE the
  // drain so a queued alert goes out on this same tick. Best-effort; never
  // fails the drain. Rules + recipients: lib/health-alert.ts.
  let healthAlert: unknown = null;
  try {
    const { alertPlaces, runHealthAlertCheck } = await import("./lib/health-alert");
    const { measureEndpoints, measureErrorPlaces, measureHealthBanner } = await import("./routes/admin-health");
    const { enqueueEmail } = await import("./lib/email-outbox");
    const { SYSTEM_HEALTH_URL } = await import("../lib/it-support-link");
    healthAlert = await runHealthAlertCheck({
      db: c.var.DB as unknown as Parameters<typeof runHealthAlertCheck>[0]["db"],
      measure: () => measureHealthBanner(c.env, c.var.DB),
      send: async (to, mail) => {
        await enqueueEmail(c, { to, subject: mail.subject, html: mail.html, text: mail.text });
      },
      pageUrl: SYSTEM_HEALTH_URL,
      readPlaces: async () => alertPlaces(...await Promise.all([
        measureErrorPlaces(c.env).catch(() => null),
        measureEndpoints(c.env).catch(() => null),
      ])),
    });
  } catch (e) {
    console.warn("[process-email-outbox] health alert check failed:", e);
  }
  try {
    const { processOutbox } = await import("./lib/email-outbox");
    const result = await processOutbox(
      c.var.DB,
      // 2026-05-27 — include BREVO_API_KEY so processOutbox' sendMail()
      // picks Brevo as the preferred provider (Hookka cutover from Resend).
      c.env as unknown as {
        RESEND_API_KEY?: string;
        BREVO_API_KEY?: string;
        RESEND_FROM_EMAIL?: string;
      },
    );
    // T-012 R8: overdue acknowledgement reminders ride the same tick. They
    // enqueue into the outbox just drained, so they go out on the next tick
    // (or the eager push). Best-effort — never fails the drain.
    let ackChased = 0;
    try {
      const { chaseOverdueAcknowledgements } = await import("./lib/mail-acks");
      ackChased = (await chaseOverdueAcknowledgements(c)).chased;
    } catch (e) {
      console.warn("[process-email-outbox] ack chase failed:", e);
    }
    // Mail Center parity row 20: Delivered / Bounced for recent replies and
    // new emails rides the same tick (also run from traffic). Best-effort.
    let delivery: unknown = null;
    try {
      const { refreshOutboundDelivery, DELIVERY_REFRESH_LIMIT } = await import("./lib/mail-delivery-refresh");
      delivery = await refreshOutboundDelivery(
        c.var.DB,
        c.env as unknown as { RESEND_API_KEY?: string; BREVO_API_KEY?: string },
        DELIVERY_REFRESH_LIMIT,
        Date.now(),
      );
    } catch (e) {
      console.warn("[process-email-outbox] delivery refresh failed:", e);
    }
    // Sign-out notices the company chat has not accepted yet.
    const { resendNotices } = await import("./lib/connect-notify");
    const chatNotices = await resendNotices(c.env);
    return c.json({ ok: true, ...result, ackChased, healthAlert, delivery, chatNotices });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[process-email-outbox] error:", e);
    // Surface the real reason in the (CRON_SECRET-gated) response so the cron
    // log shows WHY a drain failed instead of a blank "drain failed". This is
    // how a future strand gets diagnosed in seconds. 2026-06-24.
    return c.json({ ok: false, error: `drain failed: ${msg}` }, 500);
  }
});

// Hookka's own health report to the IT Hub, every 5 minutes from the timer
// worker (agent-heartbeat-worker). Always 200 past the secret check: a hub that
// is down must not fail the tick. A test site never reports as the live one.
app.post("/api/internal/health-hub-report", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[health-hub-report] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  if (isPreviewHostname(c.req.url)) return c.json({ ok: true, sent: false, reason: "test site" });
  try {
    const { sendHealthToHub } = await import("./lib/health-hub");
    const { measureDetails, measureHealthBanner, measureEndpoints, measureErrorPlaces, measureScanTimes, measureSlowTimes, readGithubRuns } = await import("./routes/admin-health");
    // Read once: the banner and "When is it slow" must say the same about one day.
    let slow: ReturnType<typeof measureSlowTimes> | undefined;
    const slowOnce = () => (slow ??= measureSlowTimes(c.env, c.var.DB));
    let github: ReturnType<typeof readGithubRuns> | undefined;
    const githubOnce = () => (github ??= readGithubRuns(c.env));
    const result = await sendHealthToHub(c.env, {
      db: c.var.DB,
      measureBanner: () => measureHealthBanner(c.env, c.var.DB, slowOnce),
      measureEndpoints: () => measureEndpoints(c.env),
      measureSlowTimes: slowOnce,
      measureErrorPlaces: () => measureErrorPlaces(c.env),
      measureScanTimes: () => measureScanTimes(c.env),
      readBackground: async () => (await import("./lib/background-run")).readRun(c.env.SESSION_CACHE),
      readJobs: async () => (await import("./lib/health-jobs")).readJobSignals(c.var.DB, c.env, new Date()),
      readGithub: githubOnce,
      sendDetails: async (target, signals, report) => (await import("./lib/health-details")).sendHealthDetails(target, {
        db: c.var.DB,
        kv: c.env.SESSION_CACHE,
        readKeys: async () => (await import("./lib/key-probes")).runKeyProbes(c.env),
        readGithub: githubOnce,
        measure: (slow) => measureDetails(c.env, slow),
      }, signals, report),
    });
    return c.json({ ok: true, ...result });
  } catch (e) {
    console.warn("[health-hub-report] failed:", e instanceof Error ? e.message : e);
    return c.json({ ok: true, sent: false, reason: "failed" });
  }
});

// P2 follow-up — audit_dlq replay sweeper. Sprint 2 added the audit_dlq
// table + writer in production-orders.ts (job_card_events batch failures
// land there), but rows accumulated forever with no replay path. This
// endpoint drains pending rows by replaying them against the original
// write target — same CRON_SECRET pattern as the workflows above. The
// cron at .github/workflows/replay-audit-dlq.yml hits this every 30
// minutes; see src/api/lib/audit-replay.ts for the dispatch logic.
app.post("/api/internal/replay-audit-dlq", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[replay-audit-dlq] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  try {
    const { replayAuditDlq } = await import("./lib/audit-replay");
    // Optional ?limit=N override; default 100 keeps a single Workers
    // invocation well under any reasonable subrequest budget.
    const url = new URL(c.req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 100;
    const result = await replayAuditDlq(c.var.DB, safeLimit);
    return c.json({ ok: true, elapsedMs: Date.now() - t0, ...result });
  } catch (e) {
    console.error("[replay-audit-dlq] error:", e);
    return c.json({ ok: false, error: "replay failed" }, 500);
  }
});

// Nightly PI→GL backfill (owner rule 2026-07-01). New CONFIRMED PIs are already
// posted to the GL at creation/confirmation (purchase-invoices.ts, since
// BUG-2026-06-23-007), so this is a safety net for whatever slips through
// (a bulk import, a future edge case) — the owner-facing "Post to GL" button
// on the Purchase Invoices page does the same thing on demand; this just runs
// it automatically so nobody has to remember to click it. Same CRON_SECRET
// pattern as the internal endpoints above; delegates to backfillPiGlPostings
// (purchase-invoices.ts) so the button and the cron can never drift apart —
// idempotent (ledgerHasSource-gated), never double-posts. The cron workflow at
// .github/workflows/nightly-pi-gl-backfill.yml hits this once nightly.
app.post("/api/internal/nightly-pi-gl-backfill", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[nightly-pi-gl-backfill] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  // Each part runs on its own and says so (lib/nightly-gl-post.ts).
  const r = await runNightlyGlPostings(c.var.DB, "hookka");
  if (r.ok) await noteJob(c.env.SESSION_CACHE, "ledger");
  return c.json(r, r.ok ? 200 : 500);
});

// Nightly AR/AP running-counter rebuild (owner rule 2026-07-06 「让他不会漂」).
// Resets customers.outstandingSen / suppliers.outstandingSen to their
// document-derived truth every night so the cascade-maintained tallies can
// never silently drift again. Same CRON_SECRET pattern as the endpoints
// above; delegates to rebuildAr/ApCounterSen (accounting.ts) — the same
// functions the Debtor tab's Recalculate button uses, so the two paths can
// never diverge. .github/workflows/nightly-counter-rebuild.yml hits this.
app.post("/api/internal/nightly-counter-rebuild", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[nightly-counter-rebuild] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const ar = await rebuildArCounterSen(c.var.DB);
    const ap = await rebuildApCounterSen(c.var.DB);
    return c.json({ ok: true, ar, ap });
  } catch (e) {
    console.error("[nightly-counter-rebuild] error:", e);
    return c.json({ ok: false, error: "rebuild failed" }, 500);
  }
});

// Weekly AI report (AI Connector PR F, owner 2026-12-17). Every Monday 09:00
// Malaysia time .github/workflows/mcp-weekly-report.yml POSTs here with the exam
// score it measured and the AI-connector fixes merged that week. CRON_SECRET-
// gated like the endpoints around it. It stores the report only and sends
// nothing anywhere (lib/mcp-weekly-report.ts). Idempotent per week.
app.post("/api/internal/mcp-weekly-report", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[mcp-weekly-report] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { runWeeklyReport } = await import("./lib/mcp-weekly-report");
    const body = await c.req.json().catch(() => ({}));
    const r = await runWeeklyReport(c.var.DB, body);
    // No measured exam score, or a bad `week`: nothing stored, so a later run can still fill it.
    if (!r.ok) return c.json({ ok: false, error: r.error }, 422);
    return c.json({ ok: true, created: r.created, questions: r.questions, wrong: r.wrong });
  } catch (e) {
    console.error("[mcp-weekly-report] error:", e);
    return c.json({ ok: false, error: "report failed" }, 500);
  }
});

// Weekly OCR rule-distill cron entry. Same CRON_SECRET pattern as the
// internal endpoints above. The cron workflow at
// .github/workflows/distill-ocr-rules.yml hits this every Sunday night; the
// handler loops customers, calls distillCustomerRules per customer, and
// re-generates each customer's customers.ocrPromptRules block from their
// gold-marked scan samples (po_scan_samples WHERE isGold = 1). Customers
// with fewer than 2 gold samples are skipped cheaply — no Anthropic call —
// so iterating every customer is fine; only eligible ones cost an API call.
// Per-customer errors are caught so one failure cannot abort the run.
// Runtime logic lives in src/api/lib/ocr-distill.ts (distillAllCustomerRules).
app.post("/api/internal/distill-ocr-rules", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[distill-ocr-rules] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  const t0 = Date.now();
  try {
    const { distillAllCustomerRules, distillAllSupplierRules } = await import(
      "./lib/ocr-distill"
    );
    // Optional ?limit=N override; default 200 keeps a single Workers
    // invocation well under any reasonable subrequest budget.
    const url = new URL(c.req.url);
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 200;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 200;
    // Customers (customer PO OCR) AND suppliers (GRN / Purchase Invoice OCR) —
    // both learn per-entity from their gold pools on the same weekly sweep.
    const result = await distillAllCustomerRules(c.var.DB, c.env, safeLimit);
    const supplierResult = await distillAllSupplierRules(
      c.var.DB,
      c.env,
      safeLimit,
    );
    return c.json({
      ok: true,
      elapsedMs: Date.now() - t0,
      ...result,
      suppliers: supplierResult,
    });
  } catch (e) {
    console.error("[distill-ocr-rules] error:", e);
    return c.json({ ok: false, error: "distill failed" }, 500);
  }
});

/**
 * Constant-time string equality.  Hashes both sides before comparing so the
 * comparison time depends only on the hash output length, never on the
 * secret contents.  Returns false on any length mismatch at the hash stage,
 * which is safe because the hash output is fixed-size.
 */
async function constantTimeEqual(a: string, b: string): Promise<boolean> {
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

// Phase 1 — QC pending-inspections cron entry. CRON_SECRET-gated, idempotent
// per (template_id, scheduled_slot_at). MUST be registered BEFORE
// authMiddleware so the GitHub Actions runner can hit it without a user
// session — the same pattern as /api/internal/refresh-mvs above. Runtime
// logic lives in routes/qc-pending.ts; this handler is just the public
// entry point that bypasses auth.
app.post("/api/qc-pending/trigger", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[qc-pending/trigger] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { generatePendingForSlot, currentSlotIso } = await import(
      "./routes/qc-pending"
    );
    const body = c.req.header("content-length")
      ? await c.req.json().catch(() => ({}))
      : {};
    const slotIso =
      body && typeof body === "object" && "slot" in body && typeof (body as Record<string, unknown>).slot === "string"
        ? ((body as Record<string, unknown>).slot as string)
        : currentSlotIso();
    const result = await generatePendingForSlot(c.var.DB, slotIso);
    return c.json({ ok: true, slotIso, ...result });
  } catch (err) {
    console.error("[qc-pending/trigger] error:", err);
    return c.json({ ok: false, error: "trigger failed" }, 500);
  }
});

// Background scan-queue sweep — re-queues any 'processing' row older than
// 5 minutes (worker died mid-batch or Workers killed the isolate before the
// batch drained). CRON_SECRET-gated; registered BEFORE authMiddleware so an
// external cron (cron-job.org / GitHub Action every minute) can hit it
// without a session. Runtime logic in routes/scan-queue.ts.
app.post("/api/internal/scan-queue-sweep", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[scan-queue-sweep] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const result = await sweepStuckScans(c.var.DB);
    return c.json({ ok: true, ...result });
  } catch (err) {
    console.error("[scan-queue-sweep] error:", err);
    return c.json({ ok: false, error: "sweep failed" }, 500);
  }
});

// Backup retention prune — deletes Storage objects under backups/supabase/
// older than 90 days. The prune logic lived in cron/daily-backup.ts waiting
// on a Workers Cron Trigger that was never provisioned, so it never ran and
// dumps accumulated unbounded (2026-07-03 IT-hygiene audit). backup.yml now
// POSTs this right after each daily upload. Same CRON_SECRET pattern as the
// sweep above; registered BEFORE authMiddleware.
app.post("/api/internal/backup-prune", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[backup-prune] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { pruneOldBackups } = await import("./cron/daily-backup");
    // Called only after every part and the list of parts were uploaded and checked (backup.yml).
    const said = (await c.req.json().catch(() => null)) as { parts?: unknown; bytes?: unknown } | null;
    const parts = Number(said?.parts) || 0;
    const bytes = Number(said?.bytes) || 0;
    if (parts > 0 && bytes > 0) await noteJob(c.env.SESSION_CACHE, "backup", { parts, bytes });
    await pruneOldBackups(c.env);
    return c.json({ ok: true });
  } catch (err) {
    console.error("[backup-prune] error:", err);
    return c.json({ ok: false, error: "prune failed" }, 500);
  }
});

// Midnight auto-clockout cron entry. CRON_SECRET-gated, registered BEFORE
// authMiddleware so the GitHub Actions runner can hit it without a worker
// session — the same pattern as /api/qc-pending/trigger above. Closes every
// prior-day forgotten punch (clocked in, never out) at shift end as a NORMAL
// shift, flagged in Attendance — even for workers who are absent the next day
// (the per-clock-in self-heal can't reach those). Idempotent
// via the `clockOut IS NULL` guard. Workflow: .github/workflows/auto-clockout.yml
// (~00:30 MYT). Runtime logic is autoCloseStalePunches in lib/after-punch.ts.
app.post("/api/internal/auto-clockout", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[auto-clockout] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { autoCloseStalePunches } = await import("./lib/after-punch");
    const result = await autoCloseStalePunches(c.var.DB);
    return c.json({ ok: true, ...result });
  } catch (err) {
    console.error("[auto-clockout] error:", err);
    return c.json({ ok: false, error: "trigger failed" }, 500);
  }
});

// Nightly payroll draft refresh (owner 2026-12-04). CRON_SECRET-gated, before
// authMiddleware like the triggers above. Recomputes the open months' DRAFT
// payslips (current + previous Malaysia month, skipped once approved) so the
// admin Payroll screen and the worker's My Pay read the same stored numbers.
// Started by agent-heartbeat-worker at 03:00 and 05:00 MYT;
// .github/workflows/payroll-draft-refresh.yml is the second chance.
app.post("/api/internal/payroll-draft-refresh", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[payroll-draft-refresh] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { refreshDraftPayslips } = await import("./routes/payslips");
    const body = (await c.req.json().catch(() => ({}))) as { which?: unknown };
    const which = body.which === "previous" || body.which === "current" ? body.which : undefined;
    const periods = await refreshDraftPayslips(c, new Date(), which);
    const failed = periods.filter((p) => p.outcome === "failed").length;
    return c.json({ ok: failed === 0, refreshed: periods.filter((p) => p.outcome === "refreshed").length, locked: periods.filter((p) => p.outcome === "locked").length, failed, periods: periods.map((p) => ({ period: p.period, outcome: p.outcome })) }, failed === 0 ? 200 : 500);
  } catch (err) {
    console.error("[payroll-draft-refresh] error:", err);
    return c.json({ ok: false, error: "trigger failed" }, 500);
  }
});

// Inbound email ingestion — the standalone Cloudflare Email Worker
// (hookka-email-worker) parses each received message and POSTs it here.
// Registered BEFORE authMiddleware (machine-to-machine, no user session) and
// guarded by MAIL_INBOUND_SECRET via the x-mail-secret header — the same
// constant-time pattern as the cron triggers above. Idempotent (dedup by
// Message-ID inside ingestInboundEmail) so the email worker can safely retry.
app.post("/api/mail-center/inbound", async (c) => {
  const expected = c.env.MAIL_INBOUND_SECRET;
  if (!expected || expected.length < 16) {
    console.error(
      "[mail-inbound] MAIL_INBOUND_SECRET unset or too short — refusing",
    );
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-mail-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { ingestInboundEmail } = await import("./routes/mail-center");
    const payload = await c.req.json().catch(() => null);
    if (!payload || typeof payload !== "object") {
      return c.json({ ok: false, error: "invalid payload" }, 400);
    }
    // Kept during maintenance and put back: a mail without a date of its own gets the time it came.
    const cameAt = c.req.header(CAME_AT_HEADER);
    if (cameAt) (payload as { date?: string }).date ??= cameAt;
    const result = await ingestInboundEmail(
      c.var.DB,
      payload as Parameters<typeof ingestInboundEmail>[1],
      // Pass storage env so inbound attachments are uploaded to Supabase Storage
      // and indexed in email_attachments (skipped when creds are absent).
      c.env,
    );
    if (result.ok) await noteMailIn(c.env.SESSION_CACHE);
    return c.json(result, result.ok ? 200 : 400);
  } catch (err) {
    console.error("[mail-inbound] error:", err);
    return c.json({ ok: false, error: "ingest failed" }, 500);
  }
});

// IT Hub ticket events: the hub POSTs each IT reply / status change here and
// it lands in the reporter's top-bar bell. Machine-to-machine, so registered
// BEFORE authMiddleware and gated on IT_HUB_WEBHOOK_SECRET (x-it-hub-secret),
// same constant-time pattern as above. Idempotent on the hub's event id.
// Meetings, guest side: a booking link opened by someone outside the company.
// Before authMiddleware on purpose; routes/meetings.ts proxies it to the hub as
// a guest, rate-limited per IP.
app.route("/api/public/meetings", publicMeetings);

// Meetings staff directory, pushed hourly by .github/workflows/meetings-directory.yml.
// CRON_SECRET-gated like the other internal endpoints.
app.post("/api/internal/meetings-directory", async (c) => {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[meetings-directory] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "not configured" }, 503);
  }
  if (!(await constantTimeEqual(c.req.header("x-cron-secret") || "", expected))) return c.json({ ok: false, error: "forbidden" }, 403);
  try {
    return c.json({ ok: true, ...(await pushMeetingsDirectory(c.env, c.var.DB as never)) });
  } catch (e) {
    return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
  }
});

app.post("/api/it-support/hub-events", async (c) => {
  const expected = c.env.IT_HUB_WEBHOOK_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[it-hub-events] IT_HUB_WEBHOOK_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-it-hub-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  try {
    const { recordHubEvent } = await import("./routes/it-support");
    return await recordHubEvent(c);
  } catch (err) {
    console.error("[it-hub-events] error:", err);
    return c.json({ ok: false, error: "record failed" }, 500);
  }
});

// Web Push — Worker Portal notifications (additive). Registered BEFORE
// authMiddleware because each handler does its OWN auth: /subscribe +
// /unsubscribe gate on X-Worker-Token, /clock-reminder on the x-push-secret
// shared secret, /vapid-public-key is intentionally public. Same posture as
// the /api/internal/* cron triggers and /api/mail-center/inbound above.
// Mounted here (not in the auth-gated block below) so the worker token — not a
// dashboard session — is the credential. See src/api/routes/push.ts.
app.route("/api/push", push);

// MCP connector — its own auth (Bearer hkmcp_ / ERP session cookie + CSRF on
// the Allow form). Before authMiddleware on purpose; see routes/mcp.ts.
app.route("/api/mcp", mcp);
app.route("/.well-known", mcpWellKnown);
// Round 4d (morning brief + urgent alerts): the 30-minute tick (CRON_SECRET,
// fired by the agent heartbeat) and the email's unsubscribe link (its random
// token is the credential). Both do their own auth; see routes/mcp-proactive.ts.
app.route("/api/internal/mcp-proactive", mcpProactiveInternal);
app.route("/api/mcp-proactive", mcpProactivePublic);
// PR D (proactive alerts to the person responsible): the once-a-day run,
// fired by the agent heartbeat (CRON_SECRET). See routes/mcp-alerts.ts.
app.route("/api/internal/mcp-alerts", mcpAlertsInternal);
// The clock-record push to Houzs HRMS, fired by the agent heartbeat (CRON_SECRET).
app.route("/api/internal/hrms", hrmsInternal);

// Global auth gate for /api/* — skips PUBLIC_PATHS (login/logout/health) and
// PUBLIC_PREFIXES (worker-auth, worker, fg-units) handled inside the middleware.
// MUST be registered BEFORE any route that touches business data.
app.use("/api/*", authMiddleware);

// Row-level scope for a salesperson: their OWN customers' documents only
// (owner 2026-08-04: "只能看到自己顾客的单据").
//
// Registered ONCE here and gated on the path prefix inside, rather than bolted
// onto each of the 29 GET endpoints across customers / sales-orders /
// delivery-orders / delivery-returns / invoices / consignments. A missed
// endpoint would not look broken — it would render another salesperson's
// customer list perfectly normally — so a new endpoint under any of those
// routes must inherit the filter without anyone remembering to add it.
//
// AFTER authMiddleware, because it needs userId and userRole on the context.
// Roles outside SCOPED_ROLES pass through untouched.
app.use("/api/*", customerScopeMiddleware);
// The write half: a salesperson may not change another salesperson's SO / DO.
app.use("/api/*", customerScopeWriteGuard);

// Phase C #1 quick-win — resolves the authenticated user's orgId and stashes
// it on the Hono context. Routes consume via getOrgId(c) / withOrgScope(c, ...)
// from src/api/lib/tenant.ts. Runs AFTER authMiddleware so c.get('userId')
// is populated; bypasses public paths automatically (no userId → defaults
// to 'hookka').
app.use("/api/*", tenantMiddleware);

// NOTE: the global app.onError handler (including the OrgIdRequiredError → 401
// mapping that used to live here) is registered ONCE near the end of this file.
// Hono only honours the LAST onError registration, so a duplicate here would be
// dead code — keep the single merged handler below the route registrations.

// General API rate limit. Defense-in-depth on top of the per-login limiter:
// even a valid Bearer token (or a stolen session) can't hammer the API.
// Default ceiling is 300 req/min, 5000 req/hr per user — at least 10x above
// any realistic single-operator burst, so normal use never trips a 429. Per-
// endpoint overrides live in lib/api-rate-limit-config.ts. Wired AFTER
// authMiddleware + tenantMiddleware so userId is available; falls back to
// client IP for unauthenticated endpoints. KV failures fall through and
// allow the request (we never lock real users out on a KV blip).
app.use("/api/*", apiRateLimit({ exempt: ["/api/health", "/api/pg-ping"] }));

// ETag / 304 on the GET lists the screens poll (notifications bell, IT
// Support, presence, scan queue, dashboard — list in lib/poll-etag.ts). An
// unchanged poll costs headers, not the list; bodies are never changed.
// AFTER auth + tenant (the tag includes userId / orgId), before every route.
// Cross-system review P3 (Houzs#5484, itself ported from #888).
app.use("/api/*", pollEtag);

// ---------------------------------------------------------------------------
// Auth-gated routes (registered AFTER authMiddleware)
// ---------------------------------------------------------------------------

// PR 2 (2026-05-20) — /api/dashboard/summary deleted. Read from the 5
// dashboard MVs (mv_so_summary, mv_po_pipeline, mv_jc_by_dept). Agent A
// audit confirmed zero frontend callers anywhere in src/pages or
// src/components — orphan endpoint, refreshing nightly for nobody.
// Dashboard data now comes from /api/dashboard/overview (cache-aside
// via dashboard_snapshot table, PR 1).

// ---------------------------------------------------------------------------
// Route registrations — add each migrated route here.
// ---------------------------------------------------------------------------
import customers from "./routes/customers";
import bom from "./routes/bom";
import products from "./routes/products";
import productCosting from "./routes/product-costing";
import globalSearch from "./routes/search";
import productConfigs from "./routes/product-configs";
import workers from "./routes/workers";
import orgChart from "./routes/org-chart";
import userPermissions from "./routes/user-permissions";
import workerAuth from "./routes/worker-auth";
import workerPortal from "./routes/worker";
import departments from "./routes/departments";
import customerHubs from "./routes/customer-hubs";
import customerProducts from "./routes/customer-products";
import customerMaintenance from "./routes/customer-maintenance";
import customerQuotation from "./routes/customer-quotation";
import customerCrm from "./routes/customer-crm";
import salesLeads from "./routes/sales-leads";
import sofaCombos from "./routes/sofa-combos";
import organisations from "./routes/organisations";
import salesOrders from "./routes/sales-orders";
import stockAllocations from "./routes/stock-allocations";
import purchaseOrders from "./routes/purchase-orders";
import purchaseInvoices from "./routes/purchase-invoices";
import creditNotes from "./routes/credit-notes";
import debitNotes from "./routes/debit-notes";
import eInvoices from "./routes/e-invoices";
import threeWayMatch from "./routes/three-way-match";
import deliveryOrders from "./routes/delivery-orders";
import deliveryReturns from "./routes/delivery-returns";
import purchaseReturns from "./routes/purchase-returns";
import componentBoms from "./routes/component-boms";
import packingLists from "./routes/packing-lists";
// Public QR dispatch/deliver flow (no login — the unguessable qrtoken IS the
// credential; auth bypass via PUBLIC_PREFIXES in lib/auth-middleware.ts).
// Transitions reuse applyDeliveryOrderUpdate, the exact office PUT path.
import publicDoQr from "./routes/public-do-qr";
// Rack STOCK-IN from a rack's QR page. Reads are public (PUBLIC_PREFIXES
// "/api/public/rack-qr/" in lib/auth-middleware.ts); stock-in needs a sign-in.
// Writes via the same stockInToRack (lib/rack-stock-in.ts) as the worker route.
import publicRackQr from "./routes/public-rack-qr";
// Public packing-sticker → RACK assignment (no login — the unguessable 64-hex
// job_card qr_token IS the credential; auth bypass via PUBLIC_PREFIXES
// "/api/public/rack-write/"). The ONLY write is set/clear the rack on the one
// token-resolved PACKING card, via the SAME applyPackingRack helper the worker
// /packing-rack path uses. See routes/public-rack-write.ts.
import publicRackWrite from "./routes/public-rack-write";
// Public customer satisfaction survey (no login — the unguessable 64-hex
// kpi_survey_tokens.token IS the credential, minted only by the Super-Admin
// endpoint POST /api/kpi/survey/:kpiKey/link; auth bypass via PUBLIC_PREFIXES
// "/api/public/survey/"). GET returns ONLY the catalogue's questions + named
// 1–5 scale; POST writes one kpi_survey_responses row and spends the link.
// See routes/public-kpi-survey.ts.
import publicKpiSurvey from "./routes/public-kpi-survey";
import cncTemplates from "./routes/cnc-templates";
import cncCutList from "./routes/cnc-cut-list";
import invoices from "./routes/invoices";
import docImport from "./routes/doc-import";
import payments from "./routes/payments";
import supplierPayments from "./routes/supplier-payments";
// Phase 4 — production / inventory / supplier
import productionOrders from "./routes/production-orders";
import inventory from "./routes/inventory";
// Phase 4.5 — aggregated WIP endpoint (supersedes client-side
// deriveWIPFromPO + mergeSofaWIPSets in src/pages/inventory/index.tsx).
import inventoryWip from "./routes/inventory-wip";
import rawMaterials from "./routes/raw-materials";
import rmBatches from "./routes/rm-batches";
import grn from "./routes/grn";
import costLedger from "./routes/cost-ledger";
import fgUnits from "./routes/fg-units";
import fabricTracking from "./routes/fabric-tracking";
import fabrics from "./routes/fabrics";
import warehouse from "./routes/warehouse";
import stockAccounts from "./routes/stock-accounts";
import stockValue from "./routes/stock-value";
// Stock Breakdown drawer — one read-only endpoint behind the per-item panel on
// the Inventory list (GET /api/stock/breakdown?type=RM|WIP|FG&itemId=…).
import stockBreakdown from "./routes/stock-breakdown";
import goodsInTransit from "./routes/goods-in-transit";
import suppliers from "./routes/suppliers";
import supplierMaterials from "./routes/supplier-materials";
import supplierScorecards from "./routes/supplier-scorecards";
import procurementReports from "./routes/procurement-reports";
import priceHistory from "./routes/price-history";
// Auth — login portal + admin user CRUD
import auth from "./routes/auth";
// Phase B.3 — Google Workspace OAuth (federated SSO).
import authOauth from "./routes/auth-oauth";
// Phase C.6 — TOTP 2FA enrollment + verify.
import authTotp from "./routes/auth-totp";
// Hardening batch 2026-11-08 — "Signed-in devices" (list / revoke own sessions).
import authSessions from "./routes/auth-sessions";
import users from "./routes/users";
import presence from "./routes/presence";
import bomMasterTemplates from "./routes/bom-master-templates";
import kvConfig from "./routes/kv-config";
import maintenanceConfig from "./routes/maintenance-config";
// Phase 5 — admin maintenance endpoints (archive/run, etc.)
import admin from "./routes/admin";
// Phase 6 / P6.4 — health figures, read by the report to the IT Hub, the daily check and Change History.
import adminHealth from "./routes/admin-health";
// Phase 6 Phase-4 — Front-End RUM event sink. Logged-in users POST
// batched JS errors + Core Web Vitals here; worker forwards to AE.
import feRum from "./routes/fe-rum";
// Phase 6 — job_card_events audit log read endpoint.
import jobCards from "./routes/job-cards";
// Universal audit_events read endpoint — feeds AuditHistoryPanel on every
// detail page so the operator can see "who changed what and when" per record.
import auditEvents from "./routes/audit-events";
import dashboardOverview from "./routes/dashboard-overview";
import dashboardPrototype from "./routes/dashboard-prototype";
import floorLive from "./routes/floor-live";
import dashboardFinance from "./routes/dashboard-finance";
import kpi from "./routes/kpi";
import itSupport from "./routes/it-support";
import workerAccountRemoval from "./routes/worker-account-removal";
import meetings, { publicMeetings, pushMeetingsDirectory } from "./routes/meetings";
import connectLogin from "./routes/connect-login";
// Phase C #4 quick-win — MDM duplicate-detection review queue.
import mdm from "./routes/mdm";
// Phase B.4 — file_assets storage (Supabase Storage-backed; was R2 before
// the storage-supabase-migration). Returns 503 until SUPABASE_PROJECT_REF
// + SUPABASE_SERVICE_KEY are configured; see docs/DR-RUNBOOK.md.
import files, { KEPT_PICTURE } from "./routes/files";
// Web Push — Worker Portal notifications. Mounted at /api/push BEFORE the auth
// gate (each handler self-auths via worker token / push-cron secret).
import push from "./routes/push";
import { authMiddleware } from "./lib/auth-middleware";
import { tenantMiddleware } from "./lib/tenant";
import { pollEtag } from "./lib/poll-etag";
import { timingMiddleware } from "./lib/observability";
import { reportWorkerError } from "./lib/monitoring";
import { apiRateLimit } from "./lib/api-rate-limit";

// Phase-5 imports — historically these were in-memory stubs, but every
// route below has since been migrated to real D1 / Supabase persistence
// (verified 2026-04-26). The import block name is kept for git-history
// continuity; the routes themselves are fully durable.
import accounting, { rebuildArCounterSen, rebuildApCounterSen } from "./routes/accounting";
import fx from "./routes/fx";
import attendance from "./routes/attendance";
import workingHourEntries from "./routes/working-hour-entries";
import payrollHourDeductions from "./routes/payroll-hour-deductions";
import employeeAdvances from "./routes/employee-advances";
import workerPenalties from "./routes/worker-penalties";
import outsourcePiece from "./routes/outsource-piece";
import { outsourceIssuesAdmin, outsourceIssuesWorker } from "./routes/outsource-issues";
import cashFlow from "./routes/cash-flow";
import consignments from "./routes/consignments";
import consignmentNotes from "./routes/consignment-notes";
import cnPackingLists from "./routes/cn-packing-lists";
import consignmentOrders from "./routes/consignment-orders";
import stockAdjustments from "./routes/stock-adjustments";
// Warehouse › Stock Take — quantity-only count + usage (WORK-TRACKER 133).
import stockCount from "./routes/stock-count";
import drivers from "./routes/drivers";
import threePlVehicles from "./routes/three-pl-vehicles";
import threePlDrivers from "./routes/three-pl-drivers";
import threePlStateRates from "./routes/three-pl-state-rates";
import equipment from "./routes/equipment";
import forecasts from "./routes/forecasts";
import ocrAccuracy from "./routes/ocr-accuracy";
import historicalSales from "./routes/historical-sales";
import leaves from "./routes/leaves";
import lorries from "./routes/lorries";
import maintenanceLogs from "./routes/maintenance-logs";
import mrp from "./routes/mrp";
import notifications from "./routes/notifications";
import shell from "./routes/shell";
import payroll from "./routes/payroll";
import payRules from "./routes/pay-rules";
import payslips from "./routes/payslips";
import productionLeadtimes from "./routes/production-leadtimes";
import jobcardSync from "./routes/jobcard-sync";
import productionOrderLines from "./routes/production-order-lines";
import promiseDate from "./routes/promise-date";
// Customer Service Agent (orchestrator): /api/cs-agent/promise = reasoned
// promise date, materials → production → delivery (chain engine +
// procurement readiness, read-only).
import csAgent from "./routes/cs-agent";
import qcInspections from "./routes/qc-inspections";
import qcTemplates from "./routes/qc-templates";
import qcPending from "./routes/qc-pending";
import rdProjects from "./routes/rd-projects";
import rdTeamMembers from "./routes/rd-team-members";
import scheduling from "./routes/scheduling";
import planningSchedule from "./routes/planning-schedule";
import scheduleProposals from "./routes/schedule-proposals";
import deliveryAgent, { internal as deliveryAgentInternal } from "./routes/delivery-agent";
import agentHeartbeat from "./routes/agent-heartbeat";
import { hrmsInternal } from "./routes/hrms-sync";
import scanPo from "./routes/scan-po";
import scanSupplier from "./routes/scan-supplier";
import partyAliases from "./routes/party-aliases";
import scanFinance from "./routes/scan-finance";
import scanQueue, { sweepStuckScans } from "./routes/scan-queue";
// One-shot historical job_card completion importer (Wei Siang's GS migration).
// Server-only super-admin tool gated by production-orders:update; see
// routes/import-completion.ts for the per-row resolution + cascade logic.
import importCompletion from "./routes/import-completion";
import serviceOrders from "./routes/service-orders";
import serviceCases from "./routes/service-cases";
// Google Sheets bidirectional sync. Webhook (Sheets -> ERP) + backfill
// (ERP -> Sheets). Returns 503 silently when GOOGLE_SHEETS_SA_KEY /
// SHEETS_SPREADSHEET_ID / SHEETS_SYNC_SECRET are missing — see
// docs/SHEETS-SYNC.md for the GCP provisioning checklist.
import sheetsSync from "./routes/sheets-sync";
// Department Performance KPI feed for the /employees Department Performance
// tab. Admin-scoped (workers:read) — distinct from /api/department-labor
// and from /api/worker/team-stats (worker-token, leader-only).
import departmentPerformance from "./routes/department-performance";
// WIP catalog — per-(wipLabel × dept × category) average production time
// aggregator. Powers the /production/wip-times reference page where
// dept supervisors / planners pick a dept (or SOFA/BEDFRAME category) and
// see how long each WIP typically takes.
import wipTimes from "./routes/wip-times";
import mailCenter from "./routes/mail-center";
import keptItems from "./routes/kept-items";
// Org-wide DataGrid column presets (Save as Org Default / print preset). Shared
// across browsers/users via the backend; personal layout stays in localStorage.
import datagridLayouts from "./routes/datagrid-layouts";
import { announcementsAdmin, announcementsWorker } from "./routes/announcements";
import { contentReportsOffice, contentReportsWorker } from "./routes/content-reports";
import orderPieces from "./routes/order-pieces";
import { workOrdersAdmin, workOrdersWorker } from "./routes/work-orders";
import { registerEntityAudit } from "./lib/entity-audit-routes";
import { sheetsLookAfterSave } from "./lib/po-list-cache";

// Audit trail (owner 2026-12-13): who / when / what changed around the watched
// writes. Must sit after auth + tenant and before the routes it watches.
registerEntityAudit(app);

// Their saves change cards or orders on the production sheets without saying so.
for (const group of [
  "warehouse", "public/rack-qr", "public/rack-write", "outsource-issues", "worker/outsource-issues", "order-pieces",
  "planning", "agents", "service-orders", "production-leadtimes", "production/leadtimes",
  "production/sync-jobcards-from-bom", "bom", "qc-pending",
]) {
  app.use(`/api/${group}/*`, sheetsLookAfterSave);
}
app.on("DELETE", "/api/workers/:id", sheetsLookAfterSave); // takes the name off the cards
app.on("POST", ["/api/worker/packing-rack", "/api/worker/rack-bulk-stock-in"], sheetsLookAfterSave); // racks set on the phone

app.route("/api/customers", customers);
app.route("/api/mail-center", mailCenter);
app.route("/api/kept-items", keptItems);
app.route("/api/datagrid-layouts", datagridLayouts);
app.route("/api/bom", bom);
app.route("/api/product-costing", productCosting);
app.route("/api/products", products);
// Unified cross-module search behind the Ctrl+K palette (see routes/search.ts).
app.route("/api/search", globalSearch);
app.route("/api/product-configs", productConfigs);
app.route("/api/workers", workers);
app.route("/api/worker-auth", workerAuth);
// In-app announcements. The ADMIN surface is a normal auth-gated route; the
// WORKER read endpoint lives under /api/worker/announcements (worker-token
// authed — the /api/worker/ prefix bypasses the dashboard auth gate). The
// worker mount MUST come BEFORE /api/worker below so the more-specific prefix
// wins matching (same reasoning as the /api/worker-auth ordering note).
app.route("/api/announcements", announcementsAdmin);
app.route("/api/worker/announcements", announcementsWorker);
app.route("/api/worker/content-reports", contentReportsWorker);
app.route("/api/content-reports", contentReportsOffice);
app.route("/api/worker/outsource-issues", outsourceIssuesWorker);
app.route("/api/outsource-issues", outsourceIssuesAdmin);
// Production Order documents (PRD-YYMM-NNN). Worker half first, as above.
app.route("/api/worker/work-order", workOrdersWorker);
app.route("/api/work-orders", workOrdersAdmin);
app.route("/api/order-pieces", orderPieces);
// Worker portal (mobile /worker pages). MUST mount AFTER /api/worker-auth so
// the more-specific prefix wins matching — `/api/worker-auth/login` would
// otherwise be a prefix-match for `/api/worker` if order flipped.
app.route("/api/worker/account-removal", workerAccountRemoval);
app.route("/api/worker", workerPortal);
app.route("/api/departments", departments);
app.route("/api/customer-hubs", customerHubs);
app.route("/api/customer-products", customerProducts);
app.route("/api/customer-maintenance", customerMaintenance);
app.route("/api/customer-quotation", customerQuotation);
app.route("/api/customer-crm", customerCrm);
app.route("/api/sales-leads", salesLeads);
app.route("/api/sofa-combos", sofaCombos);
app.route("/api/organisations", organisations);
app.route("/api/sales-orders", salesOrders);
app.route("/api/stock-allocations", stockAllocations);
app.route("/api/purchase-orders", purchaseOrders);
app.route("/api/purchase-invoices", purchaseInvoices);
app.route("/api/credit-notes", creditNotes);
app.route("/api/debit-notes", debitNotes);
app.route("/api/e-invoices", eInvoices);
app.route("/api/three-way-match", threeWayMatch);
app.route("/api/delivery-orders", deliveryOrders);
app.route("/api/delivery-returns", deliveryReturns);
app.route("/api/purchase-returns", purchaseReturns);
app.route("/api/component-boms", componentBoms);
app.route("/api/packing-lists", packingLists);
// Public QR scan flow for DOs/PLs. Registered like any other subapp — the
// auth bypass happens in authMiddleware (PUBLIC_PREFIXES "/api/public/do-qr/"),
// so the request still flows through tenant + rate-limit middleware (the
// limiter keys by client IP when there is no session).
app.route("/api/public/do-qr", publicDoQr);
// Public rack STOCK-IN scan flow. Like the public DO QR mount above, the auth
// bypass happens in authMiddleware (PUBLIC_PREFIXES "/api/public/rack-qr/"), so
// the request still flows through tenant + rate-limit middleware (the limiter
// keys by client IP when there is no session).
app.route("/api/public/rack-qr", publicRackQr);
// Public packing-sticker → RACK assignment. Mounted AFTER /api/public/rack-qr
// so the more-specific "/api/public/rack-write" prefix is unambiguous. Auth
// bypass via PUBLIC_PREFIXES "/api/public/rack-write/"; rate-limit override is
// the tightened public ceiling (30/min, 300/hr) in api-rate-limit-config.ts.
app.route("/api/public/rack-write", publicRackWrite);
// Public customer satisfaction survey. Same mounting contract as the three
// public scan surfaces above: the auth bypass happens in authMiddleware
// (PUBLIC_PREFIXES "/api/public/survey/"), so the request still flows through
// tenant + rate-limit middleware (the limiter keys by client IP when there is
// no session), with the tightened public ceiling (30/min, 300/hr).
app.route("/api/public/survey", publicKpiSurvey);
app.route("/api/cnc-templates", cncTemplates);
app.route("/api/cnc-cut-list", cncCutList);
app.route("/api/invoices", invoices);
// HK-0002 — the shared document importer (dry run + all-or-nothing apply).
app.route("/api/doc-import", docImport);
app.route("/api/payments", payments);
app.route("/api/supplier-payments", supplierPayments);
// Phase 4
app.route("/api/production-orders", productionOrders);
// Phase 4.5 — MUST come before /api/inventory so the more-specific path
// wins route matching (Hono picks the first mounted subapp that matches).
app.route("/api/inventory/wip", inventoryWip);
app.route("/api/inventory", inventory);
app.route("/api/raw-materials", rawMaterials);
app.route("/api/rm-batches", rmBatches);
app.route("/api/grn", grn);
app.route("/api/cost-ledger", costLedger);
app.route("/api/fg-units", fgUnits);
app.route("/api/fabric-tracking", fabricTracking);
app.route("/api/fabrics", fabrics);
app.route("/api/warehouse", warehouse);
app.route("/api/stock-accounts", stockAccounts);
app.route("/api/stock-value", stockValue);
// Mounted at /api/stock (not /api/stock-*) so the one drawer endpoint has a
// prefix of its own; /api/stock-accounts and /api/stock-value are distinct
// prefixes and are matched before this line anyway.
app.route("/api/stock", stockBreakdown);
app.route("/api/goods-in-transit", goodsInTransit);
app.route("/api/suppliers", suppliers);
app.route("/api/supplier-materials", supplierMaterials);
// Compat redirect — older browser tabs / external bookmarks hit
// /api/supplier-material-bindings (the legacy plural name). The route
// was renamed to /api/supplier-materials but stale references kept
// 404-ing. 308 preserves the HTTP method on POST/PUT/DELETE so write
// calls don't silently downgrade to GET.
app.all("/api/supplier-material-bindings", (c) =>
  c.redirect("/api/supplier-materials", 308),
);
app.all("/api/supplier-material-bindings/*", (c) => {
  const suffix = c.req.path.replace("/api/supplier-material-bindings", "");
  return c.redirect(`/api/supplier-materials${suffix}`, 308);
});
app.route("/api/supplier-scorecards", supplierScorecards);
// Procurement › Reports (review pass 2, H2-5 / H2-6) — read-only.
app.route("/api/procurement-reports", procurementReports);
app.route("/api/price-history", priceHistory);
// Auth
// MUST mount /api/auth/oauth and /api/auth/totp BEFORE /api/auth so the
// more-specific subapps win route matching (Hono picks the first registered
// subapp whose prefix matches). Otherwise the catch-all `auth` subapp would
// 404 the OAuth/TOTP paths.
app.route("/api/auth/oauth", authOauth);
app.route("/api/auth/totp", authTotp);
app.route("/api/auth/sessions", authSessions);
app.route("/api/auth", auth);
app.route("/api/users", users);
app.route("/api/presence", presence);
app.route("/api/bom-master-templates", bomMasterTemplates);
app.route("/api/kv-config", kvConfig);
app.route("/api/maintenance-config", maintenanceConfig);
// Phase 5 — admin maintenance (archive/run). Behind the normal auth gate.
// MUST mount /api/admin/health BEFORE /api/admin so the more-specific
// subapp wins route matching (Hono picks the first registered subapp
// whose prefix matches; the less-specific /api/admin would otherwise
// 404 the /health/* paths).
app.route("/api/admin/health", adminHealth);
app.route("/api/admin", admin);
// Phase-4 FE RUM. Logged-in users POST batched events; data flows to AE
// and is read via the fe-* endpoints in admin-health.ts.
app.route("/api/fe-rum", feRum);
// Phase 6 — job_card_events read surface. Only /:id/events for now;
// future PATCH/DELETE audit screens can mount here.
app.route("/api/job-cards", jobCards);
app.route("/api/audit-events", auditEvents);
// PR 2 (2026-05-20) — /api/dashboard/revenue route removed along with
// its mv_revenue_by_month_by_org source. Monthly revenue is computed
// inline by /api/dashboard/overview (per the 2026-05-16 rebuild in
// BUG-2026-05-16-013) and served via the new dashboard_snapshot cache.
app.route("/api/dashboard/overview", dashboardOverview);
// Read-only feed for the /dashboard-experimental page.
app.route("/api/dashboard/prototype", dashboardPrototype);
app.route("/api/dashboard/floor-live", floorLive);
// Finance tab: ledger-derived, accounting-permission gated, never cached/shared.
app.route("/api/dashboard/finance", dashboardFinance);
// KPI module (owner 2026-08-06). /me is self-only; every other route is
// SUPER_ADMIN — enforced in the route, not the page.
app.route("/api/kpi", kpi);
// IT Support: a proxy to the Houzs IT Hub. Self-scoped like /api/kpi/me (the
// reporter is the session's user), so signed in is the only gate.
app.route("/api/it-support", itSupport);
app.route("/api/meetings", meetings);
// Houzs Connect checking a Hookka account (routes/connect-login.ts).
app.route("/api/connect", connectLogin);
// Phase C #4 quick-win — MDM duplicate-detection review queue. Routes
// scoped by orgId via getOrgId(c); detection-pass endpoint is admin-only
// in spirit (gated by the existing auth middleware until role-aware
// rbac lands; see roadmap §1).
app.route("/api/mdm", mdm);
// Phase B.4 — file_assets API. Mounted under /api/files. Returns 503 when
// Supabase Storage credentials are missing; see docs/DR-RUNBOOK.md.
app.route("/api/files", files);
// Google Sheets bidirectional sync (Apps Script webhook + admin backfill).
// Mounted before the /api/* catch-all so the webhook works on a fresh
// deploy even if the rest of the API is locked down. Auth on the webhook
// is HMAC-only (Apps Script can't carry a dashboard JWT) — see
// docs/SHEETS-SYNC.md for the trust boundary.
app.route("/api/sheets-sync", sheetsSync);

// Below routes were previously in-memory mock-backed (data in
// src/lib/mock-data.ts); now all D1-persistent. Comment refreshed
// 2026-04-26 — the original "writes are in-memory, reset on deploy"
// claim was stale and actively misleading the next dev.
app.route("/api/accounting", accounting);
// Setup › Currency & FX (owner 2026-10-20): monthly rates + FX gain / loss accounts.
app.route("/api/fx", fx);
app.route("/api/attendance", attendance);
app.route("/api/working-hour-entries", workingHourEntries);
app.route("/api/payroll-hour-deductions", payrollHourDeductions);
// Salary advances (cash handed to a worker mid-month). Recovered from that
// month's net pay — see src/api/lib/employee-advances.ts.
app.route("/api/employee-advances", employeeAdvances);
// DEV-22 worker penalties — approved ones come off net pay in their payroll
// month; see src/api/lib/worker-penalties.ts.
app.route("/api/worker-penalties", workerPenalties);
// HK-0130 piece-rate wages for outsourced workers; see src/api/lib/outsource-piece.ts.
app.route("/api/outsource-piece", outsourcePiece);
app.route("/api/cash-flow", cashFlow);
app.route("/api/consignments", consignments);
app.route("/api/consignment-notes", consignmentNotes);
// CN truck-run packing lists — the consignment twin of /api/packing-lists.
app.route("/api/cn-packing-lists", cnPackingLists);
app.route("/api/consignment-orders", consignmentOrders);
app.route("/api/stock-adjustments", stockAdjustments);
app.route("/api/stock-count", stockCount);
app.route("/api/drivers", drivers);
app.route("/api/three-pl-vehicles", threePlVehicles);
app.route("/api/three-pl-drivers", threePlDrivers);
app.route("/api/three-pl-state-rates", threePlStateRates);
app.route("/api/equipment", equipment);
app.route("/api/forecasts", forecasts);
app.route("/api/ocr-accuracy", ocrAccuracy);
app.route("/api/historical-sales", historicalSales);
app.route("/api/leaves", leaves);
app.route("/api/lorries", lorries);
app.route("/api/maintenance-logs", maintenanceLogs);
app.route("/api/mrp", mrp);
app.route("/api/notifications", notifications);
app.route("/api/shell", shell);
app.route("/api/payroll", payroll);
app.route("/api/pay-rules", payRules);
app.route("/api/payslips", payslips);
// productionLeadtimes handles GET / PUT / POST /recalc-all. Mounted at
// both the legacy hyphen path (external consumers may have cached it) and
// the canonical slash path that the Planning page uses, so frontend and
// backend URLs finally agree.
app.route("/api/production-leadtimes", productionLeadtimes);
app.route("/api/production/leadtimes", productionLeadtimes);
// Reconcile each PO's job_cards set with its CURRENT BOM (inserts missing
// (wipKey, deptCode) pairs without touching existing JC dueDate/status).
// Fixes the "BOM edited after POs existed" class of bug — see
// migrations/0027, 0029 (sofa UPH/PKG backfill).
app.route("/api/production/sync-jobcards-from-bom", jobcardSync);
app.route("/api/production/order-lines", productionOrderLines);
app.route("/api/promise-date", promiseDate);
// CS Agent orchestrator — GET /promise (SO or product what-if) + GET
// /procurement/readiness (Procurement Agent's data-prerequisite gate).
app.route("/api/cs-agent", csAgent);
// Phase 1 — QC module rebuild (2026-04-28). qc-templates manages checklist
// definitions; qc-pending owns the time-triggered slot lifecycle (PENDING →
// IN_PROGRESS → COMPLETED|SKIPPED) plus the cron entry + manual generate.
// MUST come before /api/qc-inspections so the more-specific subapps win
// route matching even though they share the qc- prefix.
app.route("/api/qc-templates", qcTemplates);
app.route("/api/qc-pending", qcPending);
app.route("/api/qc-inspections", qcInspections);
app.route("/api/rd-projects", rdProjects);
app.route("/api/rd-team-members", rdTeamMembers);
app.route("/api/scheduling", scheduling);
app.route("/api/planning", planningSchedule);
// Phase 2 due-date proposals share the /api/planning prefix (Hono composes
// multiple sub-routers on one path; the paths don't overlap).
app.route("/api/planning", scheduleProposals);
// Delivery Agent (TMS) — brief + LOAD_PLAN/INVOICE_GAP/POD_CHASE proposals.
// Proposal-only: approve never creates/dispatches DOs (see routes file).
// The /api/internal/delivery-agent/* trigger is public-path + CRON_SECRET-
// gated (PUBLIC_PREFIXES in auth-middleware), mirroring /api/internal/reports.
app.route("/api/delivery-agent", deliveryAgent);
app.route("/api/internal/delivery-agent", deliveryAgentInternal);
// Agents heartbeat — the dumb 30-min beat behind the agents' SELF-scheduling
// (lib/agent-scheduler.ts decides who runs; CRON_SECRET-gated like the other
// /api/internal/* crons; PUBLIC_PREFIXES entry in auth-middleware).
app.route("/api/internal/agents", agentHeartbeat);
app.route("/api/scan-po", scanPo);
app.route("/api/scan-supplier", scanSupplier);
// Scanner memory: OCR-read name → the party the operator filed it under.
// Shared by every OCR surface (customer PO, PI, GRN, finance bill/voucher).
app.route("/api/party-aliases", partyAliases);
app.route("/api/scan-finance", scanFinance);
// Background scan queue (async OCR). Upload returns a batchId IMMEDIATELY;
// the modal then drives the rows through POST /batch/:id/work, one row per
// held-open request (BUG-2026-09-22-178: waitUntil is cancelled 30 s after
// the response, so it can NOT run a Sonnet call — never re-add it). Same
// RBAC gate as /api/scan-po + /api/scan-supplier (purchase-orders:create).
app.route("/api/scan-queue", scanQueue);
// One-shot historical job_card completion importer. POST
// /api/import/job-card-completion drives backfill of pre-ERP orders from a
// Google Sheets export — see routes/import-completion.ts for body shape +
// cursor pagination.
app.route("/api/import", importCompletion);
// Phase 3 — Service Orders (换货服务): customer-reported defects on shipped
// SOs/COs. Three resolution modes (REPRODUCE / STOCK_SWAP / REPAIR); see
// routes/service-orders.ts for the full flow.
// Service Cases — parent of Service Orders (0074). Mounted BEFORE
// /api/service-orders so the more-specific path wins; both Hono and the
// SupabaseAdapter route by registration order so this matters.
app.route("/api/service-cases", serviceCases);
app.route("/api/service-orders", serviceOrders);
// Department Performance — admin KPI feed for /employees tab. Distinct path
// from /api/department-labor (no collision); see routes/department-performance.ts.
app.route("/api/department-performance", departmentPerformance);
app.route("/api/wip-times", wipTimes);

// Daily reports (efficiency / schedule / overdue). The /api/reports/* paths
// are session-gated like the rest of the dashboard. The /api/internal/reports/*
// trigger endpoints are public-path + CRON_SECRET-gated so an external cron
// service (cron-job.org / GitHub Action) can POST in at 12pm SGT etc.
import reports, { internal as reportsInternal } from "./routes/reports";
app.route("/api/reports", reports);
app.route("/api/internal/reports", reportsInternal);

// Hookka AI — embedded read-only assistant (SUPER_ADMIN-gated). Streams
// Anthropic SSE through to the browser; tool calls execute the read-only
// query helpers in src/api/lib/assistant-tools.ts. See routes/assistant.ts.
import assistant from "./routes/assistant";
import assistantHistory from "./routes/assistant-history";
// History sub-router first (more specific path) so /conversations/* resolves
// before the assistant router's own routes. Both share the /api/assistant base.
app.route("/api/assistant/conversations", assistantHistory);
app.route("/api/assistant", assistant);

// Agent Console (Production Agent Phase 3) — SUPER_ADMIN-only status +
// one-click controls (run-now / pause / kill-all / rollback / approval gate)
// for every agent. Mounted AFTER reports so ./routes/agent-console.ts can
// import dispatchReport from ./routes/reports without a cycle at runtime.
import agentConsole from "./routes/agent-console";
import { BUILD_COMMIT } from "./build-stamp";
import { isPreviewHostname, pickDbUrl } from "./lib/db-url";
import { scopeEnv } from "./lib/site-scope";
import mcp, { wellKnown as mcpWellKnown, setMcpApp } from "./routes/mcp";
import mcpAdmin from "./routes/mcp-admin";
import { internal as mcpProactiveInternal, publicRoutes as mcpProactivePublic, me as mcpProactiveMe } from "./routes/mcp-proactive";
import { internal as mcpAlertsInternal, settings as mcpAlertsSettings } from "./routes/mcp-alerts";
app.route("/api/agents", agentConsole);
app.route("/api/org-chart", orgChart);
app.route("/api/user-permissions", userPermissions);
app.route("/api/mcp-admin/proactive", mcpProactiveMe);
app.route("/api/mcp-admin/alerts", mcpAlertsSettings);
app.route("/api/mcp-admin", mcpAdmin);

// Catch-all error handler (Sprint 5). Hono's default behaviour is to surface
// a 500 with the error message — fine for dev, but in prod we want every
// uncaught route exception to land in Sentry (when configured) so we can
// triage without waiting for a user to file a ticket. The reporter is
// no-op when SENTRY_DSN is unset, so this is safe in OSS / self-host.
app.onError((err, c) => {
  // Sprint 4 — translate OrgIdRequiredError thrown by getOrgId / withOrgScope
  // into a 401 instead of a 500. Any tenant-scoped route handler that runs
  // without a resolved orgId on the context (auth bypassed somehow, or
  // tenantMiddleware crashed) fails closed. Checked first so it short-circuits
  // before the generic Sentry-reported 500 below.
  if (err && (err as { name?: string }).name === "OrgIdRequiredError") {
    return c.json({ success: false, error: "Unauthorized" }, 401);
  }
  // A change to a document dated in a closed financial year (finance item 9,
  // ClosedYearError in src/api/lib/fiscal.ts): a refusal with its reason.
  if (err && (err as { name?: string }).name === "ClosedYearError") {
    return c.json({ success: false, error: (err as Error).message }, 400);
  }
  const url = (() => {
    try {
      return new URL(c.req.url).pathname + new URL(c.req.url).search;
    } catch {
      return c.req.url;
    }
  })();
  // Fire-and-forget — we don't want the error path waiting on the
  // dynamic-import + HTTP round-trip to Sentry.
  void reportWorkerError(err, c.env.SENTRY_DSN, {
    method: c.req.method,
    url,
  });

  const raw = err instanceof Error ? err.message : String(err);
  // A short handle the operator can quote and we can grep for. The real
  // message is logged in full right here — it just doesn't travel to a browser.
  const ref = crypto.randomUUID().slice(0, 8);
  console.error(`[onError ${ref}] ${c.req.method} ${url} -> ${raw}`);

  // The DATABASE being briefly unreachable is not an application bug, and
  // answering 500 for it is why every cold-pool blip looked like one — to the
  // operator, to any uptime monitor, and in the error budget. 503 + Retry-After
  // says "try again", which is the truth.
  if (isTransientDbError(err)) {
    return databaseAway(c, ref);
  }

  // Response SHAPE preserved so the frontend's existing FetchJsonError handling
  // keeps working — but the raw driver message no longer travels to the
  // browser. pg-ping already refuses to echo these "because they can leak
  // schema / table names"; the global handler was doing it for every route.
  return c.json(
    {
      success: false,
      error: "Something went wrong on our side. Please try again.",
      ref,
    },
    500,
  );
});

// Unmounted /api/* paths — return a real 404 so callers see a loud failure
// instead of silently rendering an empty list (Sprint 1). The previous
// behaviour (200 + `{success:true, data:[], _stub:true}`) was a prod
// footgun: any new route the frontend referenced but the worker hadn't
// mounted would look like "no data" forever. Now an unmounted reference
// fails noisily.
app.all("/api/*", (c) => {
  return c.json(
    { success: false, error: "Not Found", path: c.req.path },
    404,
  );
});

setMcpApp(app as unknown as Parameters<typeof setMcpApp>[0]);

export default app;
