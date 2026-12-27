// ---------------------------------------------------------------------------
// mcp-people-lists.ts — Settings › AI Connector › Connect, for several people
// or apps at once (owner 27 Dec 2026): decide access requests, remove access,
// disconnect apps. Each does what the one-by-one route does.
//
// All or none: everything of one call, its audit rows included, is ONE
// transaction. A row that is unknown, or was decided by somebody else in
// between, undoes the whole call.
// ---------------------------------------------------------------------------
import type { AuditEvent } from "./audit";
import { freshReads } from "./db-reads";
import { ensureMcpTables } from "./mcp-store";

type Db = D1Database;
type Row = Record<string, unknown>;
export type AuditStatement = (e: AuditEvent) => Promise<D1PreparedStatement | null>;
type Refused = { ok: false; status: 400 | 404 | 409; error: string };

export const LIST_LIMIT = 200;

/** The ids of one call: 1 to 200, the same one counted once. */
export function idList(raw: unknown, what: string): { ok: true; ids: string[] } | Refused {
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((x) => typeof x === "string" && x !== "")) return { ok: false, status: 400, error: `Tick at least one ${what}.` };
  if (raw.length > LIST_LIMIT) return { ok: false, status: 400, error: `At most ${LIST_LIMIT} in one go. Nothing was changed.` };
  return { ok: true, ids: [...new Set(raw as string[])] };
}

const marks = (ids: readonly unknown[]): string => ids.map(() => "?").join(",");
const userOf = (r: Row): string => String(r.user_id ?? r.userId ?? "");

async function withAudits(stmts: D1PreparedStatement[], audit: AuditStatement, events: AuditEvent[]): Promise<D1PreparedStatement[]> {
  for (const e of events) {
    const a = await audit(e);
    if (a) stmts.push(a);
  }
  return stmts;
}

/** Approve (which gives access) or reject several requests. Answers whose they were. */
export async function decideRequests(db: Db, ids: string[], decision: "approve" | "reject", by: string, audit: AuditStatement): Promise<{ ok: true; userIds: string[] } | Refused> {
  await ensureMcpTables(db);
  const gone: Refused = { ok: false, status: 409, error: "One of these requests was already decided. Nothing was changed; open the page again." };
  const waiting = async (): Promise<Row[]> =>
    (await freshReads(db).prepare(`SELECT id, user_id FROM mcp_access_requests WHERE id IN (${marks(ids)}) AND status = 'PENDING'`).bind(...ids).all<Row>()).results ?? [];
  const rows = await waiting();
  if (rows.length !== ids.length) return gone;
  const at = new Date().toISOString();
  const status = decision === "approve" ? "APPROVED" : "REJECTED";
  const stmts = [
    db.prepare(`UPDATE mcp_access_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id IN (${marks(ids)}) AND status = 'PENDING'`).bind(status, by, at, ...ids),
    // Somebody else decided one a moment ago: the division by zero undoes the whole call.
    db.prepare(`SELECT 1 / CASE WHEN COUNT(*) = ${ids.length} THEN 1 ELSE 0 END AS all_ours FROM mcp_access_requests WHERE id IN (${marks(ids)}) AND status = ? AND decided_by = ? AND decided_at = ?`).bind(...ids, status, by, at),
  ];
  const userIds = [...new Set(rows.map(userOf))];
  if (decision === "approve") {
    stmts.push(
      db
        .prepare(
          `INSERT INTO mcp_access (user_id, approved_by, approved_at) VALUES ${userIds.map(() => "(?, ?, ?)").join(", ")}
           ON CONFLICT (user_id) DO UPDATE SET approved_by = excluded.approved_by, approved_at = excluded.approved_at`,
        )
        .bind(...userIds.flatMap((u) => [u, by, at])),
    );
  }
  await withAudits(stmts, audit, rows.map((r) => ({ resource: "ai-connector", resourceId: userOf(r), action: "update", after: { request: String(r.id), decision } })));
  try {
    await db.batch(stmts);
  } catch (e) {
    if ((await waiting()).length !== ids.length) return gone;
    throw e;
  }
  return { ok: true, userIds };
}

/** Take access away from several people: their apps are signed out too, as with Remove on one. */
export async function removeAccess(db: Db, userIds: string[], audit: AuditStatement): Promise<{ ok: true; removed: number } | Refused> {
  await ensureMcpTables(db);
  const read = freshReads(db);
  const [users, allowed, apps] = await Promise.all([
    read.prepare(`SELECT id AS user_id FROM users WHERE id IN (${marks(userIds)})`).bind(...userIds).all<Row>(),
    read.prepare(`SELECT user_id FROM mcp_access WHERE user_id IN (${marks(userIds)})`).bind(...userIds).all<Row>(),
    read.prepare(`SELECT user_id, COUNT(*) AS n FROM mcp_tokens WHERE user_id IN (${marks(userIds)}) AND revoked_at IS NULL GROUP BY user_id`).bind(...userIds).all<Row>(),
  ]);
  const signedOut = new Map((apps.results ?? []).map((r) => [userOf(r), Number(r.n) || 0]));
  const known = new Set([...(users.results ?? []), ...(allowed.results ?? [])].map(userOf));
  if (!userIds.every((u) => known.has(u))) return { ok: false, status: 404, error: "One of these people is not known. Nothing was changed; open the page again." };
  await db.batch(
    await withAudits(
      [
        db.prepare(`DELETE FROM mcp_access WHERE user_id IN (${marks(userIds)})`).bind(...userIds),
        db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE user_id IN (${marks(userIds)}) AND revoked_at IS NULL`).bind(new Date().toISOString(), ...userIds),
      ],
      audit,
      userIds.map((u) => ({ resource: "ai-connector", resourceId: u, action: "delete", after: { access: false, revoked: signedOut.get(u) ?? 0 } })),
    ),
  );
  return { ok: true, removed: userIds.length };
}

/** Sign several apps out. `owner`: only that person's own apps; one of somebody else refuses the whole call. */
export async function disconnectApps(db: Db, tokenIds: string[], audit: AuditStatement, owner?: string): Promise<{ ok: true; revoked: number } | Refused> {
  await ensureMcpTables(db);
  const rows =
    (await freshReads(db).prepare(`SELECT id, user_id, revoked_at FROM mcp_tokens WHERE id IN (${marks(tokenIds)})`).bind(...tokenIds).all<Row>()).results ?? [];
  if (rows.length !== tokenIds.length || (owner !== undefined && rows.some((r) => userOf(r) !== owner))) {
    return { ok: false, status: 404, error: "One of these apps is not known. Nothing was changed; open the page again." };
  }
  // One that signed out meanwhile is already what was asked for.
  const live = rows.filter((r) => !(r.revoked_at ?? r.revokedAt)).map((r) => String(r.id));
  if (live.length) {
    await db.batch(
      await withAudits(
        [db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE id IN (${marks(live)}) AND revoked_at IS NULL`).bind(new Date().toISOString(), ...live)],
        audit,
        live.map((id) => ({ resource: "ai-connector", resourceId: id, action: "delete", after: owner === undefined ? { disconnected: 1 } : { disconnectedBy: "self" } })),
      ),
    );
  }
  return { ok: true, revoked: live.length };
}
