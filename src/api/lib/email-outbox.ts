// ---------------------------------------------------------------------------
// Email outbox enqueue + cron drain helper — Sprint 4.
//
// Replaces direct Resend POSTs at call-time with a durable INSERT into
// outbox_emails. The cron job (.github/workflows/process-email-outbox.yml)
// drains pending rows by POSTing to /api/internal/process-email-outbox
// every 5 min; the endpoint reads pending rows, calls Resend, and marks
// status. 3 retries with exponential backoff before FAILED.
//
// The migration that creates the table lives at
// migrations-postgres/0081_email_outbox.sql.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { keyOfNoAnswer, mailSendKey, sendMail, type EmailAttachment, type SendEmailResult } from "./email";
import { memoizeSelfApply, runSelfApply, selfApplyForRead } from "./self-apply";
import { tryGetOrgId } from "./tenant";
import { DEFAULT_BUCKET, getFile, putFile } from "./supabase-storage";

// ---------------------------------------------------------------------------
// T-012 R14: attachments are FILES, not base64 text in the row.
//
// attachments_json used to carry the whole PDF as base64, so every drain
// pick and every "Auto-sent" read dragged megabytes through Postgres. Now
// enqueue uploads each file to Supabase Storage (outbox/<id>/<n>-<name>) and
// the column holds only the index: [{ filename, storagePath, contentType,
// sizeBytes }]. The drain fetches the bytes back at send time. Rows written
// before this change (inline contentBase64) still parse and still send —
// parseStoredAttachments understands both shapes — and when Storage is not
// configured (local dev) enqueue falls back to the inline shape.
// ---------------------------------------------------------------------------
export type StoredAttachmentRef = {
  filename: string;
  storagePath: string;
  contentType: string;
  sizeBytes: number;
};
type StoredAttachment = StoredAttachmentRef | EmailAttachment;

export type OutboxStorageEnv = {
  SUPABASE_PROJECT_REF?: string;
  SUPABASE_SERVICE_KEY?: string;
};

export function isStoredRef(a: StoredAttachment): a is StoredAttachmentRef {
  return typeof (a as StoredAttachmentRef).storagePath === "string" &&
    (a as StoredAttachmentRef).storagePath.length > 0;
}

function safeName(name: string): string {
  const base = name.replace(/[\\/]+/g, "_").replace(/[^A-Za-z0-9._-]+/g, "_");
  return base.slice(0, 120) || "file";
}

function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split(".").pop();
  switch (ext) {
    case "pdf":
      return "application/pdf";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  // Chunked so a multi-MB PDF never blows String.fromCharCode's arg limit.
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * Upload the sanitised attachments and return the index to store. Any
 * upload failure falls back to the inline shape for THAT file so the mail
 * still goes out with its attachment (the old behaviour), never without.
 */
export async function storeOutboxAttachments(
  env: OutboxStorageEnv,
  outboxId: string,
  attachments: EmailAttachment[],
): Promise<StoredAttachment[]> {
  if (!env.SUPABASE_PROJECT_REF || !env.SUPABASE_SERVICE_KEY) {
    return attachments;
  }
  const out: StoredAttachment[] = [];
  let n = 0;
  for (const a of attachments) {
    n++;
    const storagePath = `outbox/${outboxId}/${n}-${safeName(a.filename)}`;
    const contentType = mimeFromName(a.filename);
    try {
      const bytes = base64ToBytes(a.contentBase64);
      // Work after an answer is cut at 30 s, and the order is stamped as emailed by now.
      await putFile(env, DEFAULT_BUCKET, storagePath, bytes, contentType, AbortSignal.timeout(8_000));
      out.push({
        filename: a.filename,
        storagePath,
        contentType,
        sizeBytes: bytes.length,
      });
    } catch (e) {
      console.warn(
        `[email-outbox] attachment upload failed for ${outboxId}/${a.filename} — storing inline:`,
        e instanceof Error ? e.message : String(e),
      );
      out.push(a);
    }
  }
  return out;
}

/** Read one stored attachment back as bytes (null when it is gone). */
export async function loadStoredAttachmentBytes(
  env: OutboxStorageEnv,
  ref: StoredAttachmentRef,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const obj = await getFile(env, DEFAULT_BUCKET, ref.storagePath);
  if (!obj) return null;
  const buf = await new Response(obj.body).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Resolve stored attachments (either shape) to the provider-neutral base64
 * shape the sender wants. A file that cannot be fetched is skipped rather than
 * failing the whole send; its name is added to `missing`, and the row says so.
 */
export async function resolveStoredAttachments(
  env: OutboxStorageEnv,
  raw: string | null,
  missing: string[] = [],
): Promise<EmailAttachment[] | undefined> {
  missing.push(...droppedFiles(raw));
  const list = parseStoredAttachments(raw);
  if (!list) return undefined;
  const out: EmailAttachment[] = [];
  for (const a of list) {
    if (!isStoredRef(a)) {
      out.push(a);
      continue;
    }
    try {
      const bytes = await loadStoredAttachmentBytes(env, a);
      if (!bytes) {
        console.warn(`[email-outbox] stored attachment missing: ${a.storagePath}`);
        missing.push(a.filename);
        continue;
      }
      out.push({ filename: a.filename, contentBase64: bytesToBase64(bytes) });
    } catch (e) {
      console.warn(
        `[email-outbox] stored attachment fetch failed: ${a.storagePath}`,
        e instanceof Error ? e.message : String(e),
      );
      missing.push(a.filename);
    }
  }
  return out.length > 0 ? out : undefined;
}

export interface EnqueueEmailArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /**
   * Optional structured payload for future template-driven sends. Today
   * the renderer bakes html/text directly so this stays null in normal
   * use; pass it when you want to defer rendering to the cron worker
   * (e.g. invite expiry calculated at SEND time, not enqueue time).
   */
  payloadJson?: Record<string, unknown>;
  /**
   * Optional base64 file attachments (e.g. the DO / Invoice PDF on the
   * customer dispatch + invoice notices). Stored in outbox_emails.
   * attachments_json (migration 0161) and forwarded by the drain to the
   * provider. Total DECODED size is capped at MAX_ATTACHMENT_TOTAL_BYTES —
   * oversize payloads are enqueued WITHOUT the attachment (console.warn)
   * so the email itself still goes out.
   */
  attachments?: EmailAttachment[];
  /**
   * Mail Center reply / compose (Houzs parity row 19): the whole envelope the
   * drain must use instead of the system defaults — the chosen mailbox as
   * From, every To / Cc / Bcc, and the threading headers. Stored in
   * payload_json (kind "mail-center-send"), so no new outbox column.
   */
  envelope?: OutboxEnvelope;
  /**
   * The request already tried to send once and the provider failed with this
   * error. The row is written as RETRYING with attempt 1 (so the drain makes
   * at most two more tries, after the backoff) and no eager push is kicked.
   */
  firstAttemptError?: string;
}

/** What a Mail Center send needs the drain to reproduce exactly. */
export interface OutboxEnvelope {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  headers?: Record<string, string>;
  /** email_messages.id of the thread entry; the drain stamps the provider id on it. */
  messageRowId: string;
}

export const MAIL_CENTER_SEND_KIND = "mail-center-send";

/** payload_json for an envelope row; `kind` first so a LIKE prefix can find it. */
export function envelopePayload(envelope: OutboxEnvelope): string {
  return JSON.stringify({ kind: MAIL_CENTER_SEND_KIND, ...envelope });
}

/** The envelope stored on a row, or null for an ordinary system email / bad JSON. */
export function parseOutboxEnvelope(raw: string | null | undefined): OutboxEnvelope | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (p?.kind !== MAIL_CENTER_SEND_KIND) return null;
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.map((a) => String(a ?? "").trim()).filter(Boolean) : [];
    const to = list(p.to);
    const from = typeof p.from === "string" ? p.from.trim() : "";
    if (to.length === 0 || !from) return null;
    const headers =
      p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
        ? Object.fromEntries(
            Object.entries(p.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
          )
        : undefined;
    return {
      from,
      to,
      cc: list(p.cc),
      bcc: list(p.bcc),
      headers,
      messageRowId: typeof p.messageRowId === "string" ? p.messageRowId : "",
    };
  } catch {
    return null;
  }
}

// 5 MB decoded — comfortably under both Resend's and Brevo's per-message
// limits while keeping the outbox row (and the drain's Resend POST) sane.
export const MAX_ATTACHMENT_TOTAL_BYTES = 5 * 1024 * 1024;

/** Decoded byte length of a base64 string (without actually decoding). */
export function base64DecodedBytes(b64: string): number {
  const s = (b64 || "").trim();
  if (!s) return 0;
  const padding = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((s.length * 3) / 4) - padding);
}

/**
 * Validate the attachment list for enqueue. Drops the WHOLE list (returning
 * null + a console.warn) when malformed or when the combined decoded size
 * exceeds the 5 MB cap — the email is still enqueued, just without the
 * attachment, because a notice without a PDF beats no notice at all.
 */
export function sanitizeAttachments(
  attachments: EmailAttachment[] | undefined,
): EmailAttachment[] | null {
  if (!attachments || attachments.length === 0) return null;
  const cleaned: EmailAttachment[] = [];
  let totalBytes = 0;
  for (const a of attachments) {
    const filename = String(a?.filename || "").trim();
    const contentBase64 = String(a?.contentBase64 || "").trim();
    if (!filename || !contentBase64) continue;
    totalBytes += base64DecodedBytes(contentBase64);
    cleaned.push({ filename, contentBase64 });
  }
  if (cleaned.length === 0) return null;
  if (totalBytes > MAX_ATTACHMENT_TOTAL_BYTES) {
    console.warn(
      `[email-outbox] attachments dropped — ${totalBytes} bytes decoded exceeds the ${MAX_ATTACHMENT_TOTAL_BYTES}-byte cap; enqueueing without attachment`,
    );
    return null;
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Self-applying migration for the attachments_json column (mirrors
// migrations-postgres/0161_outbox_attachments.sql). Module-level promise =
// one round of ALTER per isolate boot — same pattern as
// ensurePendingMigrations in src/api/routes/sales-orders.ts. Runs at BOTH
// the enqueue and the drain so deploy ordering can't break either side.
// attachments_json is snake_case like its sibling columns, so it passes
// translateSql() untouched and lands exactly as spelled.
// ---------------------------------------------------------------------------
let outboxMigrations: Promise<void> | null = null;
async function ensureOutboxMigrations(db: D1Database): Promise<void> {
  // Widen the status CHECK to allow 'SENDING' — the atomic-claim status the
  // drain sets on a row BEFORE contacting the provider (the per-row lock that
  // stops the eager push racing the cron into a double-send). Migration 0081
  // only allowed PENDING/SENT/FAILED/RETRYING, so that claim UPDATE violated
  // outbox_emails_status_check and THREW, 500ing the ENTIRE drain on the very
  // first row — the queue never delivered (2026-06-24: 50 customer DO/Invoice
  // notices stuck PENDING for 12h+, surfaced by the new Auto-sent view).
  //
  // Through runSelfApply: once the CHECK lists these statuses nothing is sent.
  // Before, every server that started dropped it and made it again, and the
  // whole mail queue waited for the lock (BUG-2026-12-27-173843).
  await selfApplyForRead("email-outbox", () =>
    memoizeSelfApply(() => outboxMigrations, (p) => { outboxMigrations = p; }, () =>
      runSelfApply(db, "email-outbox", [
        "ALTER TABLE outbox_emails ADD COLUMN IF NOT EXISTS attachments_json TEXT",
        "ALTER TABLE outbox_emails DROP CONSTRAINT IF EXISTS outbox_emails_status_check",
        "ALTER TABLE outbox_emails ADD CONSTRAINT outbox_emails_status_check CHECK (status IN ('PENDING','SENDING','RETRYING','SENT','FAILED'))",
      ])),
  );
}

/**
 * Insert a pending row into outbox_emails. Returns the generated id so
 * the caller can correlate logs.
 *
 * Enqueue is the ONLY operation that runs on the user's request thread —
 * it's a single INSERT, sub-millisecond on Hyperdrive. Resend contact is
 * deferred to the cron drain so a Resend outage cannot brown out the API.
 */
export async function enqueueEmail<E extends Env>(
  c: Context<E>,
  args: EnqueueEmailArgs,
): Promise<{ id: string }> {
  const id = `oe-${crypto.randomUUID().slice(0, 8)}`;
  // Try to scope the email to the active org. Fall back to 'hookka' for
  // pre-auth flows (invite acceptance) where there's no userId yet — the
  // column has DEFAULT 'hookka' and the cron drain doesn't filter by
  // org_id, so this is purely informational.
  const orgId = tryGetOrgId(c) ?? "hookka";
  // Make sure the attachments_json column exists before the INSERT names it
  // (runtime self-apply of migration 0161; no-op after the first call).
  await ensureOutboxMigrations(c.var.DB);
  const sanitized = sanitizeAttachments(args.attachments);
  // R14: bytes go to Storage; the row keeps the index (inline fallback when
  // Storage is not configured or an upload fails).
  const attachments = sanitized
    ? await storeOutboxAttachments(
        c.env as unknown as OutboxStorageEnv,
        id,
        sanitized,
      )
    : null;
  // Too big to carry: the mail goes out without them, and the row keeps their names.
  const kept = attachments ?? (args.attachments ?? []).flatMap((a) => (a?.filename ? [{ filename: a.filename, dropped: true }] : []));
  const attachmentsJson = kept.length ? JSON.stringify(kept) : null;
  // NB: column identifiers are spelled in snake_case to match the migration
  // (0081_email_outbox.sql). The translateSql() identifier rewriter in
  // supabase-compat.ts only rewrites camelCase identifiers that appear in
  // column-rename-map.json — and to_address/body_html/body_text/payload_json/
  // last_attempt_at/sent_at/last_error are NOT in that map. Using camelCase
  // here would slip through translateSql unchanged and Postgres would reject
  // the query ("column toaddress does not exist"). Same shape as audit-replay.ts.
  // Who caused a system email: the auto-sent log shows it to that person
  // (routes/mail-center.ts). Cron, sign-in pages and worker phones have none.
  const sentByUserId = (c as unknown as { get?: (k: string) => string | undefined }).get?.("userId");
  const payload = args.envelope
    ? envelopePayload(args.envelope)
    : args.payloadJson || sentByUserId
      ? JSON.stringify({ ...args.payloadJson, ...(sentByUserId ? { sentByUserId } : {}) })
      : null;
  if (args.firstAttemptError !== undefined) {
    // Attempt 1 already happened on the request: RETRYING, so the drain
    // waits out the backoff before the next try (outboxRowDue). No eager
    // push — it would only skip the row on the backoff anyway.
    await c.var.DB.prepare(
      `INSERT INTO outbox_emails (id, to_address, subject, body_html, body_text, payload_json, attachments_json, org_id,
                                  status, attempts, last_attempt_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RETRYING', 1, ?, ?)`,
    )
      .bind(
        id,
        args.to,
        args.subject,
        args.html,
        args.text ?? null,
        payload,
        attachmentsJson,
        orgId,
        new Date().toISOString(),
        (args.firstAttemptError || "unknown").slice(0, 500),
      )
      .run();
    return { id };
  }
  await c.var.DB.prepare(
    `INSERT INTO outbox_emails (id, to_address, subject, body_html, body_text, payload_json, attachments_json, org_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      args.to,
      args.subject,
      args.html,
      args.text ?? null,
      payload,
      attachmentsJson,
      orgId,
    )
    .run();

  // Eager push: kick a background drain so this email goes out within seconds
  // instead of waiting for the 5-min cron (which GitHub Actions runs hours
  // apart in practice — Wei Siang 2026-06-16: "driver scan 了, invoice 為什麼
  //沒有自動發"). The row is already committed, so this is purely an
  // optimisation; the cron stays the backstop/retry path. Non-blocking
  // (waitUntil) so the user's request returns immediately, and processOutbox's
  // atomic per-row claim makes racing the cron safe (no double-send).
  try {
    c.executionCtx?.waitUntil(
      processOutbox(c.var.DB, c.env).catch((err: unknown) => {
        // Swallow — the cron will retry. Never fail an enqueue over the push.
        console.warn(
          "[email-outbox] eager drain failed (cron will retry):",
          err,
        );
      }),
    );
  } catch {
    // No executionCtx (unit tests / non-Worker invocation) — fine, the cron
    // drains it. Accessing c.executionCtx can throw when unset, hence the try.
  }
  return { id };
}

// ---------------------------------------------------------------------------
// Cron drain — called by /api/internal/process-email-outbox once every
// 5 min. Picks up at most BATCH_SIZE PENDING/RETRYING rows ordered by
// created_at, calls Resend for each, and marks the row.
//
// Retry policy: max 3 attempts, 15 while the provider is down. Backoff is enforced via the
// last_attempt_at column — we skip RETRYING rows whose last attempt was
// less than backoffSecondsForAttempt(attempts) ago, so the next run picks
// them up after the backoff window.
// ---------------------------------------------------------------------------

export const OUTBOX_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS = OUTBOX_MAX_ATTEMPTS;
/** About 6 hours of tries for a mail the provider's server never took. */
export const OUTBOX_MAX_ATTEMPTS_PROVIDER_DOWN = 15;
/**
 * 503 = the provider says it is not taking any; 521, 522 and 523 = the gateway in front could not reach it. The mail
 * was not taken, so a later try cannot send it twice. 502, 504 and 520 are left out: there it may have been.
 */
const PROVIDER_DOWN = /^(503|521|522|523):/;
const BATCH_SIZE = 25;
// The lease: a row claimed (status='SENDING') but never finished — e.g. the
// immediate post-enqueue drain's waitUntil isolate was evicted mid-send — is
// reclaimed after this window so it's never stranded. Until then no other
// drain may touch it, which is what stops a double delivery.
export const STALE_SENDING_MS = 5 * 60_000;

/** True when a SENDING claim is older than the lease and may be taken over. */
export function outboxLeaseExpired(lastAttemptAt: string | null, nowMs: number): boolean {
  if (!lastAttemptAt) return true;
  const t = new Date(lastAttemptAt).getTime();
  return !Number.isFinite(t) || nowMs - t >= STALE_SENDING_MS;
}

/** Whether the drain should try this row now (status + backoff + lease). */
export function outboxRowDue(
  row: { status: string; attempts: number; lastAttemptAt: string | null },
  nowMs: number,
): boolean {
  if (row.status === "PENDING") return true;
  if (row.status === "SENDING") return outboxLeaseExpired(row.lastAttemptAt, nowMs);
  if (row.status !== "RETRYING") return false;
  if (!row.lastAttemptAt) return true;
  const elapsedS = Math.floor((nowMs - new Date(row.lastAttemptAt).getTime()) / 1000);
  return elapsedS >= backoffSecondsForAttempt(row.attempts);
}

/** The row's status after attempt number `newAttempts` succeeded or failed. */
export function outboxStatusAfterAttempt(
  newAttempts: number,
  ok: boolean,
  error: string | null,
): "SENT" | "RETRYING" | "FAILED" {
  if (ok) return "SENT";
  const most = PROVIDER_DOWN.test(error ?? "") ? OUTBOX_MAX_ATTEMPTS_PROVIDER_DOWN : MAX_ATTEMPTS;
  return newAttempts >= most ? "FAILED" : "RETRYING";
}

// Batch-pick row — METADATA ONLY (the body/attachments are fetched per-row in
// the loop; see processOutbox). Keeping the pick light is what stops a queue of
// PDF-bearing invoices from OOM-ing the whole drain.
interface OutboxRow {
  id: string;
  toAddress: string;
  subject: string;
  status: string;
  attempts: number;
  lastAttemptAt: string | null;
  lastError: string | null;
}

/**
 * Once a try may have gone out (no answer, or the server stopped before the row was
 * marked) every later try uses the same key, whatever happens in between, so the
 * provider sends the mail once: the key stands in last_error. While every try was
 * refused, each gets a new one: the provider may have kept the old key, and would
 * then call the mail sent when it is not.
 */
export async function outboxSendKey(row: { id: string; attempts: number; lastError: string | null }): Promise<string> {
  return keyOfNoAnswer(row.lastError) ?? (await mailSendKey(`${row.id}#${row.attempts}`));
}

/** Written on a mail that went out although a file of it could not be read. */
export const SENT_WITHOUT_FILE = "Sent without its file: ";
/** Written in front of the error once a person has dealt with a mail that failed. */
export const HANDLED_BY = "Dealt with by ";

// Parse the stored attachments_json back into either shape: a Storage
// reference (R14) or the legacy inline base64. Bad/legacy values (NULL,
// truncated JSON, wrong shape) degrade to "no attachment" — never fail the
// send over the attachment.
export function parseStoredAttachments(
  raw: string | null,
): StoredAttachment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const list: StoredAttachment[] = [];
    for (const item of parsed) {
      const a = (item ?? {}) as Record<string, unknown>;
      const filename = String(a.filename || "").trim();
      if (!filename) continue;
      const storagePath = String(a.storagePath || "").trim();
      if (storagePath) {
        list.push({
          filename,
          storagePath,
          contentType: String(a.contentType || "application/octet-stream"),
          sizeBytes: Number(a.sizeBytes ?? 0),
        });
        continue;
      }
      const contentBase64 = String(a.contentBase64 || "").trim();
      if (contentBase64) list.push({ filename, contentBase64 });
    }
    return list.length > 0 ? list : undefined;
  } catch {
    return undefined;
  }
}

/** Names of files that were too big to go with the mail. */
export function droppedFiles(raw: string | null): string[] {
  try {
    const list = JSON.parse(raw ?? "[]") as { filename?: unknown; dropped?: unknown }[];
    return Array.isArray(list) ? list.filter((a) => a?.dropped === true).map((a) => String(a.filename)) : [];
  } catch {
    return [];
  }
}

/**
 * Exponential backoff: attempt 0 -> 0s (first try), 1 -> 60s, 2 -> 300s.
 * Fits inside a 5-min cron tick so a transient blip retries the next
 * tick. After 3 tries (about 6 minutes) the mail is FAILED, unless the
 * provider's server was down: then 15 minutes and every 30 after that.
 */
function backoffSecondsForAttempt(attempts: number): number {
  switch (attempts) {
    case 0:
      return 0;
    case 1:
      return 60;
    case 2:
      return 300;
    case 3:
      return 900;
    default:
      return 1800;
  }
}

export interface ProcessOutboxResult {
  picked: number;
  sent: number;
  retrying: number;
  failed: number;
  skippedBackoff: number;
}

export async function processOutbox(
  db: D1Database,
  env: {
    RESEND_API_KEY?: string;
    BREVO_API_KEY?: string;
    RESEND_FROM_EMAIL?: string;
  } & OutboxStorageEnv,
): Promise<ProcessOutboxResult> {
  const result: ProcessOutboxResult = {
    picked: 0,
    sent: 0,
    retrying: 0,
    failed: 0,
    skippedBackoff: 0,
  };

  if (!env.RESEND_API_KEY && !env.BREVO_API_KEY) {
    // No API key configured — log and skip. The endpoint should still
    // return ok so the cron job doesn't keep retrying nothing.
    console.warn("[email-outbox] no email provider configured; skipping drain");
    return result;
  }
  const from =
    env.RESEND_FROM_EMAIL ||
    "Hookka Manufacturing ERP <noreply@hookka.com>";

  // attachments_json may predate this isolate's schema — self-apply the
  // 0161 column before the SELECT names it (no-op after the first call).
  await ensureOutboxMigrations(db);

  // Columns are snake_case in DB (see migration 0081). Aliases pin the
  // result-set keys back to camelCase so OutboxRow stays readable; we can't
  // rely on the global snake→camel transform (transform.column.from in
  // db-pg.ts) because the outbox columns aren't in column-rename-map.json.
  // createdAt is in the rename map but using created_at literally keeps the
  // ORDER BY clause matching the migration's column name 1:1.
  // Reclaim crashed claims: a row stuck at 'SENDING' past the window (its
  // immediate-send isolate died before it could mark the row) becomes
  // pickable again, so an evicted eager push never strands an email.
  const staleThreshold = new Date(Date.now() - STALE_SENDING_MS).toISOString();

  // Lightweight pick — METADATA ONLY. body_html / body_text / attachments_json
  // (the DO/Invoice PDFs ride attachments_json as base64) are fetched PER ROW
  // inside the loop. Pulling all of them for a 25-row batch in ONE result set
  // blew past the Worker's memory/response budget once a batch of PDF-bearing
  // invoices queued up, so .all() THREW → the cron handler 500'd → the ENTIRE
  // queue stranded (nothing sent, nothing even marked failed). 2026-06-24
  // BUG: 50 customer DO/Invoice notices stuck PENDING for 12h+.
  const pickRes = await db
    .prepare(
      `SELECT id,
              to_address      AS "toAddress",
              subject,
              status,
              attempts,
              last_attempt_at AS "lastAttemptAt",
              last_error      AS "lastError"
         FROM outbox_emails
        WHERE status IN ('PENDING','RETRYING')
           OR (status = 'SENDING' AND last_attempt_at < ?)
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .bind(staleThreshold, BATCH_SIZE)
    .all<OutboxRow>();

  const rows = pickRes.results ?? [];
  result.picked = rows.length;

  const nowMs = Date.now();
  for (const row of rows) {
    // Backoff gate: a RETRYING row whose lastAttemptAt is within the
    // backoff window stays pending until the next tick. Don't reset
    // attempts so the count keeps climbing toward MAX_ATTEMPTS.
    if (row.status === "RETRYING" && !outboxRowDue(row, nowMs)) {
      result.skippedBackoff++;
      continue;
    }

    // Atomic claim — flip this row out of the pickable set BEFORE sending so a
    // concurrent drain can't double-send a customer email. The eager
    // post-enqueue push (added so mail goes out in seconds) now races the
    // 5-min cron, and a single batch can fire several pushes at once. Postgres
    // serialises the UPDATEs on the row, so only the winner sees a pickable
    // status → changes=1; everyone else no-ops and skips. The OR clause mirrors
    // the SELECT so a crashed claim is re-grabbable. Same meta.changes race
    // pattern as edit-lock-override.ts / po-cost-cascade.ts. `attempts` must be what
    // was picked: after another drain's try the key in `row` is no longer the right one.
    const claim = await db
      .prepare(
        `UPDATE outbox_emails
            SET status = 'SENDING', last_attempt_at = ?
          WHERE id = ?
            AND attempts = ?
            AND (status IN ('PENDING','RETRYING')
                 OR (status = 'SENDING' AND last_attempt_at < ?))`,
      )
      .bind(new Date().toISOString(), row.id, row.attempts, staleThreshold)
      .run();
    if (
      ((claim as unknown as { meta?: { changes?: number } }).meta?.changes ??
        0) === 0
    ) {
      // Lost the race — another drain owns this row now.
      continue;
    }

    const newAttempts = row.attempts + 1;
    const nowIso = new Date().toISOString();
    const sendKey = await outboxSendKey(row);
    const mayHaveGone = row.status === "SENDING" || keyOfNoAnswer(row.lastError) !== null;

    // Per-row isolation: a single poison row (oversize body, malformed
    // attachment, a transient DB/provider blip) must NEVER throw out of the
    // loop and strand the rest of the batch — that was the 2026-06-24 bug.
    try {
      // Lazy per-row body fetch (see the pick comment above) — ONE row's
      // payload is safely within budget even when it carries a ~MB PDF.
      const full = await db
        .prepare(
          `SELECT body_html       AS "bodyHtml",
                  body_text       AS "bodyText",
                  attachments_json AS "attachmentsJson",
                  payload_json    AS "payloadJson"
             FROM outbox_emails WHERE id = ? LIMIT 1`,
        )
        .bind(row.id)
        .first<{
          bodyHtml: string | null;
          bodyText: string | null;
          attachmentsJson: string | null;
          payloadJson: string | null;
        }>();
      // A Mail Center reply / compose carries its own From / Cc / Bcc /
      // threading headers; a system email uses the defaults.
      const envelope = parseOutboxEnvelope(full?.payloadJson);

      // Storage references are fetched back to bytes here, at send time. A file that
      // cannot be read right now holds the mail back: it is tried again like any other
      // failure, and after the last try it stands as not sent, with the file's name. A
      // file that was too big from the start never comes back: that mail still goes.
      const unreadable: string[] = [];
      const attachments = await resolveStoredAttachments(env, full?.attachmentsJson ?? null, unreadable);
      const tooBig = droppedFiles(full?.attachmentsJson ?? null);
      const waitsFor = unreadable.slice(tooBig.length);

      const answer: SendEmailResult = waitsFor.length
        ? { ok: false, error: `Not sent: its file could not be read (${waitsFor.join(", ")})` }
        : await sendMail(env, envelope?.from ?? from, {
        to: envelope?.to ?? row.toAddress,
        ...(envelope
          ? {
              cc: envelope.cc,
              bcc: envelope.bcc,
              ...(envelope.headers ? { headers: envelope.headers } : {}),
            }
          : {}),
        subject: row.subject,
        sendKey,
        sendKeyUsed: mayHaveGone,
        html: full?.bodyHtml ?? "",
        text: full?.bodyText ?? undefined,
        // Stored attachments ride along to the provider (Resend `attachments`
        // / Brevo `attachment`); rows without a value behave exactly as before.
        attachments,
      });
      // The key stays in the error. In front, not behind: the provider forgets a key (Brevo
      // after 30 minutes), so this mail must not read as "503: ..." and be tried for longer.
      const send: SendEmailResult = !answer.ok && mayHaveGone && keyOfNoAnswer(answer.error) === null
        ? { ok: false, error: `An earlier try may have gone out (key ${sendKey}). This try: ${answer.error ?? "unknown"}` }
        : answer;

      if (send.ok) {
        await db
          .prepare(
            `UPDATE outbox_emails
                SET status = 'SENT', attempts = ?, last_attempt_at = ?, sent_at = ?, last_error = ?
              WHERE id = ?`,
          )
          .bind(newAttempts, nowIso, nowIso, tooBig.length ? `${SENT_WITHOUT_FILE}${tooBig.join(", ")}`.slice(0, 500) : null, row.id)
          .run();
        result.sent++;
        // The thread entry learns the provider id, so Delivered / Bounced can
        // be looked up (lib/mail-delivery-refresh.ts). Best effort.
        if (envelope?.messageRowId && send.id) {
          try {
            await db
              .prepare(
                `UPDATE email_messages SET provider_message_id = COALESCE(provider_message_id, ?) WHERE id = ?`,
              )
              .bind(send.id, envelope.messageRowId)
              .run();
          } catch (e) {
            console.warn("[email-outbox] provider id write-back failed:", e);
          }
        }
        continue;
      }

      if (outboxStatusAfterAttempt(newAttempts, false, send.error ?? null) === "FAILED") {
        await db
          .prepare(
            `UPDATE outbox_emails
                SET status = 'FAILED', attempts = ?, last_attempt_at = ?, last_error = ?
              WHERE id = ?`,
          )
          .bind(newAttempts, nowIso, send.error ?? "unknown", row.id)
          .run();
        result.failed++;
      } else {
        await db
          .prepare(
            `UPDATE outbox_emails
                SET status = 'RETRYING', attempts = ?, last_attempt_at = ?, last_error = ?
              WHERE id = ?`,
          )
          .bind(newAttempts, nowIso, send.error ?? "unknown", row.id)
          .run();
        result.retrying++;
      }
    } catch (rowErr) {
      // The poison-row guard. Record the real reason on the row (visible in the
      // Mail Center "Auto-sent" view) and keep draining the rest of the batch.
      // It may have gone out before this failed: the next try keeps the key.
      const msg = `${(rowErr instanceof Error ? rowErr.message : String(rowErr)).slice(0, 400)} (key ${sendKey})`;
      console.error("[email-outbox] row", row.id, "failed:", msg);
      try {
        const terminal = newAttempts >= MAX_ATTEMPTS;
        await db
          .prepare(
            `UPDATE outbox_emails
                SET status = ?, attempts = ?, last_attempt_at = ?, last_error = ?
              WHERE id = ?`,
          )
          .bind(
            terminal ? "FAILED" : "RETRYING",
            newAttempts,
            nowIso,
            msg.slice(0, 500),
            row.id,
          )
          .run();
        if (terminal) result.failed++;
        else result.retrying++;
      } catch (bookErr) {
        // Even the bookkeeping write failed — the stale-SENDING reclaim picks
        // this row up next tick. Log and carry on; never strand the batch.
        console.error(
          "[email-outbox] row",
          row.id,
          "status write also failed:",
          bookErr instanceof Error ? bookErr.message : String(bookErr),
        );
      }
    }
  }

  return result;
}
