// ---------------------------------------------------------------------------
// D1-backed notifications route.
//
// Mirrors the old src/api/routes/notifications.ts response shape: a plain
// JSON array (not wrapped in {success,data}) so the existing UI code that
// iterates the response doesn't break.
//
// Visibility rule (the ONE definition — both handlers use it):
//   a row is visible to a request iff it is in the caller's org AND it is
//   addressed to the caller (userId = the authenticated user). Every writer
//   names a user; company-wide news is the announcements feature, which does
//   not go through this table. A row with no user is shown to nobody.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { withOrgScope } from "../lib/tenant";
import { memoizeSelfApply, runSelfApply, selfApplyForRead } from "../lib/self-apply";
import { freshReads } from "../lib/db-reads";
import { ensureNotificationsUserColumn } from "./it-support";

const app = new Hono<Env>();

function currentUserId(c: { get: (k: string) => unknown }): string | null {
  const v = (c as unknown as { get: (k: string) => string | undefined }).get(
    "userId",
  );
  return typeof v === "string" && v.length > 0 ? (v as string) : null;
}

/**
 * The per-user half of the visibility rule, as a SQL fragment + its binds.
 * With no resolved user the caller sees nothing.
 */
function userScope(userId: string | null): { sql: string; binds: string[] } {
  return userId ? { sql: "userId = ?", binds: [userId] } : { sql: "1 = 0", binds: [] };
}

// The count and the newest-50 list both read one person's rows; nothing is ever deleted, so they need the index.
let inboxIndex: Promise<void> | null = null;
const ensureInboxIndex = (db: Parameters<typeof ensureNotificationsUserColumn>[0]) =>
  memoizeSelfApply(
    () => inboxIndex,
    (p) => { inboxIndex = p; },
    async () => {
      await ensureNotificationsUserColumn(db);
      await runSelfApply(db, "notifications.inbox_index", [
        "CREATE INDEX IF NOT EXISTS idx_notifications_inbox ON notifications (org_id, user_id, is_read, created_at DESC)",
      ]);
    },
  );

export type UnreadCounts = { total: number; critical: number; warning: number; info: number; latest: string };

/** The caller's unread rows, counted in the database. `latest` (newest unread createdAt) tells the bell to re-read. */
export async function unreadCounts(c: Context<Env>): Promise<UnreadCounts> {
  await selfApplyForRead("notifications", () => ensureInboxIndex(c.var.DB));
  const user = userScope(currentUserId(c));
  const { whereSql, params } = withOrgScope(c, "notifications", `${user.sql} AND isRead = 0`);
  // Fresh: the badge is re-read straight after a mark-read.
  const row = await freshReads(c.var.DB)
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical,
              SUM(CASE WHEN severity = 'WARNING' THEN 1 ELSE 0 END) AS warning,
              SUM(CASE WHEN severity = 'INFO' THEN 1 ELSE 0 END) AS info,
              MAX(created_at) AS latest
         FROM notifications ${whereSql}`,
    )
    .bind(...params, ...user.binds)
    .first<Record<string, unknown>>();
  return {
    total: Number(row?.total) || 0,
    critical: Number(row?.critical) || 0,
    warning: Number(row?.warning) || 0,
    info: Number(row?.info) || 0,
    latest: String(row?.latest ?? ""),
  };
}

type NotificationRow = {
  id: string;
  type: string;
  title: string;
  message: string | null;
  severity: string;
  // Stored as an integer in the SQLite schema, but a Postgres column typed
  // BOOLEAN comes back as `true`/`false`. Read both — a strict `=== 1` here
  // reports EVERY row unread on a boolean column, which is what keeps the
  // top-bar bell permanently lit while meaning nothing.
  isRead: number | boolean | string | null;
  link: string | null;
  createdAt: string;
};

function rowToNotification(r: NotificationRow) {
  return {
    id: r.id,
    type: r.type,
    title: r.title,
    message: r.message ?? "",
    severity: r.severity,
    isRead: r.isRead === 1 || r.isRead === true || r.isRead === "1" || r.isRead === "t",
    link: r.link ?? undefined,
    createdAt: r.createdAt,
  };
}

/** The most a request without a usable `limit` gets; only an explicit `limit=all` reads everything. */
export const UNPAGED_MAX = 500;

// GET /api/notifications?type=...&isRead=true&limit=50|all
// No `limit` = a plain array of the newest rows, as tabs opened before the paging expect.
app.get("/", async (c) => {
  const type = c.req.query("type");
  const isRead = c.req.query("isRead");

  // Order matters: the predicates below are joined in this order, so the
  // binds must be pushed in the same order (after withOrgScope's orgId).
  const user = userScope(currentUserId(c));
  const where: string[] = [user.sql];
  const binds: (string | number)[] = [...user.binds];
  if (type) {
    where.push("type = ?");
    binds.push(type);
  }
  if (isRead !== undefined && isRead !== null && isRead !== "") {
    where.push("isRead = ?");
    binds.push(isRead === "true" ? 1 : 0);
  }
  const { whereSql, params } = withOrgScope(
    c,
    "notifications",
    where.join(" AND "),
  );
  const asked = c.req.query("limit");
  const n = Math.floor(Number(asked) || 0);
  const limit = asked === "all" ? 0 : n > 0 ? n : UNPAGED_MAX;
  // Any `limit` = a current screen, which re-reads right after a mark-read: not from the 60 s read cache.
  const current = asked !== undefined;
  if (current) await selfApplyForRead("notifications", () => ensureInboxIndex(c.var.DB));
  const sql = `SELECT * FROM notifications ${whereSql} ORDER BY created_at DESC${limit > 0 ? " LIMIT ?" : ""}`;
  const res = await (current ? freshReads(c.var.DB) : c.var.DB)
    .prepare(sql)
    .bind(...params, ...binds, ...(limit > 0 ? [limit] : []))
    .all<NotificationRow>();
  return c.json((res.results ?? []).map(rowToNotification));
});

// PUT /api/notifications — mark ids as read, or { all: true } for every unread row of the caller
app.put("/", async (c) => {
  const denied = await requirePermission(c, "notifications", "update");
  if (denied) return denied;
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid request body" }, 400);
  }
  if ((body as { all?: unknown }).all === true) {
    const mine = userScope(currentUserId(c));
    const scoped = withOrgScope(c, "notifications", `${mine.sql} AND isRead = 0`);
    const done = await c.var.DB.prepare(`UPDATE notifications SET isRead = 1 ${scoped.whereSql}`)
      .bind(...scoped.params, ...mine.binds)
      .run();
    return c.json({ updated: done.meta?.changes ?? 0 });
  }
  const ids = (body as { ids?: unknown }).ids;
  if (!ids || !Array.isArray(ids)) {
    return c.json({ error: "ids must be an array of notification IDs" }, 400);
  }
  if (ids.length === 0) return c.json({ updated: 0 });

  // D1 needs the IN-list expanded. Same visibility rule as the GET — an id
  // you cannot see is an id you cannot mark read.
  const placeholders = ids.map(() => "?").join(", ");
  const user = userScope(currentUserId(c));
  const { whereSql, params } = withOrgScope(
    c,
    "notifications",
    `id IN (${placeholders}) AND ${user.sql}`,
  );
  const res = await c.var.DB.prepare(
    `UPDATE notifications SET isRead = 1 ${whereSql}`,
  )
    .bind(...params, ...(ids as string[]), ...user.binds)
    .run();

  const updated = res.meta?.changes ?? 0;
  return c.json({ updated });
});

export default app;
