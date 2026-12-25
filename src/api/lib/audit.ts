// ---------------------------------------------------------------------------
// audit.ts — Phase 3 P3.4 unified audit emit.
//
// Writes one row to audit_events (created by 0046_audit_events.sql) per
// sensitive mutation. Snapshot semantics per the migration:
//   create  → before=null,    after=row JSON
//   update  → before=row JSON, after=row JSON
//   delete  → before=row JSON, after=null
//   action  → before=null,    after=null
//
// Actor (userId / role) is snapshotted at write time from the Hono context
// (auth-middleware stamps userId / userRole). User name is fetched once
// best-effort — failure to look it up is silently ignored so a flaky users
// table never blocks a business mutation.
//
// Failure model: errors are CAUGHT and logged via console.warn, NOT thrown.
// Missing audit rows are recoverable via re-deriving from domain tables;
// blocking a real mutation because audit failed is unrecoverable.
//
// Usage in a Hono route:
//   import { emitAudit } from "../lib/audit";
//   await emitAudit(c, {
//     resource: "sales-orders",
//     resourceId: id,
//     action: "create",
//     after: rowToSO(created, items),
//   });
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { emitCounter } from "./observability";
import { changedFields } from "./audit-diff";
import { tryGetOrgId } from "./tenant";
import { deadLetterAudit, type FailedAudit } from "./audit-dead-letter";

export type AuditAction =
  | "create"
  | "update"
  | "delete"
  | "confirm"
  | "cancel"
  | "post"
  | "void"
  | "approve"
  | "reject"
  | "submit"
  | "scan"
  | "login"
  | "logout"
  | "role-change"
  | string; // open-ended for module-specific actions

/** A write that came in through the AI connector: an MCP token (mcpTokenId), or the person's in-app Approve of one (mcpApprovedWrite) — both set by auth-middleware.ts. */
export function viaConnector(c: { get?: unknown }): boolean {
  try {
    const get = (c as { get: (k: string) => unknown }).get.bind(c);
    return !!get("mcpTokenId") || get("mcpApprovedWrite") === true;
  } catch {
    return false;
  }
}

export type AuditSource = "ui" | "api" | "scan" | "admin" | "cron" | "system" | "ai-connector";

export interface AuditEvent {
  resource: string;     // "sales-orders" | "invoices" | "job-cards" | ...
  resourceId: string;   // the row PK
  action: AuditAction;
  before?: unknown;     // pre-state snapshot (null for create/action)
  after?: unknown;      // post-state snapshot (null for delete/action)
  source?: AuditSource; // default 'ui'
}

/**
 * An "update" keeps the changed fields only, old -> new (owner 2026-12-13
 * audit trail): two full snapshots become `{field: old}` / `{field: new}`.
 * Every other action is stored as given.
 */
export function storedSnapshots(event: AuditEvent): { before: unknown; after: unknown } {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (event.action === "update" && isObj(event.before) && isObj(event.after)) {
    return changedFields(event.before, event.after);
  }
  return { before: event.before, after: event.after };
}

/**
 * Build the prepared INSERT statement for one audit_events row WITHOUT
 * executing it. The caller appends the returned statement to its own
 * `db.batch([...])` so the audit row lands in the SAME transaction as
 * the underlying business mutation.
 *
 * Sprint 3 hardening: previously emitAudit ran AFTER the business batch,
 * with a try/catch that swallowed failures. That is wrong for two reasons:
 *   1. If the business batch commits but the audit insert fails, we have
 *      a mutation with no audit trail — recoverable via re-derivation but
 *      noisy at scale.
 *   2. The wider race window between mutation-commit and audit-commit
 *      means a request can be killed mid-flight and leave the journal
 *      half-written.
 * Folding the audit insert into the same transaction makes both writes
 * atomic — either the row changes AND the audit row exists, or neither.
 *
 * Returns null when the actor lookup or any other prep step fails — the
 * legacy behaviour of "never block the mutation" is preserved by the
 * caller checking for null and skipping the audit append.
 *
 * Note: the "best-effort displayName lookup" is deliberately dropped from
 * the inline path — fetching a user before computing the statement would
 * itself add a round-trip latency tax. The displayName backfill happens
 * inside the same transaction by querying users with a sub-SELECT.
 */
export async function buildAuditStatement(
  c: Context<Env>,
  event: AuditEvent,
  // Optional SQL condition: the row is written only when it holds at insert
  // time (e.g. a guarded UPDATE earlier in the same batch really applied).
  onlyIf?: { sql: string; binds: unknown[] },
): Promise<D1PreparedStatement | null> {
  try {
    const get = (c as unknown as { get: (k: string) => string | undefined }).get;
    // Staging "view as" (never PR into main): the journal keeps the real account.
    const actorUserId = get.call(c, "stagingRealUserId") ?? get.call(c, "userId") ?? null;
    const actorRole = get.call(c, "stagingRealRole") ?? get.call(c, "userRole") ?? null;

    const ip =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      null;
    const ua = (c.req.header("user-agent") ?? "").slice(0, 256) || null;

    const id = `aud-${crypto.randomUUID().slice(0, 12)}`;
    const snap = storedSnapshots(event);
    const beforeJson = snap.before == null ? null : JSON.stringify(snap.before);
    const afterJson = snap.after == null ? null : JSON.stringify(snap.after);
    const source: AuditSource = event.source ?? (viaConnector(c) ? "ai-connector" : "ui");

    // Sub-SELECT against users for the snapshot of actor displayName. If
    // the lookup misses (deleted user, race) we fall back to NULL — the
    // journal still renders as "[deleted user]" downstream.
    const stmt = c.var.DB
      .prepare(
        `INSERT INTO audit_events (
           id, actorUserId, actorUserName, actorRole,
           resource, resourceId, action,
           beforeJson, afterJson, source, ipAddress, userAgent
         ) ${onlyIf ? "SELECT" : "VALUES ("}
           ?, ?,
           (SELECT displayName FROM users WHERE id = ? LIMIT 1),
           ?, ?, ?, ?, ?, ?, ?, ?, ?
         ${onlyIf ? `WHERE ${onlyIf.sql}` : ")"}`,
      )
      .bind(
        id,
        actorUserId,
        actorUserId,
        actorRole,
        event.resource,
        event.resourceId,
        event.action,
        beforeJson,
        afterJson,
        source,
        ip,
        ua,
        ...(onlyIf?.binds ?? []),
      );
    return stmt as unknown as D1PreparedStatement;
  } catch (e) {
    console.warn(
      `[audit] failed to BUILD statement resource=${event.resource} id=${event.resourceId} action=${event.action}:`,
      e,
    );
    return null;
  }
}

/**
 * Emit one audit_events row.  Fire-and-forget per-route — failures are
 * caught and logged but never thrown.
 *
 * This is the legacy entry point used where the mutation does NOT have a
 * batch to share. New code should prefer `buildAuditStatement` and append
 * the result to its own `db.batch([...])`.
 */
export async function emitAudit(
  c: Context<Env>,
  event: AuditEvent,
): Promise<void> {
  await emitAudits(c, [event]);
}

/** Up to 5,461 events: 12 parameters each, and Postgres allows 65,534. */
export async function emitAudits(
  c: Context<Env>,
  events: AuditEvent[],
): Promise<void> {
  if (events.length === 0) return;
  let rows: { event: AuditEvent; values: (string | null)[] }[] = [];
  try {
    const get = (c as unknown as { get: (k: string) => string | undefined }).get;
    // Staging "view as" (never PR into main): the journal keeps the real account.
    const actorUserId = get.call(c, "stagingRealUserId") ?? get.call(c, "userId") ?? null;
    const actorRole = get.call(c, "stagingRealRole") ?? get.call(c, "userRole") ?? null;

    // Best-effort displayName lookup. We snapshot it so the journal still
    // renders if the user is later deleted.
    let actorUserName: string | null = null;
    if (actorUserId) {
      try {
        const u = await c.var.DB
          .prepare("SELECT displayName FROM users WHERE id = ? LIMIT 1")
          .bind(actorUserId)
          .first<{ displayName: string | null }>();
        actorUserName = u?.displayName ?? null;
      } catch {
        /* lookup failure is non-fatal */
      }
    }

    // IP + UA from request headers.  Cloudflare populates cf-connecting-ip
    // for the real client; fall back to x-forwarded-for chain.
    const ip =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ??
      null;
    const ua = (c.req.header("user-agent") ?? "").slice(0, 256) || null;

    rows = events.map((event) => {
      const snap = storedSnapshots(event);
      const source: AuditSource = event.source ?? (viaConnector(c) ? "ai-connector" : "ui");
      return {
        event,
        values: [
          `aud-${crypto.randomUUID().slice(0, 12)}`,
          actorUserId,
          actorUserName,
          actorRole,
          event.resource,
          event.resourceId,
          event.action,
          snap.before == null ? null : JSON.stringify(snap.before),
          snap.after == null ? null : JSON.stringify(snap.after),
          source,
          ip,
          ua,
        ],
      };
    });
    try {
      await insertAuditRows(c, rows);
    } catch (e) {
      if (rows.length === 1) throw e;
      for (const row of rows) {
        try {
          await insertAuditRows(c, [row]);
        } catch (rowErr) {
          await keepForReplay(c, row, rowErr);
        }
      }
    }
  } catch (e) {
    // NEVER throw — audit failure must not block the underlying mutation.
    if (rows.length > 0) {
      for (const row of rows) await keepForReplay(c, row, e);
    } else {
      for (const event of events) warnNotEmitted(event, e);
    }
  }
}

async function insertAuditRows(
  c: Context<Env>,
  rows: { event: AuditEvent; values: (string | null)[] }[],
): Promise<void> {
  await c.var.DB
    .prepare(
      `INSERT INTO audit_events (
         id, actorUserId, actorUserName, actorRole,
         resource, resourceId, action,
         beforeJson, afterJson, source, ipAddress, userAgent
       ) VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}`,
    )
    .bind(...rows.flatMap((r) => r.values))
    .run();
  for (const { event } of rows) recordAuditCreatedMetric(c, event);
}

function warnNotEmitted(event: AuditEvent, e: unknown): void {
  console.warn(
    `[audit] failed to emit resource=${event.resource} id=${event.resourceId} action=${event.action}:`,
    e,
  );
}

/**
 * A row the INSERT refused: warn, count the failure, and keep the row for
 * replay (the dead letter of PR 1904). Never throws — the replay queue is
 * itself best-effort.
 */
async function keepForReplay(
  c: Context<Env>,
  row: { event: AuditEvent; values: (string | null)[] },
  e: unknown,
): Promise<void> {
  warnNotEmitted(row.event, e);
  emitCounter(c as unknown as Context, "audit_events.failed", {
    resource: row.event.resource,
    action: String(row.event.action),
  });
  try {
    const v = row.values;
    const failed: FailedAudit = {
      id: v[0] as string,
      actorUserId: v[1],
      actorUserName: v[2],
      actorRole: v[3],
      resource: v[4] as string,
      resourceId: v[5] as string,
      action: v[6] as string,
      beforeJson: v[7],
      afterJson: v[8],
      source: (v[9] ?? "ui") as AuditSource,
      ipAddress: v[10],
      userAgent: v[11],
      orgId: tryGetOrgId(c) ?? "hookka",
      ts: new Date().toISOString(),
    };
    await deadLetterAudit(c.var.DB, failed, e);
  } catch {
    /* keeping the row failed too — the warn above is all that remains */
  }
}

/**
 * Helper: emit a "create"-class metric counter for an audit event after
 * the parent batch commits successfully. Use after a batch that included
 * a buildAuditStatement() result so the dashboard counters mirror the
 * old emitAudit() behaviour. Failures are swallowed.
 */
export function recordAuditCreatedMetric(
  c: Context<Env>,
  event: Pick<AuditEvent, "resource" | "action">,
): void {
  try {
    emitCounter(c as unknown as Context, "audit_events.created", {
      resource: event.resource,
      action: String(event.action),
    });
  } catch {
    /* metrics failures are silent */
  }
}
