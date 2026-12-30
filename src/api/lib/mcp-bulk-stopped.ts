// ---------------------------------------------------------------------------
// An approved bulk change that stopped part way (the page was closed, the
// connection broke) said so only on the Approvals list. On 23 December a rename
// of 17 products did 5 and nobody knew. The five-minute job tells the person who
// asked for it, once: the notice's id is made from the change's id.
// ---------------------------------------------------------------------------
import type { ChangePayload } from "./mcp-change";
import { bulkProgress, bulkResultsFor, bulkRunState, BULK_STALL_MS } from "./mcp-bulk";
import { DEFAULT_ORG_ID } from "./tenant";

/** Older ones were seen, or left, on purpose. */
const LOOK_BACK_MS = 24 * 60 * 60_000;

type Row = Record<string, unknown>;
const text = (v: unknown): string => (v == null ? "" : String(v));

export async function tellStoppedBulks(db: D1Database, now = Date.now()): Promise<number> {
  const res = await db
    .prepare(
      `SELECT a.id AS id, a.user_id AS person, a.used_at AS used, a.payload_json AS payload, u.orgId AS org
         FROM mcp_pending_actions a JOIN users u ON u.id = a.user_id
        WHERE a.used_at > ? AND a.used_at < ? AND a.result_status IS NULL
          AND a.payload_json LIKE '%"bulkRows":[{%'
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.id = 'aihalf-' || a.id)`,
    )
    .bind(new Date(now - LOOK_BACK_MS).toISOString(), new Date(now - BULK_STALL_MS).toISOString())
    .all<Row>();
  const told = await Promise.all((res.results ?? []).map((r) => tellOne(db, r, now)));
  return told.filter(Boolean).length;
}

async function tellOne(db: D1Database, r: Row, now: number): Promise<boolean> {
  const id = text(r.id);
  const person = text(r.person);
  const change = JSON.parse(text(r.payload)) as Partial<ChangePayload>;
  const total = change.bulkRows?.length ?? 0;
  const rows = (await bulkResultsFor(db, person, [id]))[id] ?? [];
  const left = bulkProgress(total, rows).notRun.length;
  if (!left || bulkRunState(text(r.used), rows, now) !== "interrupted") return false;
  await db
    .prepare(
      `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
       VALUES (?, 'SYSTEM', ?, ?, 'WARNING', 0, '/settings/ai-connector#ai-approvals', ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      `aihalf-${id}`,
      "Your AI change stopped part way",
      `${total - left} of ${total} rows were done, ${left} not yet. Open the approval and press Continue. ${change.title ?? ""}`.trim().slice(0, 300),
      new Date(now).toISOString(),
      text(r.org) || DEFAULT_ORG_ID,
      person,
    )
    .run();
  return true;
}
