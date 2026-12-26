// An unusually busy day on the AI connector raises a notice to the people who
// manage it (Super Admins). It never refuses anything. One notice per person,
// per kind, per Malaysia day.
import { addNotice } from "./app-notice";
import { myMidnightIso } from "./mcp-limits";

export const UNUSUAL_QUESTIONS_PER_DAY = 3000;
export const UNUSUAL_ACTIONS_PER_DAY = 500;

export async function tellUnusualUse(db: D1Database, userId: string, kind: "questions" | "actions", count: number, now = new Date()): Promise<void> {
  const over = kind === "questions" ? UNUSUAL_QUESTIONS_PER_DAY : UNUSUAL_ACTIONS_PER_DAY;
  if (count <= over) return;
  try {
    const link = `/settings/ai-connector?use=${kind}&person=${encodeURIComponent(userId)}`;
    const sent = await db
      .prepare("SELECT id FROM notifications WHERE link = ? AND created_at >= ? LIMIT 1")
      .bind(link, myMidnightIso(now))
      .first();
    if (sent) return;
    const who = await db.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email?: string }>();
    const managers = await db
      .prepare("SELECT id, email, orgId FROM users WHERE isActive = 1 AND role = 'SUPER_ADMIN'")
      .all<{ id: string; email?: string; orgId?: string | null }>();
    const what = kind === "questions" ? "AI questions" : "AI actions";
    await addNotice(db, (managers.results ?? []).map((u) => ({ id: u.id, email: u.email ?? "", orgId: u.orgId ?? null })), {
      type: "SYSTEM",
      title: "Unusual AI connector use",
      message: `${who?.email ?? "One person"} has passed ${over.toLocaleString("en-US")} ${what} today. Nothing is blocked; please check this is expected.`,
      link,
    });
  } catch (e) {
    console.warn("[mcp] usage notice failed:", e instanceof Error ? e.message : String(e));
  }
}
