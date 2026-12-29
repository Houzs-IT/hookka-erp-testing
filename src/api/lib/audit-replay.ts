// ---------------------------------------------------------------------------
// Phase 2 / P2 follow-up — audit_dlq replay sweeper.
//
// Sprint 2 task 6 created the audit_dlq table (migrations-postgres/0080) and
// wired production-orders.ts to dead-letter failed job_card_events batches
// into it. Without a replay path, those rows accumulate forever and the
// audit log silently stays incomplete.
//
// This module provides `replayAuditDlq(c, limit)`:
//   1. SELECT pending rows (replayed_at IS NULL, fewer than MAX_ATTEMPTS tries),
//      least tried first, then oldest, LIMIT n.
//   2. For each row, dispatch on `error_kind` to the statements that write it:
//        - "job_card_events.batch_failed" -> job_card_events rows
//          (one per JobCardEventInput in the original_payload array).
//        - "audit_events.insert_failed"   -> one audit_events row
//          (the payload is a single record matching the audit.ts shape).
//        - anything else                  -> fails, so a human can look.
//   3. Those statements and replayed_at go in ONE batch.
//   4. On failure, attempts + 1; at MAX_ATTEMPTS the row is left for a person.
//      No row is ever deleted.
//
// Returns counters so the cron endpoint can echo them back for monitoring.
//
// Pure of Hono context — takes a D1Database handle directly so it can also
// be invoked from tests / scripts. The route handler in worker.ts wraps
// this with the CRON_SECRET gate.
// ---------------------------------------------------------------------------

import type { JobCardEventInput } from "./job-card-events";
import { buildJobCardEventStatement } from "./job-card-events";
import { memoizeSelfApply, runSelfApply } from "./self-apply";

// 20, not 10: until 30 December 2026 every try failed on the live database, whatever the row.
export const MAX_ATTEMPTS = 20;
const DLQ_DDL = [
  // Same columns as migrations-postgres/0080; every writer sends attempted_at.
  `CREATE TABLE IF NOT EXISTS audit_dlq (id TEXT PRIMARY KEY, original_payload TEXT NOT NULL, error_message TEXT NOT NULL DEFAULT '', error_kind TEXT NOT NULL DEFAULT 'unknown', attempted_at TEXT NOT NULL, replayed_at TEXT)`,
  `ALTER TABLE audit_dlq ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`,
];

let dlqReady: Promise<void> | null = null;
export function ensureAuditDlq(db: D1Database): Promise<void> {
  return memoizeSelfApply(
    () => dlqReady,
    (p) => { dlqReady = p; },
    () => runSelfApply(db, "audit-dlq", DLQ_DDL),
  );
}

export type AuditReplayResult = {
  /** Rows seen as pending in this batch (≤ limit). */
  pending: number;
  /** Rows successfully replayed and marked replayed_at = now(). */
  replayed: number;
  /** Rows whose replay attempt threw — left pending for the next tick. */
  failed: number;
  /** Given up after MAX_ATTEMPTS tries, needs a person. */
  parkedCount: number;
};

/** One word per column: the driver gives snake_case names back in camelCase. */
const DLQ_COLUMNS = "id, original_payload AS payload, error_message AS error, error_kind AS kind, attempted_at AS at, attempts";
type DlqRow = { id: string; payload: string; error: string; kind: string; at: string; attempts: number | string };

/**
 * Drain up to `limit` pending audit_dlq rows.
 *
 * Caller is responsible for auth (this is invoked from the CRON_SECRET-gated
 * /api/internal/replay-audit-dlq endpoint). Idempotent: replayed rows are
 * marked replayed_at and the partial-unique index on (replayed_at IS NULL)
 * means re-running the sweeper before another failure won't re-process
 * already-recovered events.
 */
export async function replayAuditDlq(
  db: D1Database,
  limit = 100,
): Promise<AuditReplayResult> {
  // Defensive cap — even if a caller passes a huge number, we don't want
  // to chew through unbounded rows in a single Workers invocation.
  const safeLimit = Math.max(1, Math.min(limit, 500));
  await ensureAuditDlq(db);

  const pendingRes = await db
    .prepare(
      `SELECT ${DLQ_COLUMNS}
         FROM audit_dlq
        WHERE replayed_at IS NULL AND attempts < ?
        ORDER BY attempts ASC, attempted_at ASC
        LIMIT ?`,
    )
    .bind(MAX_ATTEMPTS, safeLimit)
    .all<DlqRow>();

  const rows = pendingRes.results ?? [];
  let replayed = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const stmts = statementsFor(db, row);
      // One transaction: the record and its "done" mark land together, so a break cannot write it twice.
      await db.batch([
        ...stmts,
        db.prepare("UPDATE audit_dlq SET replayed_at = ? WHERE id = ?").bind(new Date().toISOString(), row.id),
      ]);
      replayed += 1;
    } catch (err) {
      failed += 1;
      // Leave replayed_at NULL — a later tick picks this row up again.
      await db.prepare("UPDATE audit_dlq SET attempts = attempts + 1 WHERE id = ?").bind(row.id).run().catch(() => {});
      // Loud log so wrangler tail surfaces the unhealthy row + reason.
      console.warn(
        `[audit-replay] row ${row.id} (kind=${row.kind}) replay failed:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const parked = await db
    .prepare("SELECT COUNT(*) AS n FROM audit_dlq WHERE replayed_at IS NULL AND attempts >= ?")
    .bind(MAX_ATTEMPTS)
    .first<{ n: number | string }>();

  return { pending: rows.length, replayed, failed, parkedCount: Number(parked?.n ?? 0) };
}

/** The rows no longer retried, newest first: System Health only counts them, somebody has to read them. */
export async function givenUpRecords(db: D1Database) {
  await ensureAuditDlq(db);
  const { results } = await db
    .prepare(
      `SELECT ${DLQ_COLUMNS}
         FROM audit_dlq WHERE replayed_at IS NULL AND attempts >= ?
        ORDER BY attempted_at DESC LIMIT 100`,
    )
    .bind(MAX_ATTEMPTS)
    .all<DlqRow>();
  return (results ?? []).map((r) => ({
    id: r.id,
    at: r.at,
    kind: r.kind,
    error: r.error,
    attempts: Number(r.attempts),
    size: r.payload.length,
    contents: r.payload.slice(0, 2000),
  }));
}

/**
 * The statements that write one DLQ row back to its original target. Throws
 * on a row it cannot read; the caller catches and counts.
 *
 * Kept narrow on purpose: every supported error_kind is enumerated here,
 * so a typo'd kind in some future writer fails LOUDLY rather than silently
 * accumulating rows the sweeper doesn't know how to handle.
 */
function statementsFor(db: D1Database, row: DlqRow): D1PreparedStatement[] {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch (e) {
    throw new Error(
      `audit_dlq row ${row.id}: original_payload is not valid JSON (${e instanceof Error ? e.message : String(e)})`,
    );
  }

  switch (row.kind) {
    case "job_card_events.batch_failed":
      return jobCardEventStatements(db, row, payload);
    case "audit_events.insert_failed":
      return [auditEventStatement(db, row, payload)];
    default:
      throw new Error(
        `audit_dlq row ${row.id}: unknown error_kind "${row.kind}" — sweeper does not know how to replay this`,
      );
  }
}

/**
 * A job_card_events batch. The original payload is a JSON-stringified array of
 * JobCardEventInput rows (see recordJobCardEvents in job-card-events.ts). An
 * event without its own time keeps the time of the failed write.
 */
function jobCardEventStatements(
  db: D1Database,
  row: DlqRow,
  payload: unknown,
): D1PreparedStatement[] {
  if (!Array.isArray(payload)) {
    throw new Error(
      "job_card_events.batch_failed payload must be an array of events",
    );
  }
  // An empty array gives no statements and is simply marked done.
  return (payload as JobCardEventInput[]).map((evt) =>
    buildJobCardEventStatement(db, { ...evt, ts: evt.ts ?? row.at }),
  );
}

/** audit_events.ts is TEXT filled by CURRENT_TIMESTAMP and sorted as text: write the same shape. */
const dbTime = (v: unknown): string => String(v ?? new Date().toISOString()).replace("T", " ").replace("Z", "+00");

/**
 * One audit_events row. The payload shape mirrors the bind() args in
 * src/api/lib/audit.ts emitAudit().
 */
function auditEventStatement(
  db: D1Database,
  row: DlqRow,
  payload: unknown,
): D1PreparedStatement {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(
      "audit_events.insert_failed payload must be a single object",
    );
  }
  const p = payload as Record<string, unknown>;
  const required = ["id", "resource", "action"];
  for (const k of required) {
    if (!(k in p)) {
      throw new Error(
        `audit_events.insert_failed payload missing required field "${k}"`,
      );
    }
  }
  return db
    .prepare(
      `INSERT INTO audit_events (
         id, actorUserId, actorUserName, actorRole,
         resource, resourceId, action,
         beforeJson, afterJson, source, ipAddress, userAgent, ts, orgId
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      p.id ?? null,
      p.actorUserId ?? null,
      p.actorUserName ?? null,
      p.actorRole ?? null,
      p.resource ?? null,
      p.resourceId ?? null,
      p.action ?? null,
      p.beforeJson ?? null,
      p.afterJson ?? null,
      p.source ?? null,
      p.ipAddress ?? null,
      p.userAgent ?? null,
      dbTime(p.ts ?? row.at),
      p.orgId ?? "hookka",
    );
}
