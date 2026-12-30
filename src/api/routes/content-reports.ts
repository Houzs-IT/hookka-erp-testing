// ============================================================
// Reports of a message or a person, for the management.
//
//   /api/content-reports         office accounts
//   /api/worker/content-reports  worker phones (X-Worker-Token)
//
// The reporter can only report what they can see: an announcement by the same
// rule that shows it to them, an AI answer only out of their own saved chat.
// The administrators get a notice in the bell (app-notice.ts); the person
// reported is left out of it, so they never learn who reported.
// Schema is applied here at runtime (deploys do not replay migrations-postgres);
// 0280_content_reports.sql is the record of it.
// ============================================================
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { DEFAULT_ORG_ID, tryGetOrgId } from "../lib/tenant";
import { memoizeSelfApply, runSelfApply } from "../lib/self-apply";
import { addNotice } from "../lib/app-notice";
import { resolveWorkerToken } from "./worker-auth";
import { announcementSeenBy } from "./announcements";
import {
  MAX_REPORT_NOTE,
  REASON_LABELS,
  isReportReason,
  type ReportAbout,
  type ReportKind,
  type ReportReason,
} from "../../lib/content-report";

/** Reports one person may send in an hour. */
export const REPORTS_PER_HOUR = 10;

const THANKS = { success: true } as const;

let applied: Promise<void> | null = null;
const ensureReportsTable = (db: D1Database) =>
  memoizeSelfApply(
    () => applied,
    (p) => { applied = p; },
    () =>
      runSelfApply(db, "content_reports", [
        `CREATE TABLE IF NOT EXISTS content_reports (
           id            TEXT PRIMARY KEY,
           org_id        TEXT NOT NULL,
           reporter_id   TEXT NOT NULL,
           reporter_name TEXT NOT NULL,
           reported_id   TEXT,
           reported_name TEXT NOT NULL,
           kind          TEXT NOT NULL,
           ref           TEXT NOT NULL,
           about         TEXT NOT NULL,
           reason        TEXT NOT NULL,
           note          TEXT NOT NULL DEFAULT '',
           excerpt       TEXT NOT NULL DEFAULT '',
           created_at    TEXT NOT NULL
         )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS uq_content_reports_once
           ON content_reports (reporter_id, kind, ref, about)`,
      ]),
  );

type Parsed = { kind: ReportKind; ref: string; about: ReportAbout; reason: ReportReason; note: string; conversationId: string };

function parseReport(body: unknown): Parsed | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const kind = b.kind === "announcement" || b.kind === "ai_answer" ? b.kind : null;
  const about = b.about === "message" || b.about === "person" ? b.about : null;
  const ref = typeof b.ref === "string" ? b.ref.trim().slice(0, 100) : "";
  if (!kind || !about || !ref || !isReportReason(b.reason)) return null;
  // An AI answer has no person behind it to report.
  if (kind === "ai_answer" && about === "person") return null;
  return {
    kind,
    ref,
    about,
    reason: b.reason,
    note: typeof b.note === "string" ? b.note.trim().slice(0, MAX_REPORT_NOTE) : "",
    conversationId: typeof b.conversationId === "string" ? b.conversationId.slice(0, 100) : "",
  };
}

type Target = { reportedId: string | null; reportedName: string; excerpt: string };
type Reporter = { id: string; name: string; orgId: string };

const excerptOf = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);

async function userName(db: D1Database, id: string | null): Promise<string> {
  if (!id) return "the office";
  const row = await db
    .prepare("SELECT displayName, email FROM users WHERE id = ?")
    .bind(id)
    .first<{ displayName?: string | null; email?: string | null }>();
  return row?.displayName || row?.email || "the office";
}

/** The answer out of the reporter's own saved chat, or null. */
async function aiAnswer(db: D1Database, userId: string, conversationId: string, messageId: string): Promise<Target | null> {
  const row = await db
    .prepare("SELECT messages FROM assistant_conversations WHERE id = ? AND user_id = ?")
    .bind(conversationId, userId)
    .first<{ messages?: string | null }>();
  let messages: { id?: string; role?: string; blocks?: { type?: string; text?: string }[] }[] = [];
  try {
    const parsed: unknown = JSON.parse(row?.messages ?? "[]");
    if (Array.isArray(parsed)) messages = parsed as typeof messages;
  } catch {
    return null;
  }
  const m = messages.find((x) => x.id === messageId && x.role === "assistant");
  if (!m) return null;
  const text = (m.blocks ?? []).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join(" ");
  return { reportedId: null, reportedName: "Hookka AI", excerpt: excerptOf(text) };
}

async function save(c: Context<Env>, who: Reporter, report: Parsed, target: Target): Promise<Response> {
  const db = c.var.DB;
  await ensureReportsTable(db);
  if (target.reportedId === who.id) return c.json({ success: false, error: "You cannot report your own message." }, 400);
  const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
  const sent = await db
    .prepare("SELECT COUNT(*) AS n FROM content_reports WHERE reporter_id = ? AND created_at > ?")
    .bind(who.id, hourAgo)
    .first<{ n: number | string }>();
  if (Number(sent?.n ?? 0) >= REPORTS_PER_HOUR) {
    return c.json({ success: false, error: "You have sent many reports. Please tell your manager." }, 429);
  }
  const res = await db
    .prepare(
      `INSERT INTO content_reports (id, org_id, reporter_id, reporter_name, reported_id, reported_name, kind, ref, about, reason, note, excerpt, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (reporter_id, kind, ref, about) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(), who.orgId, who.id, who.name, target.reportedId, target.reportedName,
      report.kind, report.ref, report.about, report.reason, report.note, target.excerpt, new Date().toISOString(),
    )
    .run();
  // The same report again: thank them, tell nobody twice.
  if (Number((res as { meta?: { changes?: number } }).meta?.changes ?? 0) === 0) return c.json(THANKS);

  const admins = await db
    .prepare("SELECT id, email, orgId FROM users WHERE isActive = 1 AND role IN ('SUPER_ADMIN', 'ADMIN') AND (orgId = ? OR orgId IS NULL)")
    .bind(who.orgId)
    .all<{ id: string; email?: string | null; orgId?: string | null }>();
  const what = report.about === "person"
    ? target.reportedName
    : report.kind === "ai_answer" ? "an answer from Hookka AI" : `a message from ${target.reportedName}`;
  try {
    await addNotice(
      db,
      (admins.results ?? [])
        .filter((u) => u.id !== target.reportedId)
        .map((u) => ({ id: u.id, email: u.email ?? "", orgId: u.orgId ?? who.orgId })),
      {
        type: "SYSTEM",
        title: `Report: ${REASON_LABELS[report.reason]}`,
        message: [
          `${who.name} reported ${what}.`,
          report.note ? `Note: ${report.note}` : "",
          target.excerpt ? `Message: "${target.excerpt}"` : "",
        ].filter(Boolean).join(" "),
        link: report.kind === "announcement" ? "/announcements" : null,
      },
    );
  } catch (e) {
    // The report is saved; a bell failure must not ask them to send it again.
    console.error("[content-reports] notice failed", e);
  }
  return c.json(THANKS);
}

const NOT_SENT = { success: false, error: "That report could not be sent. Please try again." } as const;
const NOT_FOUND = { success: false, error: "That message is no longer there." } as const;

const office = new Hono<Env>();

office.post("/", async (c) => {
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId");
  if (!userId) return c.json({ success: false, error: "Unauthorized" }, 401);
  const report = parseReport(await c.req.json().catch(() => null));
  if (!report) return c.json(NOT_SENT, 400);
  const orgId = tryGetOrgId(c) ?? DEFAULT_ORG_ID;
  let target: Target | null;
  if (report.kind === "announcement") {
    const denied = await requirePermission(c, "announcements", "read");
    if (denied) return denied;
    const a = await announcementSeenBy(c.var.DB, report.ref, orgId, null);
    target = a && { reportedId: a.createdBy, reportedName: await userName(c.var.DB, a.createdBy), excerpt: excerptOf(a.text) };
  } else {
    target = await aiAnswer(c.var.DB, userId, report.conversationId, report.ref);
  }
  if (!target) return c.json(NOT_FOUND, 404);
  return save(c, { id: userId, name: await userName(c.var.DB, userId), orgId }, report, target);
});

const worker = new Hono<Env>();

worker.post("/", async (c) => {
  const workerId = await resolveWorkerToken(c.var.DB, c.req.header("x-worker-token"));
  if (!workerId) return c.json({ success: false, error: "Not authenticated" }, 401);
  const report = parseReport(await c.req.json().catch(() => null));
  if (!report || report.kind !== "announcement") return c.json(NOT_SENT, 400);
  const a = await announcementSeenBy(c.var.DB, report.ref, DEFAULT_ORG_ID, workerId);
  if (!a) return c.json(NOT_FOUND, 404);
  const me = await c.var.DB.prepare("SELECT name, empNo FROM workers WHERE id = ?")
    .bind(workerId)
    .first<{ name?: string | null; empNo?: string | null }>();
  return save(
    c,
    { id: workerId, name: [me?.name, me?.empNo && `(${me.empNo})`].filter(Boolean).join(" ") || workerId, orgId: DEFAULT_ORG_ID },
    report,
    { reportedId: a.createdBy, reportedName: await userName(c.var.DB, a.createdBy), excerpt: excerptOf(a.text) },
  );
});

export { office as contentReportsOffice, worker as contentReportsWorker };
