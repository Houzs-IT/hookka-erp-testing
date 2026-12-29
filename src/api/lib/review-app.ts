// ---------------------------------------------------------------------------
// review-app.ts: the app as the store-review copy serves it (review-worker/).
//
// The app itself is unchanged. Around it:
//   * it starts only if its database login can touch nothing but the review
//     schema (review-db.ts);
//   * it is handed a short list of settings, so no key to mail, push, the HR
//     system, the IT Hub, Sheets, AI, the chat or file storage can reach it,
//     whatever the dashboard holds. Files go to a bucket of its own
//     (REVIEW_FILES), never to the business's storage;
//   * the routes that machines call (scheduled jobs, webhooks, connectors) are
//     closed;
//   * the two shared reviewer sign-ins cannot be changed or removed, and wrong
//     tries elsewhere do not lock them (review-sign-ins.ts);
//   * sessions and tokens carry the "rv_" mark outside and lose it inside, and
//     an unmarked one is dropped before the app sees it.
// ---------------------------------------------------------------------------
import { getSql } from "./db-pg";
import { REVIEW_SCHEMA, reviewLoginProblems } from "./review-db";
import {
  INVITE_PATH,
  REVIEW_MARKER,
  REVIEW_PREFIX,
  SESSION_COOKIE_NAME,
  SIGN_IN_BY_NAME,
  SIGN_IN_BY_TOKEN,
  isMarked,
  routedPath,
} from "./review-route";
import { scopedKv } from "./site-scope";
import { REVIEW_BANNER_COOKIE } from "../../lib/review-cookie";
import { forgetSharedTries, keepSharedSignIns } from "./review-sign-ins";
import { isStandInRead, queryOn, standIn, type Query } from "./review-stand-ins";

/** Prefixes nobody may reach on the review copy. */
export const CLOSED_IN_REVIEW = [
  "/api/internal/", // scheduled jobs
  "/api/mcp", // AI apps, connectors
  "/api/mcp-proactive",
  "/api/connect/", // the company chat
  "/api/sheets-sync/", // Google Sheets
  "/api/mail-center/inbound", // the mail worker
  "/api/it-support/hub-events", // the IT Hub
  "/api/public/meetings", // the IT Hub's rooms
  "/api/auth/oauth/", // Google sign-in
  "/api/admin/health", // reads the database's catalog, which names the real tables
  "/api/qc-pending/trigger",
  "/api/push/clock-reminder",
] as const;

/** Everything else in the Worker's settings is left out. */
const KEPT = ["API_CORS_ORIGIN", "APP_URL", "RESEND_FROM_EMAIL"] as const;

type Bindings = Record<string, unknown> & { HYPERDRIVE?: { connectionString?: string }; SESSION_CACHE?: KVNamespace; REVIEW_FILES?: R2Bucket };
/** Routes ask for these two before touching storage, and sign phone file links with the key. */
const NO_PROJECT = "review.invalid";
type App = { fetch(request: Request, env: never, ctx: never): Response | Promise<Response> };

export function reviewEnv(env: Bindings, fileKey = ""): Record<string, unknown> {
  const own: Record<string, unknown> = {
    HYPERDRIVE: env.HYPERDRIVE,
    SESSION_CACHE: scopedKv(env.SESSION_CACHE as KVNamespace, "review"),
    ENVIRONMENT: "production",
    ASSISTANT_ENABLED: "false",
  };
  for (const key of KEPT) own[key] = env[key] ?? "";
  if (env.REVIEW_FILES && fileKey) {
    own.REVIEW_FILES = env.REVIEW_FILES;
    own.SUPABASE_PROJECT_REF = NO_PROJECT;
    own.SUPABASE_SERVICE_KEY = fileKey;
  }
  return own;
}

/** The login's problems, asked of the database itself. */
export async function checkReviewLogin(connectionString: string): Promise<string[]> {
  const sql = getSql(connectionString);
  try {
    return await reviewLoginProblems(async (text) => (await sql.unsafe(text)) as unknown as Record<string, unknown>[]);
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

const RECHECK_MS = 60 * 1000;
const CHECK_TIMEOUT_MS = 5000;

/** `work`, or a failure after CHECK_TIMEOUT_MS: a busy database refuses, it does not queue. */
async function soon<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("the database did not answer in time")), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The request as the app may see it: review credentials only, their mark removed. */
export async function unmarked(request: Request): Promise<Request> {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  const workerToken = headers.get("x-worker-token");
  if (isMarked(workerToken)) headers.set("x-worker-token", workerToken.slice(REVIEW_PREFIX.length));
  else headers.delete("x-worker-token");
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get("authorization") ?? "")?.[1]?.trim();
  if (isMarked(bearer)) headers.set("authorization", `Bearer ${bearer.slice(REVIEW_PREFIX.length)}`);
  else headers.delete("authorization");
  const cookies = (headers.get("cookie") ?? "").split(";").flatMap((part) => {
    const eq = part.indexOf("=");
    const name = part.slice(0, eq).trim();
    if (eq < 0 || name === REVIEW_MARKER || name === REVIEW_BANNER_COOKIE) return [];
    if (name !== SESSION_COOKIE_NAME) return [part.trim()];
    const value = part.slice(eq + 1).trim();
    return isMarked(value) ? [`${name}=${value.slice(REVIEW_PREFIX.length)}`] : [];
  });
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  else headers.delete("cookie");

  const path = routedPath(request.url) ?? "";
  if (path.startsWith(INVITE_PATH)) {
    const token = path.slice(INVITE_PATH.length);
    url.pathname = INVITE_PATH + (isMarked(token) ? token.slice(REVIEW_PREFIX.length) : "");
  }
  const field = request.method === "POST" ? SIGN_IN_BY_TOKEN[path] : undefined;
  if (field) {
    const body = ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const token = body[field];
    body[field] = isMarked(token) ? token.slice(REVIEW_PREFIX.length) : "";
    headers.delete("content-length");
    return new Request(url.toString(), { method: request.method, headers, body: JSON.stringify(body) });
  }
  return new Request(new Request(url.toString(), request), { headers });
}

const marker = (on: boolean) =>
  `${REVIEW_MARKER}=${on ? "1" : ""}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${on ? 43200 : 0}`;

const banner = (on: boolean) =>
  `${REVIEW_BANNER_COOKIE}=${on ? "1" : ""}; Secure; SameSite=Lax; Path=/; Max-Age=${on ? 43200 : 0}`;
const SIGN_OUT = ["/api/auth/logout", "/api/worker-auth/logout"];

/** The app's answer with what it handed out marked as the review copy's. */
export async function marked(path: string, response: Response): Promise<Response> {
  const out = await markTokens(path, response);
  // A refused credential or a sign-out ends the visit; anything else renews it.
  const over = out.status === 401 || SIGN_OUT.includes(path);
  if (over) out.headers.append("set-cookie", marker(false));
  out.headers.append("set-cookie", banner(!over));
  return out;
}

async function markTokens(path: string, response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  const set = response.headers.getSetCookie();
  const sessionStart = `${SESSION_COOKIE_NAME}=`;
  if (set.some((c) => c.startsWith(sessionStart))) {
    headers.delete("set-cookie");
    let signedIn = false;
    for (const c of set) {
      if (!c.startsWith(sessionStart)) headers.append("set-cookie", c);
      else if (c.slice(sessionStart.length).startsWith(";")) headers.append("set-cookie", c);
      else {
        signedIn = true;
        headers.append("set-cookie", sessionStart + REVIEW_PREFIX + c.slice(sessionStart.length));
      }
    }
    headers.append("set-cookie", marker(signedIn));
  }
  const tokenField = path === "/api/worker-auth/login" ? "token" : path === "/api/auth/login" ? "pendingToken" : null;
  if (tokenField) {
    const body = (await response.clone().json().catch(() => null)) as Record<string, unknown> | null;
    const token = body?.[tokenField];
    if (body && typeof token === "string" && token) {
      body[tokenField] = REVIEW_PREFIX + token;
      headers.delete("content-length");
      if (tokenField === "token") headers.append("set-cookie", marker(true));
      return new Response(JSON.stringify(body), { status: response.status, headers });
    }
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** A key made on first use and kept in the copy's own key-value store. */
async function fileKeyOf(kv: KVNamespace): Promise<string> {
  const held = await kv.get("review-file-key");
  if (held) return held;
  const made = crypto.randomUUID() + crypto.randomUUID();
  await kv.put("review-file-key", made);
  return made;
}

/** "Request account removal" sends a ticket to the IT desk, which the copy
 *  cannot reach. The stores require the button to work, so the copy answers it
 *  itself and sends nothing. */
const REMOVAL_PATHS = ["/api/worker/account-removal", "/api/it-support/account-removal"];
const removalAnswer = (method: string) =>
  Response.json(
    { success: true, data: { sentAt: method === "POST" ? new Date().toISOString() : null } },
    { status: method === "POST" ? 201 : 200 },
  );

/** What the copy will store between rebuilds: the bytes of every change sent to
 *  it, files and pictures kept in the database alike. Counted in the copy's own
 *  database in one statement, so uploads arriving together cannot pass it. */
export const WRITE_BUDGET_BYTES = 200 * 1024 * 1024;
const MIN_CHARGE = 2048;

/** Takes `bytes` from the budget (gives them back when negative). False: full. */
export async function chargeWrite(connectionString: string, bytes: number, limit = WRITE_BUDGET_BYTES): Promise<boolean> {
  const n = Math.trunc(bytes);
  if (n > limit) return false;
  const table = `${REVIEW_SCHEMA}.review_write_budget`;
  const sql = getSql(connectionString);
  try {
    const rows = await sql.unsafe(
      n < 0
        ? `UPDATE ${table} SET bytes = greatest(0, bytes + (${n})) WHERE id = 1 RETURNING 1 AS ok`
        : `INSERT INTO ${table} AS b (id, bytes) VALUES (1, ${n})
           ON CONFLICT (id) DO UPDATE SET bytes = b.bytes + ${n} WHERE b.bytes + ${n} <= ${Math.trunc(limit)} RETURNING 1 AS ok`,
    );
    return n < 0 || rows.length > 0;
  } finally {
    await sql.end({ timeout: 1 }).catch(() => {});
  }
}

/** Signing in and out stays possible when the copy is full. */
const changesData = (method: string, path: string) =>
  !["GET", "HEAD", "OPTIONS"].includes(method) &&
  !(path in SIGN_IN_BY_NAME) && !(path in SIGN_IN_BY_TOKEN) && !SIGN_OUT.includes(path);

const refuse = (status: number, error: string) => Response.json({ success: false, error }, { status });

export function reviewHandler(
  app: App,
  check: (connectionString: string) => Promise<string[]> = checkReviewLogin,
  timeoutMs = CHECK_TIMEOUT_MS,
  charge: (connectionString: string, bytes: number) => Promise<boolean> = chargeWrite,
  query: (connectionString: string) => Query = queryOn,
) {
  let checkedAt = 0;
  let fileKey = "";
  return async (request: Request, env: Bindings, ctx: unknown): Promise<Response> => {
    try {
      const path = routedPath(request.url);
      if (path === null) return refuse(400, "This address cannot be read.");
      // A closed path stays closed to the app; only the exact reads review-stand-ins.ts answers get past here.
      if (!isStandInRead(request.method, path) && CLOSED_IN_REVIEW.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`))) {
        return refuse(403, "This is not available in the review copy.");
      }
      const url = env.HYPERDRIVE?.connectionString;
      if (!url || !env.SESSION_CACHE) return refuse(503, "The review copy is not set up.");
      if (Date.now() - checkedAt > RECHECK_MS) {
        const problems = await soon(check(url), timeoutMs);
        if (problems.length) {
          console.error("[review] refusing to serve, the database login is not restricted:", problems.join("; "));
          return refuse(503, "The review copy is not set up.");
        }
        checkedAt = Date.now();
      }
      if (REMOVAL_PATHS.includes(path)) return removalAnswer(request.method);
      const kept = await keepSharedSignIns(request, path, query(url));
      if (kept) return await marked(path, kept);
      await forgetSharedTries(request, path, query(url));
      let taken = 0;
      if (changesData(request.method, path)) {
        const size = Number(request.headers.get("content-length")) || (await request.clone().arrayBuffer()).byteLength;
        taken = Math.max(size, MIN_CHARGE);
        if (!(await soon(charge(url, taken), timeoutMs))) return refuse(413, "The review copy is full until it is rebuilt.");
      }
      const inner = await unmarked(request);
      if (env.REVIEW_FILES && !fileKey) fileKey = await fileKeyOf(env.SESSION_CACHE);
      const copy = reviewEnv(env, fileKey);
      const send = async (r: Request) => app.fetch(r, copy as never, ctx as never);
      const response = (await standIn(inner, path, send, query(url))) ?? (await send(inner));
      // A refused change stored nothing.
      if (taken && response.status >= 400) await soon(charge(url, -taken), timeoutMs).catch(() => false);
      return await marked(path, response);
    } catch (err) {
      console.error("[review] request failed:", err instanceof Error ? err.message : String(err));
      return refuse(503, "The review copy is not available right now.");
    }
  };
}
