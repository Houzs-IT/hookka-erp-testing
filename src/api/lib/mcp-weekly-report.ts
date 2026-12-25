// ---------------------------------------------------------------------------
// mcp-weekly-report.ts — the weekly AI report (PR F, owner 2026-12-17, design
// Main.dc.html › Activity › Wrong answers › "Weekly AI report").
//
// Every Monday 09:00 Malaysia time .github/workflows/mcp-weekly-report.yml
// POSTs /api/internal/mcp-weekly-report (CRON_SECRET). The report covers the
// last full week (Monday 00:00 to Monday 00:00, Malaysia time), in English:
//
//   questions asked        mcp_calls (no leak-check runs, no rate-limited calls)
//   wrong answers          mcp_feedback (report_wrong_answer rows / IT tickets)
//   fixes shipped          sent by the workflow: AI-connector PRs merged that week
//   exam score             sent by the workflow (it runs tests/mcp-exam.test.mjs).
//                          REQUIRED: without a measured score nothing is stored,
//                          so a later run can still fill that week
//   top unanswered topics  mcp_calls with no guide found (note "no-guide"), as
//                          the tool and a count only: the report is kept for
//                          good, so it holds no question text
//
// Two texts are stored. Super Admin: the details: who reported a wrong answer
// and its ticket, the fix PRs, the unanswered topics by tool. No question text
// is ever stored (the call log clears it after 180 days; this table keeps
// rows for good). Staff: counts only.
// Nothing about another person (no names, no question text) is in that version.
// Nothing is sent outside the company: no email, no WhatsApp. The report is
// only stored, and it is read in Settings › AI Connector.
//
// Table mcp_weekly_reports (runtime self-apply; migrations-postgres/0267 is the
// record): one row per week, id = the week's Monday (YYYY-MM-DD). A second run
// for the same week keeps the first (idempotent), and rows are never deleted.
// ---------------------------------------------------------------------------
import { memoizeSelfApply } from "./self-apply";
import { NO_GUIDE_NOTE } from "./mcp-howto";
import { LEAK_CHECK_CLIENT_ID } from "./mcp-limits";

type Db = D1Database;
type Obj = Record<string, unknown>;

const DAY = 86_400_000;
const str = (r: Obj | null | undefined, ...k: string[]): string => {
  if (!r) return "";
  for (const key of k) if (r[key] !== undefined && r[key] !== null && r[key] !== "") return String(r[key]);
  return "";
};
const num = (r: Obj | null | undefined, ...k: string[]): number => Number(str(r, ...k)) || 0;

// ── storage ─────────────────────────────────────────────────────────────────

let _ready: Promise<void> | null = null;
export const WEEKLY_REPORT_DDL = [
  `CREATE TABLE IF NOT EXISTS mcp_weekly_reports (
     id          TEXT PRIMARY KEY,
     period_from TEXT NOT NULL,
     period_to   TEXT NOT NULL,
     created_at  TEXT NOT NULL,
     stats_json  TEXT NOT NULL,
     text_admin  TEXT NOT NULL,
     text_staff  TEXT NOT NULL
   )`,
];

export function ensureWeeklyReportTable(db: Db): Promise<void> {
  return memoizeSelfApply(() => _ready, (p) => { _ready = p; }, async () => {
    for (const s of WEEKLY_REPORT_DDL) await db.prepare(s).run();
  });
}
export function _resetWeeklyReportForTests(): void {
  _ready = null;
}

// ── the week ────────────────────────────────────────────────────────────────

/** The last full Monday–Sunday week before `now`, Malaysia time: [from, to) as ISO instants, id = that Monday. */
export function lastWeek(now: number): { id: string; from: string; to: string; fromDay: string; toDay: string } {
  const myNow = new Date(now + 8 * 3600_000);
  const dow = (myNow.getUTCDay() + 6) % 7; // Monday = 0
  const thisMonday = myNow.toISOString().slice(0, 10);
  const mondayMs = Date.parse(`${thisMonday}T00:00:00Z`) - dow * DAY;
  const thisMon = new Date(mondayMs).toISOString().slice(0, 10);
  const prevMon = new Date(mondayMs - 7 * DAY).toISOString().slice(0, 10);
  const prevSun = new Date(mondayMs - DAY).toISOString().slice(0, 10);
  return { id: prevMon, from: new Date(`${prevMon}T00:00:00+08:00`).toISOString(), to: new Date(`${thisMon}T00:00:00+08:00`).toISOString(), fromDay: prevMon, toDay: prevSun };
}

export const BAD_WEEK = "week must be a YYYY-MM-DD Monday of a finished week (Malaysia time): nothing stored.";

/** The Monday–Sunday week starting on `monday` (YYYY-MM-DD), Malaysia time; null unless it is a real Monday of a week already over at `now`. */
export function weekOf(monday: unknown, now: number): { id: string; from: string; to: string; fromDay: string; toDay: string } | null {
  if (typeof monday !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(monday)) return null;
  const ms = Date.parse(`${monday}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== monday) return null; // e.g. 2026-02-30
  if (new Date(ms).getUTCDay() !== 1) return null;
  if (monday > lastWeek(now).id) return null; // this week or a future one: not over yet
  const nextMon = new Date(ms + 7 * DAY).toISOString().slice(0, 10);
  const sunday = new Date(ms + 6 * DAY).toISOString().slice(0, 10);
  return { id: monday, from: new Date(`${monday}T00:00:00+08:00`).toISOString(), to: new Date(`${nextMon}T00:00:00+08:00`).toISOString(), fromDay: monday, toDay: sunday };
}

// ── input from the workflow (repo facts the Worker cannot see) ─────────────

export type Fix = { number: number; title: string };
export type Exam = { score: number; total: number; fromBaseline: boolean };
export type ReportInput = { exam: Exam; fixes: Fix[] | null };
export const EXAM_MISSING = "No measured exam score: nothing stored for this week, so a later run can fill it.";

const clean = (v: unknown, max: number): string =>
  String(v ?? "")
    .normalize("NFKC")
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\p{Cs}/gu, "")
    .trim()
    .slice(0, max);

/** The workflow's body, checked. A missing or bad exam = null (the report is not stored); missing fixes = "no record". */
export function readInput(body: unknown): ReportInput | null {
  const b = body && typeof body === "object" ? (body as Obj) : {};
  const e = b.exam && typeof b.exam === "object" ? (b.exam as Obj) : {};
  const score = Number(e.score);
  const total = Number(e.total);
  const examOk = Number.isInteger(score) && Number.isInteger(total) && total > 0 && total <= 10_000 && score >= 0 && score <= total;
  if (!examOk) return null;
  const exam: Exam = { score, total, fromBaseline: false };
  let fixes: Fix[] | null = null;
  if (Array.isArray(b.fixes)) {
    fixes = (b.fixes as unknown[])
      .slice(0, 30)
      .map((f) => (f && typeof f === "object" ? (f as Obj) : {}))
      .filter((f) => Number.isInteger(Number(f.number)) && Number(f.number) > 0)
      .map((f) => ({ number: Number(f.number), title: clean(f.title, 120) }));
  }
  return { exam, fixes };
}

// ── the numbers ─────────────────────────────────────────────────────────────

export type WeeklyStats = {
  questions: number;
  people: number;
  topTools: { tool: string; n: number }[];
  /** Who and when, the ticket and the metric / kind: never the question text (kept for good). */
  wrong: { at: string; name: string; topic: string; status: string; ticket: string }[];
  unansweredTotal: number;
  /** By tool only, with a count: never the question text (kept for good). */
  unanswered: { tool: string; n: number }[];
};

export async function gatherStats(db: Db, from: string, to: string): Promise<WeeklyStats> {
  const qa = await db
    .prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS people FROM mcp_calls
        WHERE created_at >= ? AND created_at < ? AND COALESCE(client_id, '') <> ? AND COALESCE(status, 0) <> 429`,
    )
    .bind(from, to, LEAK_CHECK_CLIENT_ID)
    .first<Obj>();
  const tools = await db
    .prepare(
      `SELECT tool, COUNT(*) AS n FROM mcp_calls
        WHERE created_at >= ? AND created_at < ? AND COALESCE(client_id, '') <> ? AND COALESCE(status, 0) <> 429
        GROUP BY tool ORDER BY n DESC LIMIT 5`,
    )
    .bind(from, to, LEAK_CHECK_CLIENT_ID)
    .all<Obj>();
  const wrong = await db
    .prepare(
      `SELECT f.created_at, f.status, f.hub_ticket_code, f.metric_id, f.kind, u.displayName AS display_name, u.email
         FROM mcp_feedback f LEFT JOIN users u ON u.id = f.staff_id
        WHERE f.created_at >= ? AND f.created_at < ? ORDER BY f.created_at DESC LIMIT 50`,
    )
    .bind(from, to)
    .all<Obj>();
  const gapTotal = await db
    .prepare(`SELECT COUNT(*) AS n FROM mcp_calls WHERE created_at >= ? AND created_at < ? AND (note = ? OR error_class = 'no_guide')`)
    .bind(from, to, NO_GUIDE_NOTE)
    .first<Obj>();
  const gaps = await db
    .prepare(
      `SELECT tool, COUNT(*) AS n FROM mcp_calls
        WHERE created_at >= ? AND created_at < ? AND (note = ? OR error_class = 'no_guide')
        GROUP BY tool ORDER BY n DESC LIMIT 5`,
    )
    .bind(from, to, NO_GUIDE_NOTE)
    .all<Obj>();
  return {
    questions: num(qa, "n"),
    people: num(qa, "people"),
    topTools: (tools.results ?? []).map((r) => ({ tool: str(r, "tool"), n: num(r, "n") })),
    wrong: (wrong.results ?? []).map((r) => ({
      at: str(r, "created_at", "createdAt"),
      name: str(r, "display_name", "displayName", "displayname", "email"),
      topic: clean(str(r, "metric_id", "metricId") || str(r, "kind"), 80),
      status: str(r, "status"),
      ticket: str(r, "hub_ticket_code", "hubTicketCode"),
    })),
    unansweredTotal: num(gapTotal, "n"),
    unanswered: (gaps.results ?? []).map((r) => ({ tool: str(r, "tool"), n: num(r, "n") })),
  };
}

// ── the text (pure) ─────────────────────────────────────────────────────────

const day = (iso: string): string => (iso ? new Date(Date.parse(iso) + 8 * 3600_000).toISOString().slice(5, 10) : "");

/** Super Admin's report (everything) and staff's (counts only: no names, no question text of anyone). */
export function composeReport(week: { fromDay: string; toDay: string }, s: WeeklyStats, input: ReportInput): { admin: string; staff: string } {
  const head = `Weekly AI report (${week.fromDay} to ${week.toDay})`;
  const tickets = s.wrong.filter((w) => w.status === "filed").length;
  const exam = `${input.exam.score}/${input.exam.total}`;
  const fixLine = `Fixes that went live this week: ${input.fixes === null ? "no record" : input.fixes.length}`;
  const shared = [
    head,
    "",
    `1. Questions asked: ${s.questions} (${s.people} ${s.people === 1 ? "person" : "people"})`,
    `2. Answers reported as wrong: ${s.wrong.length} (IT tickets opened: ${tickets})`,
    `3. ${fixLine}`,
    `4. Test score: ${exam}`,
    `5. Questions without an answer: ${s.unansweredTotal}`,
  ];
  const admin = [...shared];
  if (s.topTools.length) admin.push("", "Used most: " + s.topTools.map((t) => `${t.tool} ${t.n}`).join(", "));
  if (s.wrong.length) {
    admin.push("", "Answers reported as wrong:");
    for (const w of s.wrong.slice(0, 10)) admin.push(`- ${day(w.at)} ${w.name || "(unknown)"}${w.topic ? ` · ${w.topic}` : ""}${w.ticket ? ` · ticket ${w.ticket}` : ""}`);
    if (s.wrong.length > 10) admin.push(`- and ${s.wrong.length - 10} more, under Wrong answers`);
  }
  if (input.fixes?.length) {
    admin.push("", "Fixes that went live:");
    for (const f of input.fixes.slice(0, 15)) admin.push(`- #${f.number} ${f.title}`);
  }
  if (s.unanswered.length) {
    admin.push("", "Questions without an answer, by tool (first 5; the questions are under Help gaps in AI Connector):");
    for (const g of s.unanswered) admin.push(`- ${g.tool} × ${g.n}`);
  }
  const staff = [...shared, "", "(The details are for Super Admin only.)"];
  return { admin: admin.join("\n"), staff: staff.join("\n") };
}

// ── run + read ──────────────────────────────────────────────────────────────

export type StoredReport = { id: string; periodFrom: string; periodTo: string; createdAt: string; textAdmin: string; textStaff: string };

/**
 * The cron: build last week's report and store it, or the week starting on
 * `body.week` (a Monday) to fill a missed one. A second run for the same week
 * keeps the first.
 */
export async function runWeeklyReport(db: Db, body: unknown, now = Date.now()): Promise<{ ok: true; id: string; created: boolean; questions: number; wrong: number } | { ok: false; error: string }> {
  const asked = body && typeof body === "object" ? (body as Record<string, unknown>).week : undefined;
  const w = asked === undefined || asked === null || asked === "" ? lastWeek(now) : weekOf(asked, now);
  if (!w) return { ok: false, error: BAD_WEEK };
  const input = readInput(body);
  if (!input) return { ok: false, error: EXAM_MISSING };
  await ensureWeeklyReportTable(db);
  const stats = await gatherStats(db, w.from, w.to);
  const text = composeReport(w, stats, input);
  const r = await db
    .prepare(
      `INSERT INTO mcp_weekly_reports (id, period_from, period_to, created_at, stats_json, text_admin, text_staff) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
    )
    .bind(w.id, w.from, w.to, new Date(now).toISOString(), JSON.stringify({ ...stats, exam: input.exam, fixes: input.fixes }), text.admin, text.staff)
    .first<Obj>();
  return { ok: true, id: w.id, created: !!r, questions: stats.questions, wrong: stats.wrong.length };
}

/** The report's text from its stored numbers, or null when they cannot be read. */
function textOf(id: string, statsJson: string): { admin: string; staff: string } | null {
  try {
    const s = JSON.parse(statsJson) as WeeklyStats & ReportInput;
    if (!s.exam || !Array.isArray(s.wrong) || !Array.isArray(s.topTools) || !Array.isArray(s.unanswered)) return null;
    const toDay = new Date(Date.parse(`${id}T00:00:00Z`) + 6 * DAY).toISOString().slice(0, 10);
    return composeReport({ fromDay: id, toDay }, s, { exam: s.exam, fixes: s.fixes ?? null });
  } catch {
    return null;
  }
}

/** The newest stored report, or null. The text is written from the stored numbers:
 *  the first weeks were stored in Chinese (owner 2026-12-25: English only). */
export async function latestReport(db: Db): Promise<StoredReport | null> {
  await ensureWeeklyReportTable(db);
  const r = await db.prepare(`SELECT id, period_from, period_to, created_at, stats_json, text_admin, text_staff FROM mcp_weekly_reports ORDER BY id DESC LIMIT 1`).first<Obj>();
  if (!r) return null;
  const text = textOf(str(r, "id"), str(r, "stats_json", "statsJson"));
  return {
    id: str(r, "id"),
    periodFrom: str(r, "period_from", "periodFrom"),
    periodTo: str(r, "period_to", "periodTo"),
    createdAt: str(r, "created_at", "createdAt"),
    textAdmin: text?.admin ?? str(r, "text_admin", "textAdmin"),
    textStaff: text?.staff ?? str(r, "text_staff", "textStaff"),
  };
}

/** What a viewer may read: Super Admin the full text, everyone else the counts-only text. */
export function reportFor(r: StoredReport, superAdmin: boolean): { weekStart: string; createdAt: string; full: boolean; text: string } {
  return { weekStart: r.id, createdAt: r.createdAt, full: superAdmin, text: superAdmin ? r.textAdmin : r.textStaff };
}
