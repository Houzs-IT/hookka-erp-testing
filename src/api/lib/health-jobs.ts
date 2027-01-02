// ---------------------------------------------------------------------------
// Lights of the health report (health-hub.ts) for work nobody is watching:
// incoming email, sign-out notices to the company chat, the ledger, the backup,
// phone notices and sister-company orders.
//
// Each says what it compared. What has not been measured reads "Not measured" and
// is never green; a job that leaves no note for its own limit turns yellow, also
// when it never left one. Everything here only reads.
// ---------------------------------------------------------------------------
import type { HubCheck } from "./health-hub";
import { waitingNotices } from "./connect-notify";
import { HRMS_MIN_KEY_LENGTH } from "./hrms-push";
import { findMirrorsMissing } from "./intercompany-mirror-create";
import { readJob, readPush, type JobNote, type PushDay } from "./job-notes";

/** The last clock-record push to Houzs HRMS, as agent_runs noted it (routes/hrms-sync.ts). */
export interface HrmsPushRun {
  /** When the last run started; null = it has never run since the key was set. */
  at: string | null;
  status: "ok" | "error" | "running" | string;
  summary: string | null;
  error: string | null;
}

/** null in any field means "could not be read", never "nothing there". */
export interface JobSignals {
  mailIn: { note: JobNote; filesNotSaved: number } | "off" | null;
  chatNotices: { waiting: number; oldestMinutes: number } | "off" | null;
  ledger: { note: JobNote; missing: number } | null;
  backup: JobNote | null;
  /** `reminder` null: the key of the clock reminder is not set, so nobody uses it. */
  push: { reminder: JobNote | null; today: PushDay } | "off" | null;
  /** `off`: switched off; `unused`: no order was ever copied to a sister company. */
  sister: { missing: number } | "off" | "unused" | null;
  /** Clock records to Houzs HRMS; left out = an older caller that did not read it. */
  hrmsPush?: HrmsPushRun | "off" | null;
}

const HOUR = 3_600_000;
// Cloudflare hands over each mail as it comes, so a quiet day leaves no note. Silence says
// something only while people are at work: two full office days, so that a night, a weekend
// or one public holiday stays quiet.
const MAIL_IN_QUIET_OFFICE_H = 18;
const MYT_MS = 8 * HOUR;
const OFFICE_FROM_H = 9;
const OFFICE_TO_H = 18;
// Both run once a night: one missed night and half a day.
const NIGHTLY_LATE_H = 36;
// 08:00 and 18:00 in Malaysia: the longest normal gap is 14 hours.
const REMINDER_LATE_H = 20;
const NOTICE_LATE_MIN = 15;
/** Below this many failed phone notices a proportion says nothing. */
const PUSH_FAILED_MIN = 5;
/** An invoice gets one night to reach the ledger by itself. */
const LEDGER_GRACE_H = 36;
/** Older orders are not looked at: they may be from before the company was set up as a sister. */
export const SISTER_DAYS = 30;
// The push runs every 30 minutes from the agent heartbeat: four missed runs is no blip.
const HRMS_PUSH_LATE_MIN = 120;

export function age(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  if (minutes < 2880) return `${Math.round(minutes / 60)} hours`;
  return `${Math.round(minutes / 1440)} days`;
}

export const unread = (key: string, label: string): HubCheck => ({
  key,
  label,
  value: "Not read",
  status: "warning",
  summary: "Could not be checked this time. If this stays, IT should look at the database and the server logs.",
});

type Base = { key: string; label: string };

/** Late, or never seen: null when the job is on time. */
function lateness(base: Base, note: JobNote, limitH: number, late: string, nowMs: number): HubCheck | null {
  const since = Math.round((nowMs - Date.parse(note.at ?? note.since)) / 60_000);
  if (since > limitH * 60) {
    return { ...base, value: note.at ? `Last time ${age(since)} ago` : `Not seen for ${age(since)}`, status: "warning", summary: late };
  }
  return note.at ? null : { ...base, value: "Not measured", status: "off", summary: "Not measured yet: it has not run since this check was added." };
}

/** Hours between two moments that fall on Monday to Friday, 9 am to 6 pm in Malaysia. */
export function officeHours(fromMs: number, toMs: number): number {
  const from = fromMs + MYT_MS;
  const to = toMs + MYT_MS;
  let total = 0;
  for (let day = Math.floor(from / (24 * HOUR)) * 24 * HOUR; day < to; day += 24 * HOUR) {
    const weekday = new Date(day).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    total += Math.max(0, Math.min(to, day + OFFICE_TO_H * HOUR) - Math.max(from, day + OFFICE_FROM_H * HOUR));
  }
  return total / HOUR;
}

function mailInCheck(s: JobSignals["mailIn"], nowMs: number): HubCheck {
  const base = { key: "mail_in", label: "Incoming email" };
  if (s === "off") return { ...base, value: "Not set up", status: "off", summary: "The key for incoming email is not set, so no email comes into Mail Center." };
  if (!s) return unread(base.key, base.label);
  if (s.filesNotSaved > 0) {
    return {
      ...base,
      value: `${s.filesNotSaved} file${s.filesNotSaved === 1 ? "" : "s"} not saved`,
      status: "warning",
      summary: "A file that came with an email is not in the system. Open the email in Mail Center, get the file from the mailbox or the sender, then archive the email.",
    };
  }
  const last = Date.parse(s.note.at ?? s.note.since);
  const ago = age(Math.round((nowMs - last) / 60_000));
  if (officeHours(last, nowMs) > MAIL_IN_QUIET_OFFICE_H) {
    return {
      ...base,
      value: s.note.at ? `Last email ${ago} ago` : `None for ${ago}`,
      status: "warning",
      summary: "No email has come in for two office days. Over a long holiday this is normal. Otherwise send a test email to a company address; if it does not show in Mail Center, IT looks at Email Routing in Cloudflare.",
    };
  }
  if (!s.note.at) return { ...base, value: "Not measured", status: "off", summary: "No email has come in since this check was added." };
  return { ...base, value: `Last email ${ago} ago`, status: "ok", summary: "Email comes in, and every file that came with it is saved." };
}

function noticesCheck(s: JobSignals["chatNotices"]): HubCheck {
  const base = { key: "chat_sign_out", label: "Sign-out notices to the chat" };
  if (s === "off") return { ...base, value: "Not set up", status: "off", summary: "The key for the company chat is not set, so the chat is not told about changed passwords." };
  if (!s) return unread(base.key, base.label);
  const late = s.waiting > 0 && s.oldestMinutes >= NOTICE_LATE_MIN;
  return {
    ...base,
    value: `${s.waiting} waiting`,
    status: late ? "warning" : "ok",
    summary: late
      ? `The chat has not accepted a notice for ${age(s.oldestMinutes)}: somebody with a changed password or a closed account may still be signed in there. It is sent again every 5 minutes.`
      : "The chat was told about every changed password and closed account.",
  };
}

function ledgerCheck(s: JobSignals["ledger"], nowMs: number): HubCheck {
  const base = { key: "ledger", label: "Purchase invoices in the ledger" };
  if (!s) return unread(base.key, base.label);
  if (s.missing > 0) {
    return {
      ...base,
      value: `${s.missing} not in the ledger`,
      status: "warning",
      summary: `${s.missing} purchase invoice(s) are confirmed but not in the ledger. Open Purchase Invoices and press Post to GL; if some stay, tell IT.`,
    };
  }
  return lateness(base, s.note, NIGHTLY_LATE_H, "All invoices are in the ledger, but the nightly check has not finished. IT: look at the nightly-pi-gl-backfill run on GitHub.", nowMs)
    ?? { ...base, value: "All there", status: "ok", summary: "Every confirmed purchase invoice is in the ledger." };
}

function backupCheck(note: JobSignals["backup"], nowMs: number): HubCheck {
  const base = { key: "backup", label: "Daily backup" };
  if (!note) return unread(base.key, base.label);
  const mb = Math.round((note.facts?.bytes ?? 0) / 1024 ** 2);
  return lateness(base, note, NIGHTLY_LATE_H, "No complete backup was made. IT: look at the Daily Postgres Backup run on GitHub.", nowMs)
    ?? { ...base, value: `${mb} MB`, status: "ok", summary: `The last backup was uploaded whole: ${note.facts?.parts ?? 0} parts, each checked for its size. Restoring it is not tested here.` };
}

function pushCheck(s: JobSignals["push"], nowMs: number): HubCheck {
  const base = { key: "phone_notices", label: "Phone notices" };
  if (s === "off") return { ...base, value: "Not set up", status: "off", summary: "The keys for phone notices are not set, so no reminder or announcement reaches a phone." };
  if (!s) return unread(base.key, base.label);
  const { sent, failed } = s.today;
  if (failed >= PUSH_FAILED_MIN && failed >= sent) {
    return { ...base, value: `${failed} failed, ${sent} sent`, status: "warning", summary: "Most phone notices failed today. IT: look for \"push/send\" in the server log and check the keys for phone notices." };
  }
  return (s.reminder && lateness(base, s.reminder, REMINDER_LATE_H, "The clock-in and clock-out reminder did not run. IT: look at the timer worker and its key for phone notices.", nowMs))
    || { ...base, value: `${sent} sent, ${failed} failed`, status: "ok", summary: s.reminder ? "The clock reminders run, and phone notices go out." : "Phone notices go out. The clock reminder is not set up." };
}

function sisterCheck(s: JobSignals["sister"]): HubCheck {
  const base = { key: "sister_orders", label: "Orders to a sister company" };
  if (s === "off") return { ...base, value: "Off", status: "off", summary: "Copying a purchase order to the sister company is switched off in Settings." };
  if (s === "unused") return { ...base, value: "Not in use", status: "off", summary: "No purchase order was ever copied to a sister company. This starts to be watched with the first one." };
  if (!s) return unread(base.key, base.label);
  return s.missing > 0
    ? {
        ...base,
        value: `${s.missing} without a sales order`,
        status: "warning",
        summary: `${s.missing} purchase order(s) to a sister company in the last ${SISTER_DAYS} days have no sales order there. Tell that company; IT checks why the copy was not made.`,
      }
    : { ...base, value: "All there", status: "ok", summary: `Every purchase order to a sister company in the last ${SISTER_DAYS} days has its sales order.` };
}

/** "sent 12: saved 3, updated 1, already there 8, rejected 0" (hrmsPushSummary) read back as figures. */
export function hrmsPushFigures(summary: string | null): { saved: number; updated: number; rejected: number } | null {
  const m = /saved (\d+), updated (\d+), already there \d+, rejected (\d+)/.exec(summary ?? "");
  return m ? { saved: Number(m[1]), updated: Number(m[2]), rejected: Number(m[3]) } : null;
}

function hrmsPushCheck(s: JobSignals["hrmsPush"], nowMs: number): HubCheck | null {
  if (s === undefined) return null;
  const base = { key: "hrms_clock_push", label: "Clock records to HRMS" };
  if (s === "off") return { ...base, value: "Not set up", status: "off", summary: "The key for sending clock records to Houzs HRMS is not set, so no clock record leaves here." };
  if (!s) return unread(base.key, base.label);
  if (!s.at) return { ...base, value: "Not measured", status: "off", summary: "Not measured yet: the push has not run since this check was added." };
  const since = Math.round((nowMs - Date.parse(s.at)) / 60_000);
  if (since > HRMS_PUSH_LATE_MIN) {
    return {
      ...base,
      value: `Last run ${age(since)} ago`,
      status: "warning",
      summary: "The clock-record push to Houzs HRMS runs every 30 minutes and has stopped. IT: look at the agent heartbeat worker and its hrms-attendance-push run.",
    };
  }
  if (s.status === "error") {
    return {
      ...base,
      value: "Failed",
      status: "warning",
      summary: `The last push to Houzs HRMS failed${s.error ? `: ${s.error.slice(0, 120)}` : ""}. IT: check the HRMS key and whether HRMS answers.`,
    };
  }
  const f = hrmsPushFigures(s.summary);
  if (f && f.rejected > 0) {
    return {
      ...base,
      value: `${f.rejected} rejected`,
      status: "warning",
      summary: `HRMS rejected ${f.rejected} clock record(s) in the last push. HR: check the workers' HRMS employee numbers; the reasons are on the Agents page.`,
    };
  }
  return {
    ...base,
    value: f ? `Saved ${f.saved}, updated ${f.updated}` : "Running",
    status: "ok",
    summary: "Clock records go to Houzs HRMS every 30 minutes, and HRMS rejected none in the last push.",
  };
}

/** Nothing when the caller did not ask for these (a test, or an older caller). */
export function jobChecks(s: JobSignals | undefined, nowMs: number): HubCheck[] {
  if (!s) return [];
  const hrms = hrmsPushCheck(s.hrmsPush, nowMs);
  return [
    mailInCheck(s.mailIn, nowMs),
    noticesCheck(s.chatNotices),
    ledgerCheck(s.ledger, nowMs),
    backupCheck(s.backup, nowMs),
    pushCheck(s.push, nowMs),
    sisterCheck(s.sister),
    ...(hrms ? [hrms] : []),
  ];
}

type JobEnv = { SESSION_CACHE: KVNamespace; CONNECT_LOGIN_KEY?: string; VAPID_PUBLIC_KEY?: string; VAPID_PRIVATE_KEY?: string; MAIL_INBOUND_SECRET?: string; PUSH_CRON_SECRET?: string; HRMS_ATTENDANCE_KEY?: string };

async function attempt<T>(name: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    console.warn(`[health-jobs] ${name} not read:`, e instanceof Error ? e.message : String(e));
    return null;
  }
}

const count = async (stmt: D1PreparedStatement): Promise<number> => {
  const n = Number((await stmt.first<{ n: number | string }>())?.n);
  if (!Number.isFinite(n)) throw new Error("no count returned");
  return n;
};

export async function readJobSignals(db: D1Database, env: JobEnv, now: Date): Promise<JobSignals> {
  const kv = env.SESSION_CACHE;
  const nowIso = now.toISOString();
  const before = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();
  // One after the other: this site holds one database connection.
  return {
    mailIn: !(env.MAIL_INBOUND_SECRET ?? "").trim() ? "off" : await attempt("incoming email", async () => ({
      note: await readJob(kv, "mail-in", nowIso),
      filesNotSaved: await count(db.prepare(
        `SELECT COUNT(*) AS n FROM email_attachments a
           JOIN email_messages m ON m.id = a.message_id
           JOIN email_threads t ON t.id = m.thread_id
          WHERE COALESCE(a.storage_path, '') = '' AND t.status <> 'closed' AND t.trashed_at IS NULL`,
      )),
    })),
    chatNotices: !(env.CONNECT_LOGIN_KEY ?? "").trim() ? "off" : await attempt("sign-out notices", async () => {
      const waiting = await waitingNotices(kv);
      return { waiting: waiting.length, oldestMinutes: waiting[0] ? Math.round((now.getTime() - Date.parse(waiting[0].at)) / 60_000) : 0 };
    }),
    ledger: await attempt("ledger", async () => ({
      note: await readJob(kv, "ledger", nowIso),
      // The same rule as the nightly posting (backfillPiGlPostings in routes/purchase-invoices.ts).
      missing: await count(db.prepare(
        `SELECT COUNT(*) AS n FROM purchase_invoices p
          WHERE p.org_id = 'hookka' AND p.status NOT IN ('DRAFT','CANCELLED')
            AND LOWER(COALESCE(CAST(p.is_opening AS TEXT), '0')) NOT IN ('1','true','t')
            AND COALESCE(p.created_at, '') < ?
            AND NOT EXISTS (SELECT 1 FROM ledger_journal_entries l
                             WHERE l.org_id = p.org_id AND l.source_type = 'purchase_invoice' AND l.source_id = p.id)`,
      ).bind(before(LEDGER_GRACE_H))),
    })),
    backup: await attempt("backup", () => readJob(kv, "backup", nowIso)),
    push: !env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY ? "off" : await attempt("phone notices", async () => ({
      reminder: (env.PUSH_CRON_SECRET ?? "").trim() ? await readJob(kv, "clock-reminder", nowIso) : null,
      today: await readPush(kv, nowIso),
    })),
    sister: await attempt("sister-company orders", async () => {
      // A minute for the copy that is being made right now.
      const missing = await findMirrorsMissing(db, before(SISTER_DAYS * 24), new Date(now.getTime() - 60_000).toISOString());
      return typeof missing === "string" ? missing : { missing };
    }),
    // The same key rule as the push itself (hrms-push.ts): shorter keys never send.
    hrmsPush: (env.HRMS_ATTENDANCE_KEY ?? "").trim().length < HRMS_MIN_KEY_LENGTH ? "off" : await attempt("clock records to HRMS", async () => {
      const r = await db
        .prepare("SELECT started_at, status, summary, error FROM agent_runs WHERE agent = 'hrms-attendance-push' ORDER BY started_at DESC LIMIT 1")
        .first<Record<string, unknown>>();
      if (!r) return { at: null, status: "none", summary: null, error: null };
      const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
      // The adapter may hand the row back camelCased; read both spellings.
      return { at: s(r.started_at ?? r.startedAt), status: s(r.status) ?? "", summary: s(r.summary), error: s(r.error) };
    }),
  };
}
