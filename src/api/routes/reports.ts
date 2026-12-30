// ---------------------------------------------------------------------------
// Daily reports — efficiency (yesterday), production schedule (today),
// overdue (current).
//
// Endpoints:
//   GET  /api/reports/efficiency?date=YYYY-MM-DD          (auth, HTML)
//   GET  /api/reports/efficiency.json?date=YYYY-MM-DD     (auth, JSON for UI)
//   POST /api/reports/efficiency/send  body={date?,to?}   (auth, on-demand send)
//   POST /api/internal/reports/efficiency-trigger          (cron, x-cron-secret)
//
// The internal trigger reads CRON_SECRET via x-cron-secret header. External
// cron service (cron-job.org / GitHub Action) hits it daily at 12pm SGT.
//
// Mount points (see src/api/worker.ts):
//   app.route("/api/reports", reports)
//   app.route("/api/internal/reports", reportsInternal)
//
// The /api/internal/* path is added to PUBLIC_PATHS (no session needed) and
// guarded purely by CRON_SECRET. See src/api/lib/auth-middleware.ts.
// ---------------------------------------------------------------------------

import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { requirePermission, requireSuperAdmin, hasPermission } from "../lib/rbac";
import { foreignRecordIds } from "../lib/customer-scope";
import { freshReads } from "../lib/db-reads";
import { emitAudit } from "../lib/audit";
import { addNotice, noticeUsersByAddress } from "../lib/app-notice";
import {
  collectEfficiencyData,
  renderEfficiencyHtml,
} from "../lib/efficiency-report";
import {
  collectScheduleData,
  renderScheduleHtml,
  collectOverdueData,
  renderOverdueHtml,
  type OverdueReport,
} from "../lib/schedule-overdue-report";
import { collectComplianceData } from "../lib/compliance-report";
import {
  checkCogsIntegrity,
  summarizeCogsIssues,
} from "../lib/cogs-integrity";
import { checkOcrCodeMisses } from "../lib/ocr-code-misses";
import {
  collectBriefData,
  renderBriefHtml,
} from "../lib/production-brief";
import { isAgentPaused, recordAgentRun, llmKeyIfBudgetAllows } from "../lib/agent-console";
import {
  collectOperationsReport,
  type OperationsPeriodKind,
} from "../lib/operations-report";
import { getOrgId } from "../lib/tenant";
import {
  REPORT_KINDS,
  invalidEmailsIn,
  dueSlot,
  loadLastSent,
  loadReportSettings,
  normalizeReportSettings,
  saveLastSent,
  seedLastSent,
  saveReportSettings,
  type ReportKind,
} from "../lib/report-settings";
import { onceSelfApply } from "../lib/self-apply";

const app = new Hono<Env>();
export default app;

// ---------------------------------------------------------------------------
// Date helpers — SGT (UTC+8). Yesterday-in-SGT for the cron default.
// ---------------------------------------------------------------------------

function ymdInSgt(d: Date): string {
  // Shift by +8h and slice the ISO date portion.
  const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function yesterdayYmdSgt(): string {
  const now = new Date();
  const y = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return ymdInSgt(y);
}

function todayYmdSgt(): string {
  return ymdInSgt(new Date());
}

// Add N days to a YYYY-MM-DD (positive or negative). YMD-only arithmetic —
// avoids the +8h SGT shift drifting at month/year boundaries.
function addDays(ymd: string, days: number): string {
  const d = new Date(ymd + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Walk back from `fromYmd` (NOT inclusive) day-by-day until we find a YMD
// that is neither Sunday nor in the public-holidays set. Used by the
// efficiency cron so Monday 12pm sends Saturday's report (not Sunday's,
// which would be empty). Bounded at 14 hops as a safety net — if Hookka
// ever has 14 PHs in a row we have bigger problems.
function previousWorkingDay(fromYmd: string, holidays: Set<string>): string {
  let cur = fromYmd;
  for (let i = 0; i < 14; i++) {
    cur = addDays(cur, -1);
    const dow = sgtDayOfWeek(cur);
    if (dow === 0) continue; // Sunday
    if (holidays.has(cur)) continue;
    return cur;
  }
  return addDays(fromYmd, -1); // fall back to literal yesterday
}

function parseDateParam(
  q: string | undefined,
  fallback: () => string = yesterdayYmdSgt,
): string {
  if (typeof q === "string" && /^\d{4}-\d{2}-\d{2}$/.test(q)) return q;
  return fallback();
}

// Day-of-week 0..6 (Sun..Sat) for a YYYY-MM-DD string interpreted in SGT.
// We compare the date as UTC-midnight which is fine because the YMD string
// is already SGT-anchored (todayYmdSgt produces it that way).
function sgtDayOfWeek(ymd: string): number {
  const d = new Date(ymd + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return -1;
  return d.getUTCDay(); // 0 = Sunday
}

// Read kv_config['public_holidays'] (JSON array of YYYY-MM-DD). Returns a Set
// — same shape as payslips.ts / worker.ts already use. Cheap to call once
// per cron fire (single SELECT + parse).
async function loadPublicHolidays(c: {
  var: Env["Variables"];
}): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const row = await c.var.DB
      .prepare("SELECT value FROM kv_config WHERE key = ?")
      .bind("public_holidays")
      .first<{ value: string | null }>();
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        for (const d of parsed) {
          if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
            out.add(d);
          }
        }
      }
    }
  } catch {
    /* malformed / missing — treat as no holidays */
  }
  return out;
}

// Returns null when SGT-today is a working day, or a reason string when it
// is Sunday or a declared public holiday. Cron triggers skip on non-null;
// manual /send paths bypass this check.
async function nonWorkingDayReason(c: {
  var: Env["Variables"];
}): Promise<string | null> {
  const today = todayYmdSgt();
  if (sgtDayOfWeek(today) === 0) return `Sunday (${today})`;
  const holidays = await loadPublicHolidays(c);
  if (holidays.has(today)) return `public holiday (${today})`;
  return null;
}

// ---------------------------------------------------------------------------
// Recipient resolution — a report configured on Settings → Email Reports
// (kv_config['daily_report_settings'], BUG-36) uses its own PIC list, full
// stop. Unconfigured reports: DAILY_REPORT_RECIPIENTS env var (comma-separated)
// takes precedence. Fallback: all SUPER_ADMIN users in the users table.
// ---------------------------------------------------------------------------

async function resolveRecipients(
  c: { env: Env["Bindings"]; var: Env["Variables"] },
  kind: ReportKind,
): Promise<string[]> {
  const configured = (await loadReportSettings(c.var.DB))[kind];
  if (configured) return configured.recipients;
  return legacyRecipients(c);
}

// The pre-BUG-36 shared list, used by every report not yet configured.
async function legacyRecipients(
  c: { env: Env["Bindings"]; var: Env["Variables"] },
): Promise<string[]> {
  const env = c.env as Env["Bindings"] & { DAILY_REPORT_RECIPIENTS?: string };
  const raw = (env.DAILY_REPORT_RECIPIENTS ?? "").trim();
  if (raw) {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
  }
  // Owner-set list — kv_config['daily_report_recipients'], a JSON array or a
  // comma-separated string. Sits between the env override and the SUPER_ADMIN
  // fallback so the owner can pin WHO gets the brief without a deploy.
  //
  // Why the DB and not wrangler.toml / code: this repo is PUBLIC. Staff emails
  // are personal data and must not be committed. (Owner 2026-07-17, after the
  // fallback was fixed and would otherwise have started emailing all 5
  // SUPER_ADMINs incl. an outside party: 「send 我和violet 就行」.)
  try {
    const row = await c.var.DB
      .prepare("SELECT value FROM kv_config WHERE key = 'daily_report_recipients'")
      .first<{ value: string }>();
    if (row?.value) {
      let list: string[] = [];
      try {
        const parsed = JSON.parse(row.value);
        // Accept every shape this row can legitimately hold. PUT /api/kv-config/:key
        // stores `JSON.stringify(WHOLE BODY)`, so a client that posts
        // { value: [...] } lands `{"value":[...]}` while one that posts the bare
        // array lands `[...]`. My first cut only handled the bare array, read
        // `{value:[…]}` as "[object Object]", found no valid emails and fell
        // through — and the brief went to all 5 SUPER_ADMINs, which is exactly
        // what this setting exists to prevent. Handle both, and a plain string.
        const inner =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
          "value" in (parsed as Record<string, unknown>)
            ? (parsed as { value: unknown }).value
            : parsed;
        list = Array.isArray(inner)
          ? inner.map((x) => String(x))
          : String(inner ?? "").split(",");
      } catch {
        list = String(row.value).split(",");
      }
      const clean = list
        .map((s) => s.trim())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
      if (clean.length > 0) return clean;
      console.warn(
        "[reports/resolveRecipients] kv_config.daily_report_recipients is set but has no valid emails — falling through to SUPER_ADMINs.",
      );
    }
  } catch {
    /* no kv_config row / unreadable → fall through */
  }

  // Fallback — the SUPER_ADMINs.
  //
  // BUG-2026-07-17-003: this used to be `WHERE roleId = 'SUPER_ADMIN'`, which
  // matches NOTHING. `users.roleId` is a FOREIGN KEY into roles(id) — the seeded
  // ids are 'role_super_admin' / 'role_read_only' / … — while the NAME
  // 'SUPER_ADMIN' lives in `users.role` (the legacy TEXT column auth-middleware
  // stamps on the context) and in `roles.name`. So the fallback always returned
  // ZERO recipients and, with DAILY_REPORT_RECIPIENTS unset, the morning brief
  // silently sent to nobody every single day — the agent run still recorded
  // status=ok because "no recipients" isn't an error, only `sent 0 · failed 0`.
  // Found 2026-07-17 when the owner asked whether the agents had really run.
  //
  // Matches on the NAME via both routes, so it works for legacy rows (role TEXT)
  // and migrated ones (roleId → roles.name) alike.
  type Row = { email: string };
  const r = await c.var.DB
    .prepare(
      `SELECT u.email AS email
         FROM users u
         LEFT JOIN roles r ON r.id = u.roleId
        WHERE u.isActive = 1
          AND u.email IS NOT NULL AND u.email != ''
          AND (UPPER(COALESCE(u.role, '')) = 'SUPER_ADMIN'
               OR UPPER(COALESCE(r.name, '')) = 'SUPER_ADMIN')`,
    )
    .all<Row>();
  const emails = (r.results ?? []).map((x) => x.email).filter(Boolean);
  if (emails.length === 0) {
    // Loud: silence here is what hid the bug for weeks.
    console.warn(
      "[reports/resolveRecipients] no SUPER_ADMIN recipients found — the report will send to nobody. Set DAILY_REPORT_RECIPIENTS or check users.role / roles.name.",
    );
  }
  return emails;
}

// ---------------------------------------------------------------------------
// Constant-time string compare for the CRON_SECRET check.
// ---------------------------------------------------------------------------

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  if (va.length !== vb.length) return false;
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// GET /api/reports/efficiency — returns the rendered HTML so a logged-in
// operator can open it in a new tab and print to PDF / paper.
// ---------------------------------------------------------------------------

app.get("/efficiency", async (c) => {
  const denied = await requirePermission(c, "workers", "read");
  if (denied) return denied;
  // Default to the previous working day (skip Sunday + PH) so an operator
  // who hits the URL on Monday morning gets Saturday's report, not
  // Sunday's empty one. Explicit ?date= always wins.
  const q = c.req.query("date");
  let date: string;
  if (typeof q === "string" && /^\d{4}-\d{2}-\d{2}$/.test(q)) {
    date = q;
  } else {
    const holidays = await loadPublicHolidays(c);
    date = previousWorkingDay(todayYmdSgt(), holidays);
  }
  try {
    const data = await collectEfficiencyData(c.var.DB, date);
    const html = renderEfficiencyHtml(data);
    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[reports/efficiency] failed:", err);
    return c.json(
      { success: false, error: "report generation failed" },
      500,
    );
  }
});

// JSON variant — surfaces the same data as the HTML report for in-app charts.
app.get("/efficiency.json", async (c) => {
  const denied = await requirePermission(c, "workers", "read");
  if (denied) return denied;
  const q = c.req.query("date");
  let date: string;
  if (typeof q === "string" && /^\d{4}-\d{2}-\d{2}$/.test(q)) {
    date = q;
  } else {
    const holidays = await loadPublicHolidays(c);
    date = previousWorkingDay(todayYmdSgt(), holidays);
  }
  try {
    const data = await collectEfficiencyData(c.var.DB, date);
    return c.json({ success: true, data });
  } catch (err) {
    console.error("[reports/efficiency.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/reports/operations.json?period=daily|weekly|monthly&date=YYYY-MM-DD
// The Operations Report (newspaper). One payload, all sections, scoped to the
// period's date range. Reuses existing calc logic so numbers tie to the system.
// ---------------------------------------------------------------------------

app.get("/operations.json", async (c) => {
  const denied = await requirePermission(c, "workers", "read");
  if (denied) return denied;

  const rawPeriod = c.req.query("period");
  const period: OperationsPeriodKind =
    rawPeriod === "daily" || rawPeriod === "weekly" || rawPeriod === "monthly"
      ? rawPeriod
      : "monthly";

  const q = c.req.query("date");
  const date =
    typeof q === "string" && /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : todayYmdSgt();

  try {
    const orgId = getOrgId(c);
    const data = await collectOperationsReport(c.var.DB, orgId, period, date);
    return c.json({ success: true, data });
  } catch (err) {
    console.error("[reports/operations.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/reports/board?month=YYYY-MM — the monthly Board Report (owner
// 2026-11-10: "every figure from live ERP data"). One read-only payload for
// the Forecasting › Board Report page. It calls the existing report endpoints
// in-process with the caller's own session (src/api/lib/board-report-sources.ts)
// — each keeps its permission gate and snapshot cache — and only arranges
// their figures (src/lib/board-report.ts). Default month = the last closed
// month (Malaysia time); a future month falls back to it.
//
// PUT /api/reports/board/notes  body = { month, text } — Finance's notes for
// page 13, stored in kv_config `board_report_notes:<YYYY-MM>`.
// ---------------------------------------------------------------------------
// Built once and kept (src/api/lib/board-report-cache.ts, owner 2026-11-10):
// ?rebuild=1 builds again. One build per month at a time; a request that
// finds a build running answers { building: true } and the page polls. The
// build runs under waitUntil, so closing the page does not stop it.
app.get("/board", async (c) => {
  const denied = await requirePermission(c, "accounting", "read");
  if (denied) return denied;
  try {
    const { resolveBoardMonth, shapeBoardReport, notesKey, parseNotes } = await import("../../lib/board-report");
    const { loadBoardSources, boardHasGaps, boardLacksRights } = await import("../lib/board-report-sources");
    const cache = await import("../lib/board-report-cache");
    const today = todayYmdSgt();
    const month = resolveBoardMonth(c.req.query("month"), today);
    const rebuild = c.req.query("rebuild") === "1";
    const db = c.var.DB;
    const canEditNotes = await hasPermission(c, "accounting", "update");
    type Report = ReturnType<typeof shapeBoardReport>;

    // Finance's notes change without a rebuild — always the latest.
    const withFreshNotes = async (r: Report) => {
      const row = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind(notesKey(month)).first<{ value: string }>();
      const n = parseNotes(row?.value ?? null);
      return { ...r, notes: { ...r.notes, text: n.text, updatedAt: n.updatedAt, updatedBy: n.updatedBy } };
    };

    // A poll waits for the running build. It never starts one, so a build that
    // fails cannot run round in circles.
    const poll = !rebuild && c.req.query("poll") === "1";
    if (poll) {
      const started = await cache.buildStartedAt(db, month);
      if (started && Date.now() - Date.parse(started) < cache.LOCK_STALE_MS) {
        return c.json({ success: true, building: true, startedAt: started }, 202);
      }
    }

    // The kept report is answered at once; `old` tells the page to collect the
    // newest figures behind it (/board/part, then rebuild=1).
    const kept = await cache.readBoardCache<Report & { incomplete?: boolean }>(db, month);
    if (!rebuild) {
      const { boardIsOld } = await import("../../lib/board-report");
      if (kept) return c.json({ success: true, data: { ...(await withFreshNotes(kept)), canEditNotes, cached: true, old: boardIsOld(kept, Date.now()) } });
      if (poll || c.req.query("kept") === "1") return c.json({ success: true, none: true });
    }

    if (!(await cache.takeBuildLock(db, month))) {
      // Another build of this month is running — do not start a second one.
      return c.json({ success: true, building: true, startedAt: await cache.buildStartedAt(db, month) }, 202);
    }

    const build = (async () => {
      try {
        const sources = await loadBoardSources(c, month, today);
        const report = { ...shapeBoardReport(sources, month, today, new Date().toISOString()), incomplete: boardHasGaps(sources) };
        // A reader without every right gets their own report; the kept one stays.
        if (!kept || !boardLacksRights(sources)) await cache.writeBoardCache(db, month, report);
        return report;
      } finally {
        await cache.releaseBuildLock(db, month).catch(() => {});
      }
    })();
    // Keep building if the page is closed (executionCtx throws outside Workers).
    try {
      c.executionCtx.waitUntil(build.catch((e) => console.error("[reports/board] background build failed:", e)));
    } catch {
      void build.catch(() => {});
    }
    const done = await cache.within(build, cache.BUILD_WAIT_MS);
    if (!done) return c.json({ success: true, building: true, startedAt: new Date().toISOString() }, 202);
    return c.json({ success: true, data: { ...(await withFreshNotes(done)), canEditNotes, cached: false } });
  } catch (err) {
    console.error("[reports/board] failed:", err);
    return c.json({ success: false, error: "The board report could not be built" }, 500);
  }
});

// Finance's note for one month, without building the report, so an AI edit can show it before the change.
// GET /api/reports/board/part?month=YYYY-MM&part=… — make one of the copies the report reads up to date.
app.get("/board/part", async (c) => {
  const denied = await requirePermission(c, "accounting", "read");
  if (denied) return denied;
  const { resolveBoardMonth, BOARD_PARTS } = await import("../../lib/board-report");
  const part = BOARD_PARTS.find((p) => p === c.req.query("part"));
  if (!part) return c.json({ success: false, error: "Unknown part of the board report" }, 400);
  const { refreshBoardPart } = await import("../lib/board-report-sources");
  const today = todayYmdSgt();
  const r = await refreshBoardPart(c, resolveBoardMonth(c.req.query("month"), today), today, part);
  return c.json({ success: true, part, current: r.ok });
});

app.get("/board/notes", async (c) => {
  const denied = await requirePermission(c, "accounting", "read");
  if (denied) return denied;
  const { resolveBoardMonth, notesKey, parseNotes } = await import("../../lib/board-report");
  const month = resolveBoardMonth(c.req.query("month"), todayYmdSgt());
  const row = await c.var.DB.prepare("SELECT value FROM kv_config WHERE key = ?").bind(notesKey(month)).first<{ value: string }>().catch(() => null);
  return c.json({ success: true, data: { month, ...parseNotes(row?.value) } });
});

app.put("/board/notes", async (c) => {
  const denied = await requirePermission(c, "accounting", "update");
  if (denied) return denied;
  const { cleanNotesInput, notesKey, parseNotes } = await import("../../lib/board-report");
  const parsed = cleanNotesInput(await c.req.json().catch(() => null));
  if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
  const key = notesKey(parsed.month);
  const beforeRow = await c.var.DB.prepare("SELECT value FROM kv_config WHERE key = ?").bind(key).first<{ value: string }>();
  const userId = (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null;
  let updatedBy: string | null = userId;
  if (userId) {
    const u = await c.var.DB.prepare("SELECT displayName, email FROM users WHERE id = ? LIMIT 1").bind(userId).first<Record<string, unknown>>().catch(() => null);
    updatedBy = String(u?.displayName ?? u?.display_name ?? u?.email ?? userId);
  }
  const next = { text: parsed.text, updatedAt: new Date().toISOString(), updatedBy };
  await c.var.DB.prepare(
    `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).bind(key, JSON.stringify(next), next.updatedAt).run();
  await emitAudit(c, { resource: "accounting", resourceId: key, action: "update", before: parseNotes(beforeRow?.value ?? null), after: next });
  return c.json({ success: true, data: next });
});

// ---------------------------------------------------------------------------
// POST /api/reports/efficiency/send — manual send-now from the UI button.
// Body: { date?: "YYYY-MM-DD", to?: string | string[] }
// ---------------------------------------------------------------------------

app.post("/efficiency/send", async (c) => {
  const denied = await requirePermission(c, "workers", "read");
  if (denied) return denied;
  return c.json(await dispatchReport(c, "efficiency"));
});

// ---------------------------------------------------------------------------
// GET /api/reports/schedule — today's production plan grouped by department.
// ---------------------------------------------------------------------------

app.get("/schedule", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  try {
    const data = await collectScheduleData(c.var.DB, date);
    return new Response(renderScheduleHtml(data, { dept: c.req.query("dept") }), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[reports/schedule] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

app.get("/schedule.json", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  try {
    const data = await collectScheduleData(c.var.DB, date);
    return c.json({ success: true, data });
  } catch (err) {
    console.error("[reports/schedule.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/reports/overdue — currently overdue items grouped by department.
// ---------------------------------------------------------------------------

// The overdue list as this reader may see it: a salesperson's own and
// unassigned customers only, and no order values for a role that reads neither
// sales orders nor selling prices.
async function overdueFor(c: Context<Env>, all: OverdueReport): Promise<OverdueReport> {
  const foreign = await foreignRecordIds(c, "sales_order", all.rows.map((r) => r.salesOrderId));
  const seesValue =
    (await hasPermission(c, "product-pricing", "read")) || (await hasPermission(c, "sales-orders", "read"));
  const kept = all.rows.filter((r) => !foreign.has(r.salesOrderId));
  return {
    ...all,
    totals: {
      salesOrders: kept.length,
      units: kept.reduce((s, r) => s + r.totalQty, 0),
      totalSen: seesValue ? kept.reduce((s, r) => s + (r.totalSen ?? 0), 0) : undefined,
      worstDays: kept[0]?.daysOverdue ?? 0,
    },
    rows: seesValue ? kept : kept.map(({ totalSen: _value, ...r }) => r),
  };
}

/** The morning brief for this reader. One brief is kept per day for everybody,
 *  and its opening paragraph names the most overdue orders, so that paragraph
 *  is left out when some of the overdue orders are. The plan stays whole. */
export async function briefFor<T extends { overdue: OverdueReport; aiFocus: string | null }>(c: Context<Env>, all: T): Promise<T> {
  const overdue = await overdueFor(c, all.overdue);
  return { ...all, overdue, aiFocus: overdue.rows.length < all.overdue.rows.length ? null : all.aiFocus };
}

app.get("/overdue", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  try {
    const data = await overdueFor(c, await collectOverdueData(c.var.DB, date));
    return new Response(renderOverdueHtml(data), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[reports/overdue] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

app.get("/overdue.json", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  try {
    const data = await overdueFor(c, await collectOverdueData(c.var.DB, date));
    return c.json({ success: true, data });
  } catch (err) {
    console.error("[reports/overdue.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// Production Morning Brief (Production Agent Phase 1).
//   GET  /api/reports/brief        — HTML (open in tab / print)
//   POST /api/reports/brief/send   — manual send-now
//   POST /api/internal/reports/brief-trigger — 07:00 MYT cron (see below)
//
// `GET /api/reports/brief.json` was DELETED on 2026-08-14 (BUG-2026-08-13-143).
// It served a Command Center card that was removed on 2026-08-05, and nothing
// has called it since: the only `brief.json` fetch left in the app is
// `src/pages/delivery/agent-tab.tsx`, and that one hits
// `/api/delivery-agent/brief.json`, a DIFFERENT endpoint on a different router.
// Its snapshot warmer (`warmBriefReport`) went with it — it was keeping the
// `<date>` cache key hot for a reader that no longer exists. The HTML brief is
// untouched: it is emailed at 07:00 MYT and opened in a tab, and it caches under
// its own `<date>|html` key.
// ---------------------------------------------------------------------------

async function buildBrief(
  c: {
    env: Env["Bindings"];
    var: Env["Variables"];
    req: { query(name: string): string | undefined };
  },
  includeAi: boolean,
) {
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  const holidays = await loadPublicHolidays(c);
  const prev = previousWorkingDay(date, holidays);
  return collectBriefData(
    c.var.DB,
    date,
    prev,
    includeAi
      ? await llmKeyIfBudgetAllows(
          c.var.DB,
          (c.env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY,
          "PRODUCTION",
        )
      : undefined,
    // Full view (includeAi) also runs the Phase-3 learning loop for display —
    // but a GET must never WRITE, so config proposals are not emitted here.
    // The fast dashboard-card JSON skips learning entirely.
    { learning: includeAi, emitConfigProposals: false },
  );
}

app.get("/brief", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  try {
    // Full HTML view includes the AI focus paragraph (one Claude call).
    //
    // CACHED per (org, date) since 2026-08-13. Measured on prod: this route was
    // 8,977ms and 10,887ms on two consecutive opens — it rebuilt everything AND
    // made a live Claude call EVERY time, because nothing here was cached (the
    // reports_brief_snapshot below was only ever used by /brief.json). The same
    // underlying data served as .json answers in 527ms.
    //
    // People open this HTML in a tab to read/print it, so that was ~10s of
    // staring at a blank tab, every open. A DAILY brief for a given date is
    // stable — caching it per date is not just faster, it is more correct than
    // regenerating a different AI paragraph on every refresh, and it stops
    // burning a Claude call per view.
    //
    // Its own cache_key (`<date>|html`) so it never collides with the .json
    // card, which caches the includeAi:false shape under `<date>`.
    const data = await briefFor(c, await buildBriefHtmlCached(c, getOrgId(c)));
    return new Response(renderBriefHtml(data), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("[reports/brief] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

app.post("/brief/send", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  return c.json(await dispatchReport(c, "brief"));
});

// ---------------------------------------------------------------------------
// GET /api/reports/compliance.json — Daily Report. Process / SOP exceptions
// across the order → delivery → invoice + procurement chains, plus overdue
// orders and low-efficiency workers. JSON only (no HTML / email / cron for v1).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// GET /api/reports/cogs-integrity.json — delivered units with no cost behind
// them. READ-ONLY, uncached, no repair.
//
// Deliberately its own endpoint rather than only a line in the daily report:
// this exists to SIZE a money exposure before anyone writes a repair, and it
// has to be runnable on demand against live data. Houzs-ERP's
// inventory-costing-oversell COE spends its section 6 on having written the
// repair before knowing the shape of the damage.
// ---------------------------------------------------------------------------
app.get("/cogs-integrity.json", async (c) => {
  const denied = await requirePermission(c, "cost-ledger", "read");
  if (denied) return denied;
  try {
    const rows = await checkCogsIntegrity(
      c.var.DB as unknown as Parameters<typeof checkCogsIntegrity>[0],
    );
    return c.json({
      success: true,
      summary: summarizeCogsIssues(rows),
      data: rows,
    });
  } catch (err) {
    console.error("[reports/cogs-integrity.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

// ---------------------------------------------------------------------------
// GET /api/reports/ocr-code-misses.json — WHY "Product code" is the biggest
// single reason a scanned PO counts as a failure. READ-ONLY.
//
// The accuracy dashboard can only say "Product code (54)". That one label
// covers four different defects with four different cures (see
// lib/ocr-code-misses.ts), and only the raw→corrected pairs say which one we
// actually have. Sizing that split is the whole point: a normaliser is exact
// and cheap, prompt work is open-ended and regresses.
// ---------------------------------------------------------------------------
app.get("/ocr-code-misses.json", async (c) => {
  const denied = await requirePermission(c, "sales-orders", "read");
  if (denied) return denied;
  try {
    const { pairs, summary } = await checkOcrCodeMisses(
      c.var.DB as unknown as Parameters<typeof checkOcrCodeMisses>[0],
    );
    return c.json({ success: true, summary, data: pairs });
  } catch (err) {
    console.error("[reports/ocr-code-misses.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

app.get("/compliance.json", async (c) => {
  // The Hookka (daily) Report sits under `dashboard` (lib/role-policy.ts).
  const denied = await requirePermission(c, "dashboard", "read");
  if (denied) return denied;
  try {
    const data = await buildComplianceCached(c, getOrgId(c));
    const seesCost = await hasPermission(c, "cost-ledger", "read");
    return c.json({ success: true, data: seesCost ? data : withoutCostCheck(data) });
  } catch (err) {
    console.error("[reports/compliance.json] failed:", err);
    return c.json({ success: false, error: "report generation failed" }, 500);
  }
});

/** The report for a reader without cost figures: the cost check is not part of
 *  it, so it is neither listed, counted nor reported as failed to run. */
export function withoutCostCheck(data: Record<string, unknown>): Record<string, unknown> {
  const counts = (data.counts ?? {}) as Record<string, number | null>;
  const unavailable = (data.unavailable ?? []) as { check: string }[];
  const failed = unavailable.some((u) => u.check === "cogsIssues");
  return {
    ...data,
    counts: {
      ...counts,
      cogsIssues: null,
      total: Number(counts.total ?? 0) - Number(counts.cogsIssues ?? 0),
      checksTotal: Number(counts.checksTotal ?? 0) - 1,
      checksRun: Number(counts.checksRun ?? 0) - (failed ? 0 : 1),
    },
    unavailable: unavailable.filter((u) => u.check !== "cogsIssues"),
    groups: { ...(data.groups as Record<string, unknown>), cogsIssues: [] },
  };
}

// Snapshot-cached + serve-stale wrapper around collectComplianceData (perf
// 2026-07-14). The Daily Report cold-computes ~6s over the whole order→
// delivery→invoice + procurement chain on EVERY open; nothing cached it. This
// serves the last-good report instantly and refreshes in the background so the
// page never blocks. The stored numbers are BYTE-IDENTICAL (same
// collectComplianceData) — only the timing of the recompute moves off the
// request path; a report is point-in-time so a ≤cron-interval-stale serve is
// expected behaviour, not a data change. Keyed by the SGT date so a new day
// always recomputes fresh; freshness tracks the transactional tables the report
// reads (probeMaxSourceUpdatedAt tolerates any that lack updated_at).
// warmComplianceReport (below, on the warm-lists cron) keeps today's key warm so
// the first open of the day never hits the 6s cold block.
const COMPLIANCE_SOURCE_TABLES = [
  "production_orders",
  "job_cards",
  "delivery_orders",
  "delivery_order_items",
  "sales_orders",
  "invoices",
  "purchase_orders",
  "purchase_invoices",
  "grns",
] as const;

const reportSnapshotTable = (tableName: string) =>
  onceSelfApply(tableName, [
    `CREATE TABLE IF NOT EXISTS ${tableName} (
       org_id        TEXT NOT NULL,
       cache_key     TEXT NOT NULL DEFAULT '',
       data          JSONB NOT NULL,
       built_from    TIMESTAMP NOT NULL,
       built_at      TIMESTAMP NOT NULL DEFAULT NOW(),
       refresh_count INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (org_id, cache_key)
     )`,
  ]);
export const ensureComplianceSnapshotTable = reportSnapshotTable("reports_compliance_snapshot");
export const ensureBriefSnapshotTable = reportSnapshotTable("reports_brief_snapshot");

async function buildComplianceCached(c: Context<Env>, orgId: string, swr = true, onBuild?: () => void) {
  const db = c.var.DB;
  const today = todayYmdSgt();
  await ensureComplianceSnapshotTable(db);
  const { withSnapshot } = await import("../lib/snapshot");
  return withSnapshot<Record<string, unknown>>(
    db,
    {
      tableName: "reports_compliance_snapshot",
      sourceTables: COMPLIANCE_SOURCE_TABLES as unknown as string[],
    },
    orgId,
    async () => {
      onBuild?.();
      // Stored under a new signature: never from Hyperdrive's 60 s cache (C29).
      return (await collectComplianceData(freshReads(db), today)) as unknown as Record<
        string,
        unknown
      >;
    },
    today,
    c,
    {
      staleWhileRevalidate: swr,
      // A report with a check that could not run is shown once, not kept for everyone.
      shouldStore: (d) => !(d.unavailable as unknown[] | undefined)?.length,
    },
  );
}

// Warm entry — called by the warm-lists cron so today's Daily Report is always
// pre-computed (no 6s cold block for the first opener of the day). No SWR: force
// compute-and-store on the off-request path.
export async function warmComplianceReport(
  c: Context<Env>,
  orgId: string,
): Promise<{ ok: boolean; rebuilt?: boolean }> {
  try {
    let rebuilt = false;
    await buildComplianceCached(c, orgId, false, () => (rebuilt = true));
    return { ok: true, rebuilt };
  } catch (e) {
    console.error("[warm] compliance failed:", e);
    return { ok: false };
  }
}

// Freshness sources for the HTML brief's snapshot — the tables
// collectBriefData reads.
const BRIEF_SOURCE_TABLES = [
  "production_orders",
  "job_cards",
  "schedule_proposals",
] as const;

/**
 * The HTML brief's data (includeAi: true), cached per (org, date).
 *
 * includeAi is TRUE, so the cached payload carries the Claude focus paragraph
 * and the display-only learning pass, exactly as the uncached route did.
 * buildBrief is read-only on this path (config proposals are explicitly not
 * emitted for GET), so caching it changes nothing but the cost.
 *
 * The cache_key keeps its `<date>|html` suffix even though the `<date>` key it
 * was written to avoid colliding with is now unused (the .json card that owned
 * it was deleted — see the header above). Changing the key would only orphan
 * every already-stored row for no gain.
 */
async function buildBriefHtmlCached(
  c: Context<Env>,
  orgId: string,
): Promise<ReturnType<typeof buildBrief> extends Promise<infer R> ? R : never> {
  const db = c.var.DB;
  const date = parseDateParam(c.req.query("date"), todayYmdSgt);
  await ensureBriefSnapshotTable(db);
  const { withSnapshot } = await import("../lib/snapshot");
  // The snapshot layer round-trips through JSON, so it is typed as a plain
  // record; cast back to the brief shape the renderer expects (same round-trip
  // the .json route already relies on).
  return (await withSnapshot<Record<string, unknown>>(
    db,
    {
      tableName: "reports_brief_snapshot",
      sourceTables: BRIEF_SOURCE_TABLES as unknown as string[],
    },
    orgId,
    async () => (await buildBrief(c, true)) as unknown as Record<string, unknown>,
    `${date}|html`,
    c,
    { staleWhileRevalidate: true },
  )) as unknown as ReturnType<typeof buildBrief> extends Promise<infer R> ? R : never;
}

// ---------------------------------------------------------------------------
// POST /api/internal/reports/efficiency-trigger — cron entry point.
// Auth: x-cron-secret header must match env.CRON_SECRET. No session check.
// ---------------------------------------------------------------------------

export const internal = new Hono<Env>();

async function authCron(c: {
  env: Env["Bindings"];
  req: { header(name: string): string | undefined };
  json: <T>(body: T, status?: number) => Response;
}): Promise<Response | null> {
  const expected = c.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    console.error("[reports/cron] CRON_SECRET unset or too short — refusing");
    return c.json({ ok: false, error: "service unavailable" }, 503);
  }
  const given = c.req.header("x-cron-secret") || "";
  if (!(await constantTimeEqual(given, expected))) {
    return c.json({ ok: false, error: "forbidden" }, 403);
  }
  return null;
}

// Exported for the Agent Console's "Run now" (routes/agent-console.ts) — the
// console triggers the SAME send path the cron uses, wrapped in an agent run.
export async function dispatchReport(
  c: { env: Env["Bindings"]; var: Env["Variables"]; req: { json(): Promise<unknown> } },
  kind: ReportKind,
  usageSink?: { tokensIn: number; tokensOut: number },
): Promise<{
  ok: boolean;
  date: string;
  sent: number;
  failed: number;
  errors?: string[];
}> {
  let body: { date?: string; to?: string | string[] } = {};
  try {
    body = (await c.req.json().catch(() => ({}))) as typeof body;
  } catch {
    body = {};
  }
  // Date resolution:
  //   - efficiency: previous working day (skip Sun + PH walking back from today).
  //     Monday 12pm → Saturday's report (not Sunday's empty one).
  //   - schedule / overdue: today (the cron only fires on working days, so
  //     today is by construction a working day — see cronGate).
  //   - body.date always wins as override (manual backfill).
  let date: string;
  if (typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
    date = body.date;
  } else if (kind === "efficiency") {
    const holidays = await loadPublicHolidays(c);
    date = previousWorkingDay(todayYmdSgt(), holidays);
  } else {
    date = todayYmdSgt();
  }
  const overrideTo = Array.isArray(body.to)
    ? body.to
    : typeof body.to === "string"
      ? body.to.split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  const recipients =
    overrideTo.length > 0 ? overrideTo : await resolveRecipients(c, kind);
  if (recipients.length === 0) {
    console.warn(`[reports/${kind}-trigger] no recipients — skipping send`);
    return { ok: false, date, sent: 0, failed: 0, errors: ["no recipients"] };
  }
  return runAndSendReport(c, kind, date, recipients, usageSink);
}

// Crons skip on Sundays + declared public holidays (kv_config['public_holidays']).
// Wei Siang's rule: "8am / 12pm only on working days — if it's a non-working
// day, don't send." Manual /send endpoints below intentionally bypass this so
// an operator can pull a report mid-Sunday from the UI if they need it.
async function cronGate(
  c: {
    env: Env["Bindings"];
    var: Env["Variables"];
    req: { header(n: string): string | undefined; json(): Promise<unknown> };
    json: <T>(body: T, status?: number) => Response;
  },
  kind: ReportKind,
): Promise<Response | null> {
  const authDenied = await authCron(c);
  if (authDenied) return authDenied;
  const skip = await nonWorkingDayReason(c);
  if (skip) {
    console.log(`[reports/${kind}-trigger] skipping — ${skip}`);
    return c.json({
      ok: true,
      skipped: true,
      reason: skip,
      sent: 0,
      failed: 0,
    });
  }
  // Switched off on Settings → Email Reports (BUG-36). Manual sends still work.
  if ((await loadReportSettings(c.var.DB))[kind]?.enabled === false) {
    console.log(`[reports/${kind}-trigger] skipping — disabled in Email Reports settings`);
    return c.json({ ok: true, skipped: true, reason: "disabled", sent: 0, failed: 0 });
  }
  return null;
}

internal.post("/efficiency-trigger", async (c) => {
  const gated = await cronGate(c, "efficiency");
  if (gated) return gated;
  return c.json(await dispatchReport(c, "efficiency"));
});

internal.post("/schedule-trigger", async (c) => {
  const gated = await cronGate(c, "schedule");
  if (gated) return gated;
  return c.json(await dispatchReport(c, "schedule"));
});

internal.post("/overdue-trigger", async (c) => {
  const gated = await cronGate(c, "overdue");
  if (gated) return gated;
  return c.json(await dispatchReport(c, "overdue"));
});

internal.post("/brief-trigger", async (c) => {
  const gated = await cronGate(c, "brief");
  if (gated) return gated;
  return c.json(await sendScheduled(c, "brief"));
});

// One automatic send. The brief also honours the Agent Console: a paused
// Production agent (or the global kill switch) silences it, and each send is
// recorded as an agent run. Manual /brief/send and the console's Run-now stay
// available (explicit human actions).
async function sendScheduled(c: Parameters<typeof dispatchReport>[0], kind: ReportKind) {
  if (kind !== "brief") return dispatchReport(c, kind);
  if (await isAgentPaused(c.var.DB, "PRODUCTION")) {
    console.log("[reports/brief-trigger] skipping — agent paused (Agent Console)");
    return { ok: true, skipped: "paused", sent: 0, failed: 0 };
  }
  return recordAgentRun(c.var.DB, "production-brief", async (run) => {
    const sink = { tokensIn: 0, tokensOut: 0 };
    const res = await dispatchReport(c, "brief", sink);
    run.addTokens(sink.tokensIn, sink.tokensOut);
    run.setSummary(`${res.date} · sent ${res.sent} · failed ${res.failed}`);
    return res;
  });
}

// POST /api/internal/reports/due-trigger — the 15-minute tick of
// agent-heartbeat-worker (fallback: daily-reports.yml). Sends every report whose schedule on
// Settings → Email Reports has a send time that has come due and not gone out.
internal.post("/due-trigger", async (c) => {
  const authDenied = await authCron(c);
  if (authDenied) return authDenied;
  const skip = await nonWorkingDayReason(c);
  if (skip) return c.json({ ok: true, skipped: true, reason: skip, results: {} });
  const [settings, lastSent] = await Promise.all([
    loadReportSettings(c.var.DB),
    loadLastSent(c.var.DB),
  ]);
  const now = new Date();
  // First run on this database: record what the old fixed crons already sent
  // today instead of sending it again (see seedLastSent).
  const seeded = seedLastSent(settings, lastSent, now);
  if (seeded.length > 0) await saveLastSent(c.var.DB, lastSent);
  const results: Partial<Record<ReportKind, unknown>> = {};
  for (const kind of REPORT_KINDS) {
    if (seeded.includes(kind)) continue;
    if (settings[kind]?.enabled === false) continue;
    const slot = dueSlot(kind, settings[kind], now, lastSent[kind]);
    if (!slot) continue;
    // Marked before sending: a failed send is not retried, rather than risk
    // emailing the same report twice.
    lastSent[kind] = slot;
    await saveLastSent(c.var.DB, lastSent);
    results[kind] = await sendScheduled(c, kind);
  }
  return c.json({ ok: true, results });
});

// ---------------------------------------------------------------------------
// Settings → Email Reports (BUG-36): per-report on/off + PIC list + schedule.
//   GET  /api/reports/settings  → { settings, fallback }
//        `fallback` is who an UNCONFIGURED report goes to today, so the page
//        can prefill instead of showing an empty list.
//   PUT  /api/reports/settings  body = { brief?: {enabled, recipients[],
//        frequency, times[], weekday, monthDay}, ... }
// SUPER_ADMIN only: the lists are staff emails.
// ---------------------------------------------------------------------------
app.get("/settings", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const [settings, fallback] = await Promise.all([
    loadReportSettings(c.var.DB),
    legacyRecipients(c),
  ]);
  return c.json({ success: true, data: { kinds: REPORT_KINDS, settings, fallback } });
});

app.put("/settings", async (c) => {
  const denied = requireSuperAdmin(c);
  if (denied) return denied;
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return c.json({ success: false, error: "Invalid JSON" }, 400);
  }
  const bad = invalidEmailsIn(body);
  if (bad.length > 0) {
    return c.json({ success: false, error: `Not a valid email: ${bad.join(", ")}` }, 400);
  }
  // Merge so saving one card never wipes another report's settings.
  const next = { ...(await loadReportSettings(c.var.DB)), ...normalizeReportSettings(body) };
  await saveReportSettings(c.var.DB, next);
  return c.json({ success: true, data: next });
});

// Manual send-now endpoints for schedule + overdue (parallel to /efficiency/send).
app.post("/schedule/send", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  return c.json(await dispatchReport(c, "schedule"));
});
app.post("/overdue/send", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  return c.json(await dispatchReport(c, "overdue"));
});

// ---------------------------------------------------------------------------
// Shared engine — collect the figures, then put a notice in the app for each
// person on the report's list, linking to the report page. Nothing is emailed.
// One switch on `kind` keeps the cron + manual-send paths DRY.
// ---------------------------------------------------------------------------

async function runAndSendReport(
  c: { env: Env["Bindings"]; var: Env["Variables"] },
  kind: ReportKind,
  date: string,
  recipients: string[],
  usageSink?: { tokensIn: number; tokensOut: number },
): Promise<{
  ok: boolean;
  date: string;
  sent: number;
  failed: number;
  errors?: string[];
}> {
  let title: string;
  let message: string;

  if (kind === "brief") {
    // Morning Brief (Production Agent Phase 1): today's plan + CNC queue +
    // overdue + yesterday's actuals + drift + optional AI focus.
    const holidays = await loadPublicHolidays(c);
    const prev = previousWorkingDay(date, holidays);
    const data = await collectBriefData(
      c.var.DB,
      date,
      prev,
      // Per-agent RM budget (owner: RM150/agent/month) — at the limit the
      // brief still runs, only its AI-focus paragraph is skipped.
      await llmKeyIfBudgetAllows(
        c.var.DB,
        (c.env as { ANTHROPIC_API_KEY?: string }).ANTHROPIC_API_KEY,
        "PRODUCTION",
      ),
      // The daily run IS the learning loop's canonical run: full learning
      // sections + permission to raise config proposals for sustained drift.
      { learning: true, emitConfigProposals: true, usageSink },
    );
    title = `Production Morning Brief — ${date}`;
    message = `${data.overdue.totals.salesOrders} sales orders overdue. Open the brief for today's plan and yesterday's output.`;
  } else if (kind === "efficiency") {
    const data = await collectEfficiencyData(c.var.DB, date);
    title = `Production Efficiency — ${date}`;
    message = `${data.totals.efficiencyPct}% overall. Open the report to see each worker and department.`;
  } else if (kind === "schedule") {
    const data = await collectScheduleData(c.var.DB, date);
    title = `Today's Production Orders — ${date}`;
    message = `${data.totals.jobCards} job cards, ${data.totals.quantity} units planned. Open the report to see the list.`;
  } else {
    const data = await collectOverdueData(c.var.DB, date);
    title = `Overdue Orders — ${date}`;
    message = data.totals.salesOrders === 0
      ? "No sales orders are overdue."
      : `${data.totals.salesOrders} sales orders overdue, the oldest by ${data.totals.worstDays} days. Open the report to see the list.`;
  }

  const { users, unreached } = await noticeUsersByAddress(c.var.DB, recipients);
  await addNotice(c.var.DB, users, {
    type: "PRODUCTION",
    title,
    message,
    link: `/reports/daily?kind=${kind}&date=${date}`,
  });
  const errors = unreached.map((e) => `${e}: no active account in the ERP`);
  return {
    ok: errors.length === 0,
    date,
    sent: users.length,
    failed: errors.length,
    ...(errors.length > 0 ? { errors } : {}),
  };
}
