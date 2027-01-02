// ---------------------------------------------------------------------------
// The details behind Hookka's report to the IT Hub (health-hub.ts): the lists IT
// reads to find a problem. Sent after the report with the same key, the newest copy
// is the only one the hub keeps.
//
// The five-minute report has already read nearly everything here. What is added:
// five grouped questions to the measurements (Analytics Engine, not our database),
// GitHub, and two light reads of the database, kept in KV: failed sign-ins for half
// an hour, the largest tables for one night. Neither is asked while the database is
// slow or down.
//
// A list that could not be read says so and is never green. No name, email address,
// document number or amount leaves here: a person is an account number or a count, a
// network address loses its last part, a path loses its ids.
// ---------------------------------------------------------------------------
import { maskPath, type FreezeStart } from "../../lib/freeze-cause";
import type { KeyProbeResult } from "../../lib/key-probe";
import { normalise, titleForPath } from "../../lib/route-titles";
import type { SlowTimes } from "../../lib/slow-times";
import { auditTsNear } from "./audit-window";
import { maskRoute, scrubError, SLOW_MS, TIMER_JOBS, type HubCheck, type HubHealthReport, type HubSignals } from "./health-hub";
import type { AskMeasurements } from "./slow-times-read";

export type DetailStatus = HubCheck["status"] | "not_measured";
type Row = Record<string, string | number | boolean | null>;
export interface DetailSection {
  status: DetailStatus;
  summary: string;
  read_at: string | null;
  total: number;
  rows: Row[];
}
export type HealthDetails = { time: string; sections: Record<string, DetailSection> };

const ROWS_MAX = 100;
const SEND_TIMEOUT_MS = 10_000;
const READ_TIMEOUT_MS = 4_000;
/** An answer slower than this: the database has enough to do. */
const SLOW_ANSWER_MS = 1_000;
const SLOW_QUESTION_MS = 3_000;
const DAY_MS = 86_400_000;

const RANKS: Record<DetailStatus, number> = { off: 0, ok: 1, not_measured: 2, warning: 3, critical: 4 };
const worst = (all: DetailStatus[]): DetailStatus => all.reduce((a, b) => (RANKS[b] > RANKS[a] ? b : a), "off");
const needsLook = (r: { status: DetailStatus }) => RANKS[r.status] >= RANKS.not_measured;
const text = (v: unknown): string => String(v ?? "").trim();
const num = (v: unknown): number => Number(v) || 0;
const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
/** The measurements keep UTC as "YYYY-MM-DD HH:MM:SS". */
const isoOf = (at: unknown): string | null => {
  const s = text(at);
  const t = s ? Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** An error text without addresses, tokens, telephone and document numbers, or amounts. */
const safeText = (raw: unknown): string =>
  scrubError(raw)
    .replace(/\b[A-Z]{2,8}-[A-Z\d-]*\d[A-Z\d-]*/g, "[document]")
    .replace(/\bRM\s?\d[\d,.]*/gi, "[amount]")
    .replace(/(?<![\w-])\+?\d(?:[ -]?\d){7,}(?![\w-])/g, "[number]");

const unread = (why: string): DetailSection => ({ status: "not_measured", summary: why, read_at: null, total: 0, rows: [] });
const section = (status: DetailStatus, summary: string, readAt: string, rows: Row[], total = rows.length): DetailSection => ({ status, summary, read_at: readAt, total, rows: rows.slice(0, ROWS_MAX) });

/** A light of the report that says it was not read, or not measured yet, is no warning and no "off" here. */
function statusOf(c: HubCheck | undefined): DetailStatus {
  if (!c || c.value === "Not read" || c.value === "Not measured") return "not_measured";
  return c.status;
}

export function shortAddress(ip: string): string {
  if (!ip) return "Network not known";
  return ip.includes(":") ? `${ip.split(":").slice(0, 3).join(":")}:*` : ip.replace(/\.\d+$/, ".*");
}

// ── Lists made from what the report already read ─────────────────────────────

type Checks = Map<string, HubCheck>;

function jobsSection(checks: Checks, s: HubSignals, readAt: string): DetailSection {
  const row = (key: string, name: string, lastAt: string | null = null) => {
    const c = checks.get(key);
    return { name, status: statusOf(c), note: c?.summary ?? "Not read this time.", last_at: lastAt, last_good_at: null as string | null };
  };
  const jobs = s.jobs;
  const mail = jobs?.mailIn && jobs.mailIn !== "off" ? jobs.mailIn.note.at : null;
  const reminder = jobs?.push && jobs.push !== "off" ? jobs.push.reminder?.at ?? null : null;
  const hrms = jobs?.hrmsPush && jobs.hrmsPush !== "off" ? jobs.hrmsPush : null;
  const rows = [
    row("background", "Work every 5 minutes", s.background?.at ?? null),
    row("mail_in", "Bringing in email", mail),
    row("ledger", "Purchase invoices into the ledger, every night", jobs?.ledger?.note.at ?? null),
    row("phone_notices", "Clock reminders and phone notices", reminder),
    ...(jobs?.hrmsPush !== undefined ? [row("hrms_clock_push", "Clock records to Houzs HRMS, every 30 minutes", hrms?.at ?? null)] : []),
    row("finished_goods", "Finished orders into stock"),
  ].sort((a, b) => RANKS[b.status] - RANKS[a.status]);
  const wrong = rows.filter(needsLook).length;
  return section(worst(rows.map((r) => r.status)), wrong ? `${wrong} of ${rows.length} jobs need a look` : "The jobs are on time", readAt, rows);
}

/** What goes to or comes from somebody else. Nothing is closed from the hub: each has its own place here. */
function transfersSection(checks: Checks, s: HubSignals, readAt: string): DetailSection {
  const jobs = s.jobs;
  const notices = jobs?.chatNotices && jobs.chatNotices !== "off" ? jobs.chatNotices : null;
  const mailIn = jobs?.mailIn && jobs.mailIn !== "off" ? jobs.mailIn : null;
  const sister = jobs?.sister && typeof jobs.sister === "object" ? jobs.sister : null;
  const row = (key: string, label: string, handledBy: string, figures: Partial<Record<"open" | "waiting" | "oldest_waiting_min" | "failed" | "refused", number | null>>, lastGoodAt: string | null = null) => {
    const c = checks.get(key);
    return {
      key, label, status: statusOf(c), note: c?.summary ?? "Not read this time.", handled_by: handledBy, can_close: false,
      open: figures.open ?? null, waiting: figures.waiting ?? null, oldest_waiting_min: figures.oldest_waiting_min ?? null,
      failed: figures.failed ?? null, refused: figures.refused ?? null, older: null, last_good_at: lastGoodAt,
    };
  };
  const rows = [
    row("email", "Outgoing email", "Office, in Mail Center", s.emails ? { open: s.emails.failedOpen + s.emails.withoutFile, waiting: s.emails.waiting, oldest_waiting_min: s.emails.oldestMinutes, failed: s.emails.failedOpen } : {}),
    row("mail_in", "Incoming email", "Office, in Mail Center", mailIn ? { open: mailIn.filesNotSaved } : {}, mailIn?.note.at ?? null),
    row("chat_sign_out", "Sign-out notices to the company chat", "IT", notices ? { open: 0, waiting: notices.waiting, oldest_waiting_min: notices.oldestMinutes } : {}),
    row("sister_orders", "Orders to a sister company", "Purchasing", sister ? { open: sister.missing } : {}),
    row("scans", "Document scanning (AI)", "The person who uploaded", s.scans ? { open: s.scans.failed24h, waiting: s.scans.waiting, oldest_waiting_min: s.scans.oldestMinutes, failed: s.scans.failed24h } : {}),
    row("history", "Change history records", "IT", s.history ? { open: s.history.givenUp, waiting: s.history.unsaved - s.history.givenUp, oldest_waiting_min: s.history.oldestMinutes, refused: s.history.givenUp } : {}),
  ].sort((a, b) => RANKS[b.status] - RANKS[a.status]);
  const wrong = rows.filter(needsLook).length;
  return section(worst(rows.map((r) => r.status)), wrong ? `${wrong} of ${rows.length} transfers need a look` : "Every transfer is working", readAt, rows);
}

function itemsSection(s: HubSignals, readAt: string): DetailSection {
  const items = s.transferItems;
  if (!items) return unread("What was not sent could not be read");
  const open = (s.emails?.failedOpen ?? 0) + (s.scans?.failed24h ?? 0) + (s.history?.givenUp ?? 0);
  return section(
    items.length ? "warning" : "ok",
    `${Math.max(open, items.length)} not sent`,
    readAt,
    items.map((p) => ({ transfer: p.transfer, what: p.what, status: "Failed", reason: safeText(p.error), at: p.at || null })),
    Math.max(open, items.length),
  );
}

export function servicesSection(keys: KeyProbeResult[] | null, measuring: boolean | null, readAt: string): DetailSection {
  if (!keys) return unread("The outside services could not be asked");
  const LOOK: Record<KeyProbeResult["verdict"], { status: DetailStatus; value: string }> = {
    ok: { status: "ok", value: "Key accepted" },
    refused: { status: "critical", value: "Key refused" },
    "no-answer": { status: "warning", value: "No answer" },
    "not-set": { status: "off", value: "Not set up" },
  };
  const rows: (Row & { status: DetailStatus })[] = [
    ...keys.map((k) => ({ name: k.label, ...LOOK[k.verdict], note: k.verdict === "ok" ? "Asked with a harmless read" : k.note, last_at: null })),
    {
      name: "Speed and error measuring (Cloudflare)",
      status: measuring === null ? "not_measured" : measuring ? "ok" : "off",
      value: measuring === null ? "" : measuring ? "Answers" : "Not set up",
      note: measuring === null ? "Could not be read this time" : "",
      last_at: null,
    },
  ];
  const wrong = rows.filter(needsLook).length;
  return section(worst(rows.map((r) => r.status)), wrong ? `${wrong} of ${rows.length} services need a look` : "Every service that is set up answers", readAt, rows);
}

// ── GitHub: the backup and the jobs that run there ───────────────────────────

export type GithubJobs = {
  configured: boolean;
  error?: string;
  runs: { name: string; status: string; conclusion: string | null; at: string }[];
  failing?: { name: string; consecutive: number; since: string }[];
  unread?: string[];
};

const RUN_WORDS: Record<string, string> = { success: "The last run finished", cancelled: "The last run was cancelled", skipped: "The last run had nothing to do" };

export function backupsSection(checks: Checks, s: HubSignals, github: GithubJobs | null, readAt: string): DetailSection {
  const c = checks.get("backup");
  const rows: (Row & { status: DetailStatus })[] = [
    { name: "Daily backup", status: statusOf(c), note: c?.summary ?? "Not read this time.", last_at: s.jobs?.backup?.at ?? null },
  ];
  if (!github || github.error) rows.push({ name: "Jobs on GitHub", status: "not_measured", note: "GitHub did not answer, so the other jobs are not known.", last_at: null });
  else if (!github.configured) rows.push({ name: "Jobs on GitHub", status: "off", note: "Not connected: the key for reading GitHub is not set.", last_at: null });
  else {
    const failing = new Map((github.failing ?? []).map((w) => [w.name, w]));
    const last = new Map<string, GithubJobs["runs"][number]>();
    // Newest first, and one that is still running has not said anything yet.
    for (const r of github.runs) if (r.status === "completed" && !last.has(r.name)) last.set(r.name, r);
    for (const w of failing.values()) {
      rows.push({ name: w.name, status: "warning", note: `Failed ${counted(w.consecutive, "time")}${w.since ? ` since ${w.since.slice(0, 10)}` : ""}, and has not finished since.`, last_at: isoOf(last.get(w.name)?.at) });
    }
    // Its newest run may be a cancelled one, which says nothing about a failure before it.
    const unread = (github.unread ?? []).filter((name) => last.get(name)?.conclusion !== "success");
    for (const name of unread) rows.push({ name, status: "not_measured", note: "It failed before. Its last result could not be read.", last_at: null });
    for (const r of last.values()) {
      if (failing.has(r.name) || unread.includes(r.name)) continue;
      const bad = !RUN_WORDS[r.conclusion ?? ""];
      rows.push({ name: r.name, status: bad ? "warning" : "ok", note: RUN_WORDS[r.conclusion ?? ""] ?? "The last run failed", last_at: isoOf(r.at) });
    }
  }
  const wrong = rows.find(needsLook);
  return section(worst(rows.map((r) => r.status)), wrong ? `${wrong.name}: ${wrong.note}` : "The last backup is good", readAt, rows);
}

// ── The measurements: errors, slow and failed calls, freezes, slow questions ──

export type Measured = {
  errors: Row[] | null;
  errorsTotal: number;
  /** Which of the questions got no answer, in words. */
  missing: string[];
  slowSql: { route: string; op: string; sql: string; n: number; avgMs: number; worstMs: number; at: string | null }[] | null;
  /** The pages' own calls of 24 hours by status code; "0" = no answer ever came. null = not read. */
  callStatuses: { status: string; count: number; at: string | null }[] | null;
  /** How fast the pages open: LCP, FCP, TTFB and friends over 24 hours. null = not read. */
  fePerf: { metric: string; count: number; avgMs: number; worstMs: number }[] | null;
};

const YESTERDAY = "timestamp > NOW() - INTERVAL '1' DAY";
type Found = { kind: string; place: string; message: string; count: number; who: Set<string>; worstMs: number; last_at: string | null };
type Say = (r: Record<string, unknown>) => Pick<Found, "kind" | "place" | "message">;

/** Rows that read the same after the ids are taken out are one; people are counted, never named. */
function gather(rows: Record<string, unknown>[], say: Say): Found[] {
  const found = new Map<string, Found>();
  for (const r of rows) {
    const said = say(r);
    const key = `${said.kind}|${said.place}|${said.message}`;
    const f = found.get(key) ?? { ...said, count: 0, who: new Set<string>(), worstMs: 0, last_at: null };
    f.count += num(r.n);
    f.worstMs = Math.max(f.worstMs, Math.round(num(r.worst)));
    const who = text(r.who);
    if (who) f.who.add(who);
    const at = isoOf(r.last_at);
    if (at && (!f.last_at || at > f.last_at)) f.last_at = at;
    found.set(key, f);
  }
  return [...found.values()].sort((a, b) => b.count - a.count);
}
const asRow = (f: Found, worstSaid = false): Row => ({
  kind: f.kind, place: f.place, message: worstSaid ? `${f.message}, up to ${seconds(f.worstMs)}` : f.message,
  count: f.count, people: f.who.size || null, last_at: f.last_at,
});

const page = (route: unknown): string => {
  const path = text(route).split("?")[0] || "/";
  const masked = maskPath(path);
  const phone = /^\/m(?=\/|$)/.test(path);
  return `${titleForPath(normalise(phone ? path.slice(2) || "/" : path))}${phone ? " (phone)" : ""}, ${masked}`;
};

const STARTED_BY: Record<FreezeStart, string> = {
  click: "a click or tap", typing: "typing", timer: "a timer", response: "a server answer", "screen-update": "a screen update",
  promise: "a step that waited for something", frame: "an animation step", event: "something on the page",
  "page-load": "loading the page's code", callback: "a background step", unknown: "something not known",
};

const callSay: Say = (r) => {
  const status = text(r.status) || "0";
  const why = text(r.why);
  const none = why === "broken" ? "No answer: the connection broke off" : why === "left" ? "The page stopped asking" : "No answer in time";
  return {
    kind: status === "0" ? "Call without an answer" : status >= "500" ? "Call that failed" : status >= "400" ? "Call that was refused" : "Slow call",
    place: `${text(r.method)} ${maskPath(text(r.endpoint))}`.trim(),
    message: status === "0" ? none : `Answered ${status}`,
  };
};

/** How many rows of each kind are sent at most: one bad day of one kind must not push the others out. */
const SHARE = { perf: 6, server: 22, screen: 18, calls: 22, stuck: 10, freezes: 10, slowPages: 18 };

/** The fe_perf metric names (routes/fe-rum.ts), in the order IT reads them. */
const PERF_WORDS: Record<string, string> = {
  lcp: "The page shows its content (LCP)",
  fcp: "The first thing on the screen (FCP)",
  ttfb: "The server starts answering (TTFB)",
  longtask: "The screen blocked by code (long task)",
  nav: "The whole page load",
};
const PERF_ORDER = Object.keys(PERF_WORDS);

/** The pages people waited on, part of the day by part of the day, as the old page's "When is it slow" showed them. */
export function slowPageRows(t: SlowTimes): Row[] {
  return t.parts
    .flatMap((part) => part.pages.map((p) => ({ part, p })))
    .sort((a, b) => b.p.waits - a.p.waits || b.p.worstMs - a.p.worstMs)
    .map(({ part, p }) => ({
      kind: `Slow page: ${part.label.toLowerCase()}`,
      place: p.name,
      message: `On ${t.day}, ${part.hours}: longer than 3 seconds ${p.waits}x in ${counted(p.opens, "opening")}, up to ${seconds(p.worstMs)}`
        + (p.lost ? `. No answer came ${p.lost}x` : "")
        + (p.requests.length ? `. Waited for ${p.requests.map((r) => maskPath(r.path)).join(", ")}` : ""),
      count: p.waits,
      people: p.people || null,
      last_at: null,
    }));
}

/** SQL as its shape: no value that was written into it. */
const shapeOf = (sql: string): string => sql.replace(/'[^']*'?/g, "?").replace(/\b\d{3,}\b/g, "?").replace(/\s+/g, " ").trim();

export async function readMeasured(ask: AskMeasurements, slow: SlowTimes | null): Promise<Measured> {
  const missing: string[] = [];
  const read = async (what: string, sql: string) => {
    try {
      return (await ask(sql)).data ?? [];
    } catch (e) {
      console.warn(`[health-details] ${what} not read:`, e instanceof Error ? scrubError(e.message) : "failed");
      missing.push(what);
      return null;
    }
  };
  const [server, screen, calls, stuck, freezes, sql, perf] = await Promise.all([
    read("server errors", `
      SELECT blob2 AS route, blob5 AS method, blob6 AS msg, count() AS n, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'req' AND blob3 LIKE '5%' AND ${YESTERDAY}
      GROUP BY route, method, msg ORDER BY n DESC LIMIT 500`),
    read("screen errors", `
      SELECT blob2 AS route, blob3 AS msg, blob5 AS who, count() AS n, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'fe_error' AND ${YESTERDAY}
      GROUP BY route, msg, who ORDER BY n DESC LIMIT 1000`),
    read("slow and failed calls", `
      SELECT blob3 AS endpoint, blob4 AS method, blob6 AS status, blob7 AS why, blob5 AS who, count() AS n, max(double1) AS worst, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'fe_api' AND ${YESTERDAY}
      GROUP BY endpoint, method, status, why, who ORDER BY n DESC LIMIT 2000`),
    read("stuck pages", `
      SELECT blob2 AS route, blob5 AS who, count() AS n, max(double1) AS worst, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'fe_stuck' AND ${YESTERDAY}
      GROUP BY route, who ORDER BY n DESC LIMIT 1000`),
    read("freezes", `
      SELECT blob2 AS route, blob3 AS started, blob4 AS file, blob6 AS fn, blob7 AS answer, count() AS n, max(double1) AS worst, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'fe_freeze' AND ${YESTERDAY}
      GROUP BY route, started, file, fn, answer ORDER BY worst DESC LIMIT 200`),
    read("slow questions", `
      SELECT blob2 AS route, blob3 AS op, blob4 AS snippet, count() AS n, avg(double1) AS average, max(double1) AS worst, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics WHERE blob1 = 'slow_sql' AND ${YESTERDAY}
      GROUP BY route, op, snippet ORDER BY worst DESC LIMIT 30`),
    read("page speed", `
      SELECT blob3 AS metric, count() AS n, avg(double1) AS average, max(double1) AS worst
      FROM hookka_erp_metrics WHERE blob1 = 'fe_perf' AND ${YESTERDAY}
      GROUP BY metric ORDER BY metric ASC LIMIT 20`),
  ]);
  const perfOrder = (metric: string) => { const i = PERF_ORDER.indexOf(metric); return i < 0 ? PERF_ORDER.length : i; };
  const fePerf = perf && perf
    .map((r) => ({ metric: text(r.metric), count: num(r.n), avgMs: Math.round(num(r.average)), worstMs: Math.round(num(r.worst)) }))
    .filter((p) => p.metric && p.count > 0)
    .sort((a, b) => perfOrder(a.metric) - perfOrder(b.metric));
  const callStatuses = calls && (() => {
    const by = new Map<string, { status: string; count: number; at: string | null }>();
    for (const r of calls) {
      const status = text(r.status) || "0";
      const x = by.get(status) ?? { status, count: 0, at: null };
      x.count += num(r.n);
      const at = isoOf(r.last_at);
      if (at && (!x.at || at > x.at)) x.at = at;
      by.set(status, x);
    }
    return [...by.values()].sort((a, b) => b.count - a.count);
  })();
  const failedFirst = (a: Found, b: Found) => Number(a.kind === "Slow call") - Number(b.kind === "Slow call") || b.count - a.count;
  const lists: { rows: Row[]; max: number }[] = [
    {
      max: SHARE.perf,
      rows: (fePerf ?? []).map((p) => ({
        kind: "Page speed",
        place: PERF_WORDS[p.metric] ?? p.metric,
        message: `${seconds(p.avgMs)} on average, up to ${seconds(p.worstMs)}, in ${counted(p.count, "measurement")}`,
        count: p.count,
        people: null,
        last_at: null,
      })),
    },
    { max: SHARE.server, rows: gather(server ?? [], (r) => ({ kind: "Server error", place: `${text(r.method)} ${maskPath(text(r.route))}`.trim(), message: safeText(r.msg) })).map((f) => asRow(f)) },
    { max: SHARE.screen, rows: gather(screen ?? [], (r) => ({ kind: "Screen error", place: page(r.route), message: safeText(r.msg) })).map((f) => asRow(f)) },
    { max: SHARE.calls, rows: gather(calls ?? [], callSay).sort(failedFirst).map((f) => asRow(f, true)) },
    { max: SHARE.stuck, rows: gather(stuck ?? [], (r) => ({ kind: "Page stuck", place: page(r.route), message: "Nothing came for 15 seconds or longer" })).map((f) => asRow(f, true)) },
    {
      max: SHARE.freezes,
      rows: gather(freezes ?? [], (r) => ({
        kind: "Page froze",
        place: page(r.route),
        message: [
          `Started by ${STARTED_BY[text(r.started) as FreezeStart] ?? STARTED_BY.unknown}`,
          text(r.answer) ? `after the answer from ${maskPath(text(r.answer))}` : "",
          text(r.file) ? `code ${text(r.file)}${text(r.fn) ? `, function ${text(r.fn)}` : ""}` : "none of our code ran long",
        ].filter(Boolean).join(", "),
      })).sort((a, b) => b.worstMs - a.worstMs).map((f) => asRow(f, true)),
    },
    { max: SHARE.slowPages, rows: slow ? slowPageRows(slow) : [] },
  ];
  if (!slow) missing.push("slow pages");
  return {
    errors: [server, screen, calls, stuck, freezes].every((x) => x === null) && !slow ? null : lists.flatMap((l) => l.rows.slice(0, l.max)),
    errorsTotal: lists.reduce((n, l) => n + l.rows.length, 0),
    missing,
    slowSql: sql && sql.map((r) => ({ route: text(r.route), op: text(r.op), sql: shapeOf(text(r.snippet)), n: num(r.n), avgMs: Math.round(num(r.average)), worstMs: Math.round(num(r.worst)), at: isoOf(r.last_at) })),
    callStatuses,
    fePerf,
  };
}

export function errorsSection(checks: Checks, m: Measured | null, readAt: string): DetailSection {
  const light = statusOf(checks.get("speed_errors"));
  if (light === "off") return { ...unread("Speed and error measuring is not set up on this site"), status: "off" };
  if (!m?.errors) return unread("The errors could not be read");
  const missing = m.missing.filter((w) => w !== "slow questions");
  const n = m.errorsTotal;
  return section(
    missing.length ? worst([light, "not_measured"]) : light,
    `${n ? `${counted(n, "line")}: errors, failed and slow calls of 24 hours, and the pages people waited on` : "No error and no slow page in 24 hours"}${missing.length ? `. Could not be read: ${missing.join(", ")}` : ""}`,
    readAt,
    m.errors,
    n,
  );
}

// ── Status codes and the whole endpoint table ─────────────────────────────────

/** What each code means for the person who met it; the rest read "Refused" or "Server error". */
const STATUS_WORDS: Record<string, string> = {
  "0": "No answer ever came: the call timed out or the connection broke off",
  "400": "Refused: the request was not understood",
  "401": "Refused: signed out, or the session expired",
  "403": "Refused: no right to this",
  "404": "Not found",
  "409": "Refused: someone else changed it first",
  "413": "Refused: too large",
  "422": "Refused: the input was not accepted",
  "429": "Refused: too many requests at once",
};

const statusWords = (status: string): string =>
  STATUS_WORDS[status]
  ?? (status.startsWith("5") ? "Server error" : status.startsWith("4") ? "Refused" : "Answered, but slowly (the page only reports calls over 3 seconds or failed)");

/** Every 4xx/5xx of the day by its own code, and what the pages saw — including the "0" no-answer class the server never logs. */
export function statusCodesSection(checks: Checks, s: HubSignals, m: Measured | null, readAt: string): DetailSection {
  const light = statusOf(checks.get("speed_errors"));
  if (light === "off") return { ...unread("Speed and error measuring is not set up on this site"), status: "off" };
  const server = s.banner?.live ? s.banner.statuses ?? null : null;
  const calls = m?.callStatuses ?? null;
  if (!server && !calls) return unread("The status codes could not be read");
  const row = (seenBy: string, status: string, count: number, lastAt: string | null): Row & { status: DetailStatus } => ({
    name: status === "0" ? "No answer (status 0)" : `HTTP ${status}`,
    status: status === "0" || status.startsWith("5") ? "warning" : "ok",
    seen_by: seenBy,
    count,
    note: statusWords(status),
    last_at: lastAt,
  });
  const rows = [
    ...(server ?? []).map((x) => row("The server", x.status, x.count, null)),
    ...(calls ?? []).map((x) => row("The page that called", x.status, x.count, x.at)),
  ].sort((a, b) => RANKS[b.status] - RANKS[a.status] || num(b.count) - num(a.count));
  const missing = [...(server ? [] : ["the server's answers"]), ...(calls ? [] : ["the pages' calls"])];
  const bad = rows.filter((r) => r.status === "warning").reduce((n, r) => n + num(r.count), 0);
  const all = [...rows.map((r) => r.status), ...(missing.length ? ["not_measured" as const] : [])];
  return section(
    all.length ? worst(all) : "ok",
    `${bad ? counted(bad, "failed or unanswered call") : "No failed call"} in 24 hours, by status code${missing.length ? `. Could not be read: ${missing.join(", ")}` : ""}`,
    readAt,
    rows,
  );
}

/** The whole speed table of the measured routes, not only the few the report's light can name. */
export function endpointsSection(s: HubSignals, readAt: string): DetailSection {
  if (!s.endpoints) return unread("The endpoint speeds could not be read");
  const rows = [...s.endpoints]
    .sort((a, b) => b.p95 - a.p95)
    .map((r) => {
      const job = r.route.startsWith(TIMER_JOBS);
      return {
        endpoint: `${maskRoute(r.route)}${job ? " (background job)" : ""}`,
        status: (r.p95 >= SLOW_MS && !job ? "warning" : "ok") as DetailStatus,
        hits: r.hits,
        p50_ms: r.p50 ?? null,
        p95_ms: r.p95,
        db_share: typeof r.dbPct === "number" ? `${r.dbPct}%` : null,
      };
    });
  const slowCount = rows.filter((r) => r.status === "warning").length;
  return section(
    rows.length ? worst(rows.map((r) => r.status)) : "ok",
    rows.length
      ? `The ${rows.length} busiest addresses of 24 hours, the whole table${slowCount ? `: ${slowCount} slow for the people waiting` : ", none slow"}`
      : "No request in 24 hours",
    readAt,
    rows,
  );
}

// ── The database ─────────────────────────────────────────────────────────────

export type Kept<T> = { at: string; value: T };
type TableSize = { name: string; bytes: number };
const MB = 1024 ** 2;
const sizeWords = (bytes: number) => (bytes >= 1024 * MB ? `${(bytes / (1024 * MB)).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`);

export function databaseSection(checks: Checks, s: HubSignals, m: Measured | null, tables: Kept<TableSize[]> | null, readAt: string): DetailSection {
  const size = checks.get("db_size");
  const latency = s.db.latency_ms;
  const slowSql = m?.slowSql ?? null;
  const rows: (Row & { status: DetailStatus })[] = [
    {
      name: "Answer time",
      status: !s.db.ok || latency === null ? "critical" : latency >= SLOW_ANSWER_MS ? "warning" : "ok",
      value: s.db.ok && latency !== null ? `${latency} ms` : "No answer",
      note: checks.get("database")?.summary ?? "",
      read_at: readAt,
    },
    { name: "Size", status: statusOf(size), value: statusOf(size) === "not_measured" ? "" : size!.value, note: size?.summary ?? "Not read: the database did not answer.", read_at: size ? readAt : null },
    ...(slowSql ?? []).map((q) => ({
      name: `Slow question: ${maskPath(q.route) || "no address"}${q.route.startsWith(TIMER_JOBS) ? " (background job)" : ""}`,
      status: (q.worstMs >= SLOW_QUESTION_MS && !q.route.startsWith(TIMER_JOBS) ? "warning" : "ok") as DetailStatus,
      value: `up to ${seconds(q.worstMs)}`,
      note: `${q.n}x in 24 hours, ${q.avgMs} ms on average. ${q.op}: ${q.sql}`,
      read_at: q.at,
    })),
    ...(slowSql ? [] : [{ name: "Slow questions", status: "not_measured" as const, value: "", note: "Could not be read", read_at: null }]),
    ...(tables?.value ?? []).map((t) => ({ name: `Large table: ${t.name}`, status: "ok" as const, value: sizeWords(t.bytes), note: "Read once a night", read_at: tables!.at })),
    { name: "Memory and connections", status: "not_measured", value: "", note: "Hookka does not read these. Supabase shows them.", read_at: null },
  ];
  // Known to be missing, so it must not turn the whole list grey.
  const told = rows.filter((r) => r.name !== "Memory and connections");
  const wrong = told.find((r) => r.status === worst(told.map((x) => x.status)) && needsLook(r));
  return section(
    worst(told.map((r) => r.status)),
    wrong ? `${wrong.name}: ${wrong.value || wrong.note}` : `Answering. ${slowSql?.length ? `${counted(slowSql.length, "slow question")} in 24 hours` : "No slow question in 24 hours"}${tables ? "" : ". The largest tables are read at night"}`,
    readAt,
    rows,
  );
}

// ── Failed sign-ins ──────────────────────────────────────────────────────────

type SignIn = { action: string; account: string; ip: string; n: number; at: string | null };
const SIGN_IN_KINDS: Record<string, string> = {
  "login.fail": "Failed sign-in", "login-failed": "Failed sign-in",
  "password-reset-request": "Asked for a new password", "password-reset-complete": "Password reset done", "password-change": "Password changed",
};
const FEW_FAILED = 20;

/** Account ids are random; an older or an unknown one may hold an email address, so it is not sent. */
const accountWords = (id: string): string => (/^user-[0-9a-f]{8}$/i.test(id) ? `Account ${id.slice(5)}` : "Account not known");

export function signInsSection(found: Kept<SignIn[]> | null, why: string): DetailSection {
  if (!found) return unread(why);
  const by = new Map<string, Row & { count: number; last_at: string | null }>();
  const add = (who: string, kind: string, r: SignIn) => {
    const row = by.get(`${who}|${kind}`) ?? { who, kind, count: 0, last_at: null };
    row.count += r.n;
    if (r.at && (!row.last_at || r.at > row.last_at)) row.last_at = r.at;
    by.set(`${who}|${kind}`, row);
  };
  let failed = 0;
  for (const r of found.value) {
    const kind = SIGN_IN_KINDS[r.action];
    if (!kind) continue;
    add(accountWords(r.account), kind, r);
    if (kind !== "Failed sign-in") continue;
    failed += r.n;
    add(shortAddress(r.ip), "Failed sign-in, by network", r);
  }
  const rows = [...by.values()].sort((a, b) => b.count - a.count);
  return section(failed >= FEW_FAILED ? "warning" : "ok", `${counted(failed, "failed sign-in")} in 24 hours. Workers' phones with a PIN are not counted`, found.at, rows);
}

// ── Reading what is added ────────────────────────────────────────────────────

export interface DetailDeps {
  db: D1Database;
  kv?: KVNamespace;
  readKeys: () => Promise<KeyProbeResult[]>;
  readGithub: () => Promise<GithubJobs>;
  /** null = measuring is not set up, or it did not answer. */
  measure: (slow: SlowTimes | null) => Promise<Measured | null>;
  now?: Date;
}

export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    // eslint-disable-next-line no-restricted-syntax -- server-side read timeout, not UI
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function attempt<T>(name: string, read: () => Promise<T>, ms = READ_TIMEOUT_MS): Promise<T | null> {
  try {
    return await within(read(), ms);
  } catch (e) {
    console.warn(`[health-details] ${name} not read:`, e instanceof Error ? scrubError(e.message) : "failed");
    return null;
  }
}

/** What was read lately, or a new reading when it is allowed and the last one is old. */
async function kept<T>(kv: KVNamespace | undefined, key: string, maxAgeMs: number, nowMs: number, may: boolean, read: () => Promise<T>): Promise<Kept<T> | null> {
  const last = kv ? await attempt(key, () => kv.get<Kept<T>>(key, "json")) : null;
  const fresh = last && nowMs - Date.parse(last.at) < maxAgeMs;
  if (fresh || !may || !kv) return last;
  const value = await attempt(key, read);
  if (value === null) return last;
  const now: Kept<T> = { at: new Date(nowMs).toISOString(), value };
  await attempt(`${key}, keeping it`, () => kv.put(key, JSON.stringify(now), { expirationTtl: 7 * 86_400 }));
  return now;
}

const HALF_HOUR_MS = 30 * 60_000;
/** An older reading no longer says anything about today. */
const SIGN_INS_OLD_MS = 3 * 3_600_000;
/** 02:00 to 05:00 in Malaysia. */
const isNight = (nowMs: number) => [18, 19, 20].includes(new Date(nowMs).getUTCHours());

async function readSignIns(db: D1Database, nowMs: number): Promise<SignIn[]> {
  const since = nowMs - DAY_MS;
  const near = auditTsNear(since);
  const actions = Object.keys(SIGN_IN_KINDS);
  const r = await db
    .prepare(
      `SELECT action, resource_id AS account, ip_address AS ip, COUNT(*) AS n, MAX(ts) AS at FROM audit_events
        WHERE resource = 'auth' AND action IN (${actions.map(() => "?").join(",")}) AND ${near.sql} AND ts::timestamptz > ?
        GROUP BY action, resource_id, ip_address ORDER BY n DESC LIMIT 200`,
    )
    .bind(...actions, ...near.binds, new Date(since).toISOString())
    .all<Record<string, unknown>>();
  // Cut before it is kept: no email address and no whole network address stays behind in KV.
  return (r.results ?? []).map((x) => ({ action: text(x.action), account: /^user-[0-9a-f]{8}$/i.test(text(x.account)) ? text(x.account) : "", ip: text(x.ip) ? shortAddress(text(x.ip)) : "", n: num(x.n), at: isoOf(x.at) }));
}

async function readTables(db: D1Database): Promise<TableSize[]> {
  const r = await db
    .prepare(
      `SELECT c.relname AS name, pg_total_relation_size(c.oid) AS bytes FROM pg_class c
        WHERE c.relkind = 'r' AND c.relnamespace = current_schema()::regnamespace ORDER BY 2 DESC LIMIT 15`,
    )
    .all<{ name: unknown; bytes: unknown }>();
  return (r.results ?? []).map((x) => ({ name: text(x.name), bytes: num(x.bytes) }));
}

export async function buildHealthDetails(deps: DetailDeps, s: HubSignals, report: HubHealthReport): Promise<HealthDetails> {
  const nowMs = (deps.now ?? new Date()).getTime();
  const readAt = new Date(nowMs).toISOString();
  const calm = s.db.ok && s.db.latency_ms !== null && s.db.latency_ms < SLOW_ANSWER_MS;
  const [keys, github, measured] = await Promise.all([
    attempt("outside keys", deps.readKeys, 8_000),
    attempt("GitHub", deps.readGithub, 6_000),
    attempt("measurements", () => deps.measure(s.slowTimes), 8_000),
  ]);
  // One after the other: this site holds one database connection.
  const signIns = await kept(deps.kv, "health:sign-ins", HALF_HOUR_MS, nowMs, calm, () => readSignIns(deps.db, nowMs));
  const tables = await kept(deps.kv, "health:largest-tables", DAY_MS / 2, nowMs, calm && isNight(nowMs), () => readTables(deps.db));
  const oldSignIns = !signIns || nowMs - Date.parse(signIns.at) > SIGN_INS_OLD_MS;
  const checks: Checks = new Map(report.checks.map((c) => [c.key, c]));
  const banner = checks.get("speed_errors");
  return {
    time: readAt,
    sections: {
      jobs: jobsSection(checks, s, readAt),
      transfers: transfersSection(checks, s, readAt),
      transfer_items: itemsSection(s, readAt),
      errors: errorsSection(checks, measured, readAt),
      status_codes: statusCodesSection(checks, s, measured, readAt),
      endpoints: endpointsSection(s, readAt),
      backups: backupsSection(checks, s, github, readAt),
      database: databaseSection(checks, s, measured, tables, readAt),
      services: servicesSection(keys, statusOf(banner) === "not_measured" ? null : banner?.status !== "off", readAt),
      sign_ins: signInsSection(oldSignIns ? null : signIns, calm ? "The failed sign-ins could not be read" : "Not read: the database is busy"),
    },
  };
}

// ── Sending ──────────────────────────────────────────────────────────────────

/** Nothing of Hookka is closed from the hub; a request that comes all the same is told so, or it would wait for ever. */
export function refuseAll(body: unknown): { id: number; ok: false; closed: null; error: string }[] {
  const asked = (body as { requests?: unknown } | null)?.requests;
  if (!Array.isArray(asked)) return [];
  return asked.slice(0, 20).flatMap((r) => (Number.isSafeInteger(r?.id)
    ? [{ id: r.id as number, ok: false as const, closed: null, error: "Hookka closes these itself. Emails: Mail Center, Auto-sent, To deal with." }]
    : []));
}

/** Never throws: the normal report has been sent, and nothing here may undo that. */
export async function sendHealthDetails(target: { base: string; key: string }, deps: DetailDeps, s: HubSignals, report: HubHealthReport): Promise<"sent" | "not sent"> {
  const post = (path: string, body: unknown) =>
    fetch(`${target.base}/api/v1/sys/health/details${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  try {
    const res = await post("", await buildHealthDetails(deps, s, report));
    if (!res.ok) {
      console.warn(`[health-details] IT Hub answered ${res.status}`);
      return "not sent";
    }
    const results = refuseAll(await res.json().catch(() => null));
    if (results.length) await post("/results", { results });
    return "sent";
  } catch (e) {
    console.warn("[health-details] not sent:", e instanceof Error ? scrubError(e.message) : "failed");
    return "not sent";
  }
}
