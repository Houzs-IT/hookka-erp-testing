// ---------------------------------------------------------------------------
// idempotency.ts — Sprint 3 #4 idempotency wrapper for money POST routes.
//
// Money-mutating endpoints (sales-orders, invoices, payments) must be
// safe to retry. A network blip during the round-trip leaves the client
// uncertain whether the server saw the request — a retry could create a
// duplicate sales order, double-collect a payment, or fan out two
// invoice records for the same delivery.
//
// Spec:
//   * Client sends `Idempotency-Key: <uuid>` header on the POST.
//   * The key is kept in the table `idempotency_keys`, prefixed with the org
//     and the resource, so two tenants sending the same key never collide
//     (BUG-2026-10-20-370).
//   * The SHA-256 of the raw request body is stored with the entry. The
//     same key with a DIFFERENT body is a client bug, not a retry: it
//     gets 422 instead of the first request's response
//     (BUG-2026-10-20-371).
//   * First request runs the handler, stores the response (status + JSON
//     body) for 24h, returns the response.
//   * Subsequent requests with the same (resource, key) return the stored
//     response.
//
// One statement claims the key (INSERT ... ON CONFLICT ... RETURNING), so of any
// number of equal requests at the same moment exactly one runs the handler. The
// others get a 409 with a Retry-After hint until it is done. A claim nobody
// finished (the Worker died) may be taken over after 5 minutes.
//
// Why the database and not the key store (Cloudflare KV), where this lived until
// 27 Dec 2026: a save waited ~0.9 s there (a missing key and two writes), and KV
// lets two requests in at once. See lib/behind-reply.ts for the measured times.
//
// What if the handler throws?
//   * The claim is DELETED so a future retry can run cleanly.
//   * We deliberately do NOT keep 5xx responses — the client should be
//     able to retry a transient failure and get a different outcome.
//   * 4xx responses ARE kept so the client gets the same validation
//     error on retry (matches Stripe / IETF idempotency-key draft).
//
// What if the client sends NO header?
//   * No-op. The handler runs as before. Idempotency is opt-in.
//
// What if the table cannot be written?
//   * The request runs without the protection, as it did when KV failed.
//
// An answer over MAX_BODY_CHARS is not stored. A retry of such a save is told
// that it was saved; a refusal that long is forgotten, so a retry is refused anew.
// ---------------------------------------------------------------------------
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../worker";
import { UNCACHED } from "./db-reads";
import { onceSelfApply } from "./self-apply";
import { tryGetOrgId } from "./tenant";

const KEEP_MS = 24 * 60 * 60 * 1000;
const PENDING_MS = 5 * 60 * 1000; // enough for a slow handler
const MAX_KEY_LENGTH = 200;
const MAX_BODY_CHARS = 200_000;

// A phone that retries across the release which moved the keys to the database would
// save twice if the old store were not asked. It holds a key for 24 hours, so after
// this moment nothing is left there and nobody waits for it any more.
const OLD_STORE_UNTIL = Date.parse("2026-12-30T00:00:00+08:00");

export const ensureIdempotencyTable = onceSelfApply("idempotency", [
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
     k           TEXT PRIMARY KEY,
     body_hash   TEXT NOT NULL,
     state       TEXT NOT NULL,
     status      INTEGER,
     body        TEXT,
     started_at  TEXT NOT NULL,
     finished_at TEXT
   )`,
]);

type Entry = { state: string; bodyHash: string; status: number | null; body: string | null };
type EntryRow = Partial<Entry> & { body_hash?: string };

/**
 * Read the `Idempotency-Key` header. Returns null if absent / empty /
 * suspiciously long. Trimmed of whitespace.
 */
export function readIdempotencyKey(c: Context<Env>): string | null {
  const raw = c.req.header("idempotency-key") ?? c.req.header("Idempotency-Key");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_KEY_LENGTH) return null;
  return trimmed;
}

function cacheKey(orgId: string, resource: string, key: string): string {
  return `idem:${orgId}:${resource}:${key}`;
}

// Hash the raw bytes without consuming the body the handler will read.
// Wrappers sit at the route entry, before anything reads the body; if
// something already did, Hono's body cache still has it as text.
async function hashRequestBody(c: Context<Env>): Promise<string> {
  const buf = c.req.raw.bodyUsed
    ? new TextEncoder().encode(await c.req.text())
    : await c.req.raw.clone().arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** What a request gets whose key is already taken. */
function answerFrom(entry: Entry, bodyHash: string): Response {
  if (entry.bodyHash !== bodyHash) {
    return json(422, {
      success: false,
      error:
        "This Idempotency-Key was already used with a different request body. Use a new key for a new request.",
    });
  }
  if (entry.state === "complete") {
    // Replay the original response.
    if (entry.body !== null) return json(entry.status ?? 200, entry.body, { "idempotency-replay": "true" });
    return json(
      409,
      {
        success: false,
        alreadySaved: true,
        error: "This was already saved the first time. Refresh the page to see it. Do not save it again.",
      },
      { "idempotency-replay": "true" },
    );
  }
  // Concurrent retry while the original request is still running.
  return json(
    409,
    {
      success: false,
      error:
        "A request with this Idempotency-Key is already in flight. Retry once it completes.",
      // Lets the client tell this 409 from a business-rule 409: the
      // attempt is still unresolved, so it must keep its key.
      inFlight: true,
    },
    { "retry-after": "5", "idempotency-in-flight": "true" },
  );
}

/** What the key store still holds from before the release (OLD_STORE_UNTIL). */
async function fromOldStore(c: Context<Env>, k: string): Promise<Entry | null> {
  if (Date.now() >= OLD_STORE_UNTIL) return null;
  try {
    const old = await c.env.SESSION_CACHE?.get<{ state: string; bodyHash: string; status?: number; body?: unknown }>(k, { type: "json" });
    return old
      ? { state: old.state, bodyHash: old.bodyHash, status: old.status ?? null, body: JSON.stringify(old.body ?? null) }
      : null;
  } catch {
    return null;
  }
}

/** Takes the key. True: this request runs the handler. False: somebody has it. */
async function claim(db: D1Database, k: string, bodyHash: string, startedAt: string): Promise<boolean> {
  const now = Date.parse(startedAt);
  const row = await db
    .prepare(
      `INSERT INTO idempotency_keys (k, body_hash, state, started_at) VALUES (?, ?, 'pending', ?)
       ON CONFLICT (k) DO UPDATE SET
         body_hash = EXCLUDED.body_hash, state = 'pending', status = NULL, body = NULL,
         started_at = EXCLUDED.started_at, finished_at = NULL
       WHERE (idempotency_keys.state = 'pending' AND idempotency_keys.started_at < ?)
          OR (idempotency_keys.state = 'complete' AND idempotency_keys.finished_at < ?)
       RETURNING k`,
    )
    .bind(k, bodyHash, startedAt, new Date(now - PENDING_MS).toISOString(), new Date(now - KEEP_MS).toISOString())
    .first<{ k: string }>();
  return row !== null;
}

/**
 * Takes the key, or says what to answer instead. Null: go ahead, also when the
 * table cannot be used at all.
 */
async function claimOrAnswer(c: Context<Env>, k: string, bodyHash: string, startedAt: string): Promise<Response | null> {
  const db = c.var.DB;
  const old = fromOldStore(c, k);
  let taken = false;
  try {
    await ensureIdempotencyTable(db);
    // Twice: the one who had it may have failed and let go between our two questions.
    for (let i = 0; i < 2 && !taken; i++) {
      taken = await claim(db, k, bodyHash, startedAt);
      if (taken) break;
      let row: EntryRow | null;
      try {
        row = await db
          .prepare(`SELECT state, body_hash, status, body FROM idempotency_keys WHERE k = ? AND ${UNCACHED}`)
          .bind(k)
          .first<EntryRow>();
      } catch (err) {
        // The key IS taken; running the handler now could save the same thing twice.
        console.warn("[idempotency] could not read who has the key", err);
        row = { state: "pending", bodyHash };
      }
      if (row) {
        return answerFrom(
          { state: String(row.state), bodyHash: String(row.bodyHash ?? row.body_hash), status: row.status ?? null, body: row.body ?? null },
          bodyHash,
        );
      }
    }
    if (!taken) return answerFrom({ state: "pending", bodyHash, status: null, body: null }, bodyHash);
  } catch (err) {
    console.warn("[idempotency] table not usable, running without it", err);
  }
  const before = await old;
  if (!before) return null;
  if (taken) await letGo(db, k, startedAt);
  return answerFrom(before, bodyHash);
}

/** Forgets our claim (never one that was taken over from us). */
async function letGo(db: D1Database, k: string, startedAt: string): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM idempotency_keys WHERE k = ? AND state = 'pending' AND started_at = ?")
      .bind(k, startedAt)
      .run();
  } catch (err) {
    console.warn("[idempotency] could not let go of a key", err);
  }
}

/** Nightly: what nobody can ask for any more. Returns how many went. */
export async function pruneIdempotencyKeys(db: D1Database): Promise<number> {
  await ensureIdempotencyTable(db);
  const res = await db
    .prepare("DELETE FROM idempotency_keys WHERE started_at < ?")
    .bind(new Date(Date.now() - KEEP_MS - PENDING_MS).toISOString())
    .run();
  return res.meta?.changes ?? 0;
}

/**
 * Wrap a POST handler with idempotency. Pass the resource name (e.g.
 * "sales-orders") and the per-request key (from `readIdempotencyKey`).
 *
 * - If the client did not send a key, runs `handler` directly.
 * - If the key was answered before, returns the stored response.
 * - If the first request is still running, returns 409 Conflict.
 * - Otherwise claims the key, runs the handler, stores the final
 *   response (or lets the key go on throw / 5xx).
 *
 * The handler must return a Hono `Response` object. We capture status +
 * JSON body and reconstruct an equivalent response on replay.
 */
export async function withIdempotency(
  c: Context<Env>,
  resource: string,
  key: string | null,
  handler: () => Promise<Response>,
): Promise<Response> {
  if (!key) return handler();

  // No org (system paths) shares one "_" bucket — same as before scoping.
  const k = cacheKey(tryGetOrgId(c) ?? "_", resource, key);
  const bodyHash = await hashRequestBody(c);
  const startedAt = new Date().toISOString();

  const instead = await claimOrAnswer(c, k, bodyHash, startedAt);
  if (instead) return instead;
  // A handler may swap c.var.DB for a transaction; the key is not part of it.
  const db = c.var.DB;

  let res: Response;
  try {
    res = await handler();
  } catch (e) {
    // Let go so a retry can succeed cleanly.
    await letGo(db, k, startedAt);
    throw e;
  }

  // Only 2xx and 4xx are kept — never 5xx, and never 401/403: a permission
  // answer can change, it is not the request's outcome.
  let body: string | null = null;
  if (res.status < 500 && res.status !== 401 && res.status !== 403) {
    try {
      // Clone before reading so the original response stream is intact for the SPA.
      body = await res.clone().text();
      JSON.parse(body);
    } catch {
      body = null; // Non-JSON response — not kept, still returned.
    }
  }
  const tooLong = body !== null && body.length > MAX_BODY_CHARS;
  if (body === null || (tooLong && res.status >= 400)) {
    await letGo(db, k, startedAt);
    return res;
  }
  try {
    await db
      .prepare(
        `UPDATE idempotency_keys SET state = 'complete', status = ?, body = ?, finished_at = ?
          WHERE k = ? AND state = 'pending' AND started_at = ?`,
      )
      .bind(res.status, tooLong ? null : body, new Date().toISOString(), k, startedAt)
      .run();
  } catch (err) {
    // Better to return the live response than to 500.
    console.warn("[idempotency] could not store the answer", err);
  }
  return res;
}

/**
 * Same wrapper as Hono route middleware, so a route opts in with one
 * changed line and no re-indent:
 *   app.post("/", idempotent(), async (c) => { ... })
 * The resource is the method + full path, so a path id (CN convert's
 * `/:id/`) is part of the key. It runs before the handler's RBAC gate,
 * which is why 401/403 are never kept (see withIdempotency).
 */
export function idempotent(): MiddlewareHandler<Env> {
  return (c, next) =>
    withIdempotency(c, `${c.req.method} ${c.req.path}`, readIdempotencyKey(c), async () => {
      await next();
      return c.res;
    });
}
