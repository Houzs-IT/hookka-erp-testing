// An audit_events row that could not be written, kept in audit_dlq for audit-replay.ts. Never throws.
export type FailedAudit = {
  id: string; actorUserId: string | null; actorUserName: string | null; actorRole: string | null;
  resource: string; resourceId: string; action: string; beforeJson: string | null; afterJson: string | null;
  source: string; ipAddress: string | null; userAgent: string | null; orgId: string; ts: string;
};

export async function deadLetterAudit(db: D1Database, row: FailedAudit, error: unknown): Promise<boolean> {
  try {
    await db
      .prepare(`INSERT INTO audit_dlq (id, original_payload, error_message, error_kind, attempted_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(
        `dlq_${crypto.randomUUID().slice(0, 12)}`,
        JSON.stringify(row),
        (error instanceof Error ? error.message : String(error)).slice(0, 1024),
        "audit_events.insert_failed",
        row.ts,
      )
      .run();
    return true;
  } catch (e) {
    console.error("[audit] could not keep the failed record either:", row.resource, row.resourceId, row.action, e);
    return false;
  }
}
