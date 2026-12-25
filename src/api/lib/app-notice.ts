// ---------------------------------------------------------------------------
// app-notice.ts — a notice in the app (the bell, /notifications, phone Updates)
// for named people. Automatic reports and reminders use this, not email.
// ---------------------------------------------------------------------------
import { DEFAULT_ORG_ID } from "./tenant";

export type NoticeUser = { id: string; orgId: string | null; email: string };

type UserRow = { id: string; email?: string | null; orgId?: string | null; orgid?: string | null };

const toUser = (r: UserRow): NoticeUser => ({ id: r.id, email: (r.email ?? "").toLowerCase(), orgId: r.orgId ?? r.orgid ?? null });
const marks = (values: string[]) => values.map(() => "?").join(",");

/** Active accounts with these ids. */
export async function noticeUsersById(db: D1Database, ids: string[]): Promise<NoticeUser[]> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (wanted.length === 0) return [];
  const res = await db
    .prepare(`SELECT id, email, orgId FROM users WHERE isActive = 1 AND id IN (${marks(wanted)})`)
    .bind(...wanted)
    .all<UserRow>();
  return (res.results ?? []).map(toUser);
}

/** Active accounts behind these addresses: the sign-in email, or the person a company mailbox is assigned to. */
export async function noticeUsersByAddress(db: D1Database, addresses: string[]): Promise<{ users: NoticeUser[]; unreached: string[] }> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return { users: [], unreached: [] };
  const res = await db
    .prepare(
      `SELECT u.id, u.email, u.orgId, lower(u.email) AS address FROM users u WHERE u.isActive = 1 AND lower(u.email) IN (${marks(wanted)})
       UNION SELECT u.id, u.email, u.orgId, lower(e.address) AS address FROM email_addresses e JOIN users u ON u.id = e.assigned_user_id
        WHERE u.isActive = 1 AND lower(e.address) IN (${marks(wanted)})`,
    )
    .bind(...wanted, ...wanted)
    .all<UserRow & { address: string }>();
  const rows = res.results ?? [];
  const reached = new Set(rows.map((r) => r.address));
  return { users: [...new Map(rows.map((r) => [r.id, toUser(r)])).values()], unreached: wanted.filter((a) => !reached.has(a)) };
}

export async function addNotice(
  db: D1Database,
  users: NoticeUser[],
  notice: { type: "PRODUCTION" | "SYSTEM"; title: string; message: string; link: string | null },
): Promise<void> {
  if (users.length === 0) return;
  const { ensureNotificationsUserColumn } = await import("../routes/it-support");
  await ensureNotificationsUserColumn(db);
  const createdAt = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
       VALUES ${users.map(() => "(?, ?, ?, ?, 'INFO', 0, ?, ?, ?, ?)").join(", ")}`,
    )
    .bind(...users.flatMap((u) => [crypto.randomUUID(), notice.type, notice.title, notice.message, notice.link, createdAt, u.orgId || DEFAULT_ORG_ID, u.id]))
    .run();
}
