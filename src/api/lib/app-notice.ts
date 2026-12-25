// ---------------------------------------------------------------------------
// app-notice.ts — a notice in the app (the bell, /notifications, phone Updates)
// for named people. Automatic reports and reminders use this, not email.
// ---------------------------------------------------------------------------
import { DEFAULT_ORG_ID } from "./tenant";

export type NoticeUser = { id: string; orgId: string | null; email: string };

type UserRow = { id: string; email?: string | null; orgId?: string | null; orgid?: string | null };

/** Active accounts whose email (or id) is in `values`. */
export async function findNoticeUsers(db: D1Database, by: "email" | "id", values: string[]): Promise<NoticeUser[]> {
  const wanted = [...new Set(values.map((v) => (by === "email" ? v.trim().toLowerCase() : v)).filter(Boolean))];
  if (wanted.length === 0) return [];
  const column = by === "email" ? "lower(email)" : "id";
  const res = await db
    .prepare(`SELECT id, email, orgId FROM users WHERE isActive = 1 AND ${column} IN (${wanted.map(() => "?").join(",")})`)
    .bind(...wanted)
    .all<UserRow>();
  return (res.results ?? []).map((r) => ({ id: r.id, email: (r.email ?? "").toLowerCase(), orgId: r.orgId ?? r.orgid ?? null }));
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
  for (const u of users) {
    await db
      .prepare(
        `INSERT INTO notifications (id, type, title, message, severity, is_read, link, created_at, org_id, user_id)
         VALUES (?, ?, ?, ?, 'INFO', 0, ?, ?, ?, ?)`,
      )
      .bind(crypto.randomUUID(), notice.type, notice.title, notice.message, notice.link, createdAt, u.orgId || DEFAULT_ORG_ID, u.id)
      .run();
  }
}
