// ---------------------------------------------------------------------------
// health-hub.ts — Hookka's own health report to the Houzs IT Hub.
//
// POST {IT_HUB_URL}/api/v1/sys/health, called every 5 minutes by the timer
// worker through POST /api/internal/health-hub-report. The hub pages IT when a
// report is older than 15 minutes, when db.ok is false, or when a check is
// "critical" — so "critical" is kept for what somebody has to act on, and a
// queue that is merely not empty is "ok" or "warning".
//
// Without IT_HUB_URL and IT_HUB_API_KEY nothing is read and nothing is sent.
// Nothing here throws: the hub being down must not fail the tick.
// No recipient, subject or file name leaves the system (they name customers).
// ---------------------------------------------------------------------------
import type { HealthInputs, HealthTone } from "../../lib/health-status";
import type { ScanTimes } from "../../lib/scan-times";
import { dayWaits, tooManyWaits, SLOW_WAITS_SHARE, type SlowTimes } from "../../lib/slow-times";
import { ensureAuditDlq, MAX_ATTEMPTS } from "./audit-replay";
import { findOrdersLeft } from "./finish-left-orders";
import { stepWords, type BackgroundRun } from "./background-run";
import { mytYmd } from "./on-time-delivery";
import { age, jobChecks, unread, type JobSignals } from "./health-jobs";
import { HANDLED_BY, SENT_WITHOUT_FILE } from "./email-outbox";
import { NOT_FINISHED } from "./scan-reuse";

export type HubStatus = "ok" | "warning" | "critical" | "off";

export interface HubCheck {
  key: string;
  label: string;
  value: string;
  status: HubStatus;
  summary: string;
  detail?: string;
}

export interface HubProblem {
  at: string;
  what: string;
  where?: string | null;
  error?: string | null;
}

export interface HubHealthReport {
  ok: boolean;
  time: string;
  db: { ok: boolean; latency_ms: number | null; error?: string };
  counts: Record<string, number | string | null>;
  checks: HubCheck[];
  problems: HubProblem[];
}

/** The last hours next to the last day: is it still going on, or over? */
export interface RecentFigures {
  requests: number;
  p95: number;
  /** ISO time of the last server error in an hour with trouble (TROUBLE_ERRORS_MIN); null = none. */
  lastErrorAt: string | null;
  /** How many hours of the last day had trouble. */
  errorHours: number;
  /** Server errors of the last OVER_AFTER_HOURS that came one by one, as during a release. */
  fewErrors: number;
  /** People who met a screen error in the last OVER_AFTER_HOURS; left out = not measured. */
  screenPeople?: number | null;
}

/** A reply has no "dealt with" button, its conversation says what happened: it counts for one day (the bound time). */
const STILL_COUNTS = `(last_attempt_at >= ? OR COALESCE(payload_json, '') NOT LIKE '{"kind":"mail-center-send"%')`;
/** Failed and nobody dealt with it. */
const FAILED_OPEN = `status = 'FAILED' AND COALESCE(last_error, '') NOT LIKE '${HANDLED_BY}%' AND ${STILL_COUNTS}`;

/** One person whose old page asks for a file of the last release is no trouble; nor are three. */
const SCREEN_PEOPLE_OVER = 3;

/** From this many server errors in one clock hour it is trouble; below it, single errors. */
export const TROUBLE_ERRORS_MIN = 5;

/** The day's server errors per hour (`at` = the last one) put into figures. */
export function errorFigures(hours: { at: string; errors: number }[], nowMs: number): Pick<RecentFigures, "lastErrorAt" | "errorHours" | "fewErrors"> {
  const trouble = hours.filter((h) => h.errors >= TROUBLE_ERRORS_MIN);
  return {
    lastErrorAt: trouble.map((h) => h.at).sort().at(-1) ?? null,
    errorHours: trouble.length,
    fewErrors: hours.filter((h) => h.errors < TROUBLE_ERRORS_MIN && !isOver(h.at, nowMs)).reduce((n, h) => n + h.errors, 0),
  };
}

export type BannerMeasure =
  | {
      live: true;
      inputs: HealthInputs;
      status: { tone: HealthTone; detail: string };
      recent?: RecentFigures | null;
      /** Requests per hour of the last day, oldest first; left out = not read. */
      hourly?: number[] | null;
      /** Every 4xx/5xx the server answered in the last day, by code; left out = not read. */
      statuses?: { status: string; count: number }[] | null;
    }
  | { live: false; reason: string };

export interface EndpointRow {
  route: string;
  hits: number;
  p95: number;
  p50?: number;
  avgDur?: number;
  avgDb?: number;
  dbPct?: number;
}

/** null in any field means "could not be read", never "nothing there". */
export interface HubSignals {
  db: HubHealthReport["db"];
  /** `failedOpen`: failed at any time and nobody dealt with it; `withoutFile`: sent, but a file of it was not there. */
  emails: { waiting: number; oldestMinutes: number; failed24h: number; failedTotal: number; failedOpen: number; withoutFile: number } | null;
  /** `givenUp` of the `unsaved` are no longer retried by the replay job. */
  history: { unsaved: number; oldestMinutes: number; givenUp: number } | null;
  dbSizeBytes: number | null;
  scans: { waiting: number; oldestMinutes: number; failed24h: number } | null;
  /** Orders finished before today whose goods are still not in stock. */
  goodsLeft: number | null;
  /** The last run of the five-minute job; left out before the first one is noted. */
  background?: BackgroundRun | null;
  banner: BannerMeasure | null;
  /** null = not available (no live metrics), so the check is left out. */
  endpoints: EndpointRow[] | null;
  /** Like `endpoints`: null leaves the check out. */
  slowTimes: SlowTimes | null;
  scanTimes?: ScanTimes | null;
  jobs?: JobSignals;
  /** Jobs on GitHub whose last finished run failed; null or left out = not read, and then no check is made of it. */
  github?: { configured: boolean; failing: { name: string; since: string }[] } | null;
  problems: HubProblem[];
  /** What was not sent, told apart by transfer, for the details (health-details.ts); left out = not read. */
  transferItems?: (HubProblem & { transfer: "email" | "history" | "scans" })[];
}

export const MAX_COUNTS = 40;
export const MAX_CHECKS = 40;
export const MAX_PROBLEMS = 30;
/** As much as the hub keeps of one check. */
const MAX_DETAIL = 2000;

// The mail drain runs every 5 minutes and gives a mail 3 tries (more while the provider is down), so an hour of
// waiting means mail is not going out.
const EMAIL_LATE_MIN = 20;
const EMAIL_STUCK_MIN = 60;
const SCAN_LATE_MIN = 60;
// Same figure that turns the verdict red on its own (health-status.ts).
export const SLOW_MS = 2000;
/** Addresses of the timer jobs: nobody waits for them. The one condition for every figure that says "people". */
export const TIMER_JOBS = "/api/internal/";
/** A timer job this slow (p95) is still worth a warning. */
const SLOW_JOB_MS = 60_000;
/** Quiet for this long = over. */
export const OVER_AFTER_HOURS = 2;
const OVER_AFTER_MS = OVER_AFTER_HOURS * 3_600_000;
/** Fewer requests than this in those hours prove nothing. */
const OVER_REQUESTS_MIN = 20;
/** Fewer scans than this say nothing about a day. */
const SCANS_MIN = 20;
const SLOW_SAVE_MS = 3000;
/** Pages of the "When is it slow" figures named in the problem list. */
const MAX_SLOW_PAGES = 8;
const GB = 1024 ** 3;
// Three quarters of the 8 GB disk that comes with the Supabase Pro plan; past 8 GB the extra is billed.
const DB_SIZE_WARN_BYTES = 6 * GB;

const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

/** Error text with addresses, long numbers and tokens removed. */
export function scrubError(raw: unknown): string {
  return cut(
    String(raw ?? "")
      .replace(/[^\s@<>"']+@[^\s@<>"']+/g, "[email]")
      .replace(/[A-Za-z0-9_-]{24,}/g, "[token]")
      .replace(/\d{6,}/g, "[number]"),
    300,
  );
}

/** A request path with ids and tokens replaced: some public links carry one. */
export function maskRoute(path: string): string {
  return path
    .split("?")[0]!
    .split("/")
    .map((s) => (/[\d%@]/.test(s) || s.length > 24 ? ":id" : s))
    .join("/");
}

function databaseCheck(db: HubSignals["db"]): HubCheck {
  return db.ok
    ? { key: "database", label: "Database", value: `${db.latency_ms} ms`, status: "ok", summary: "The database answers." }
    : {
        key: "database",
        label: "Database",
        value: "Down",
        status: "critical",
        summary: "The system cannot reach its database. IT: check Supabase and Hyperdrive now.",
      };
}

function emailCheck(e: HubSignals["emails"]): HubCheck {
  if (!e) return unread("email", "Outgoing email");
  const base = { key: "email", label: "Outgoing email", value: `${e.waiting} waiting` };
  if (e.waiting > 0 && e.oldestMinutes >= EMAIL_STUCK_MIN) {
    return {
      ...base,
      status: "critical",
      summary: `Emails are not going out: the oldest has waited ${age(e.oldestMinutes)}. IT: check the mail provider key and the timer worker.`,
    };
  }
  if (e.failedOpen > 0) {
    return {
      ...base,
      value: `${e.failedOpen} not sent`,
      status: "warning",
      summary: `${e.failedOpen} email(s) never went out. Get the document to the person, then open it in Mail Center, Auto-sent, To deal with, and press Mark as dealt with. A reply that failed shows in its conversation.`,
    };
  }
  if (e.withoutFile > 0) {
    return {
      ...base,
      value: `${e.withoutFile} without their file`,
      status: "warning",
      summary: `${e.withoutFile} email(s) went out without their file. Send the file another way, then open it in Mail Center, Auto-sent, To deal with, and press Mark as dealt with.`,
    };
  }
  if (e.waiting > 0 && e.oldestMinutes >= EMAIL_LATE_MIN) {
    return { ...base, status: "warning", summary: `Emails are slow: the oldest has waited ${age(e.oldestMinutes)}. Check again shortly.` };
  }
  return { ...base, status: "ok", summary: "Emails are going out, and none is waiting for a person." };
}

function historyCheck(h: HubSignals["history"]): HubCheck {
  if (!h) return unread("history", "Change history");
  const base = { key: "history", label: "Change history", value: `${h.unsaved} not saved` };
  if (h.givenUp > 0) {
    return {
      ...base,
      status: "warning",
      summary: `${h.givenUp} history record(s) could not be written after ${MAX_ATTEMPTS} tries and are no longer retried; the oldest is ${age(h.oldestMinutes)} old. IT must check them by hand.`,
    };
  }
  return h.unsaved > 0
    ? {
        ...base,
        status: "warning",
        summary: `${h.unsaved} history record(s) are not written yet, the oldest ${age(h.oldestMinutes)} old. If this does not drop, IT should check the audit replay job.`,
      }
    : { ...base, status: "ok", summary: "All history records are saved." };
}

function sizeCheck(bytes: number | null): HubCheck {
  if (bytes === null) return unread("db_size", "Database size");
  const gb = `${(bytes / GB).toFixed(2)} GB`;
  const base = { key: "db_size", label: "Database size", value: gb };
  return bytes >= DB_SIZE_WARN_BYTES
    ? {
        ...base,
        status: "warning",
        summary: `The database holds ${gb}; the plan includes 8 GB of disk. IT: find the biggest tables and decide what to archive or pay for.`,
      }
    : { ...base, status: "ok", summary: `The database holds ${gb} of the 8 GB of disk in the plan.` };
}

function scanCheck(s: HubSignals["scans"]): HubCheck {
  if (!s) return unread("scans", "Document scanning");
  const base = { key: "scans", label: "Document scanning", value: `${s.waiting} waiting` };
  if (s.failed24h > 0) {
    return {
      ...base,
      status: "warning",
      summary: `${s.failed24h} scan(s) failed in the last 24 hours. The person who uploaded should try again; if many fail, IT checks the AI key.`,
    };
  }
  if (s.waiting > 0 && s.oldestMinutes >= SCAN_LATE_MIN) {
    return {
      ...base,
      status: "warning",
      summary: `An upload has waited ${age(s.oldestMinutes)} to be read. Open the upload window again to restart it.`,
    };
  }
  return { ...base, status: "ok", summary: "Scans are being read." };
}

function goodsCheck(left: number | null): HubCheck {
  if (left === null) return unread("finished_goods", "Finished goods");
  const base = { key: "finished_goods", label: "Finished goods", value: `${left} not in stock` };
  return left > 0
    ? {
        ...base,
        status: "warning",
        summary: `${left} finished order(s) did not reach the finished goods stock, though the system tries again every 5 minutes. IT: look for "still not in stock" in the server log.`,
      }
    : { ...base, status: "ok", summary: "Every finished order is in the finished goods stock." };
}

// It runs every 5 minutes: three missed runs, or a step that failed in all of them, is no blip.
const BACKGROUND_LATE_MIN = 20;

function backgroundCheck(run: BackgroundRun | null | undefined, nowMs: number): HubCheck | null {
  if (run === undefined) return null;
  if (run === null) return unread("background", "Background work");
  const since = (at: string) => (nowMs - Date.parse(at)) / 60_000;
  const base = { key: "background", label: "Background work" };
  if (since(run.at) > BACKGROUND_LATE_MIN) {
    return { ...base, value: `Last run ${age(Math.round(since(run.at)))} ago`, status: "critical", summary: "The job that finishes open work every 5 minutes has stopped. IT: look at the timer worker in Cloudflare." };
  }
  const stuck = Object.keys(run.failing).filter((s) => since(run.failing[s]!) >= BACKGROUND_LATE_MIN);
  if (!stuck.length) return { ...base, value: "Running", status: "ok", summary: "The job that runs every 5 minutes finishes its work." };
  return {
    ...base,
    value: `${stuck.length} step${stuck.length === 1 ? "" : "s"} failing`,
    // Hours are pay.
    status: stuck.includes("punches") ? "critical" : "warning",
    summary: `Fails every time since ${clock(stuck.map((s) => run.failing[s]!).sort()[0]!)}: ${stuck.map(stepWords).join(", ")}. IT: look for "warm-lists" in the server log.`,
  };
}

export const isOver = (lastAt: string | null, nowMs: number): boolean => !lastAt || nowMs - Date.parse(lastAt) >= OVER_AFTER_MS;

/** Red for the day, but only because of something that ended. Trouble that comes back every few hours is not over. */
function dayIsOver(i: HealthInputs, r: RecentFigures | null | undefined, nowMs: number): boolean {
  return !!r && r.requests >= OVER_REQUESTS_MIN && r.p95 < 1500 && isOver(r.lastErrorAt, nowMs) && r.errorHours <= 2
    && r.fewErrors <= r.requests / 50
    && (typeof r.screenPeople === "number" ? r.screenPeople <= SCREEN_PEOPLE_OVER : i.feErrCount <= 10)
    && !i.lately?.mainFailing.length && !i.keysRefused?.length && !i.keysNoAnswer?.length;
}

/** Malaysia time, HH:MM. */
const clock = (at: string) => new Date(Date.parse(at) + 8 * 3_600_000).toISOString().slice(11, 16);

function bannerCheck(b: BannerMeasure | null, nowMs: number, stillWaiting: boolean): HubCheck {
  const base = { key: "speed_errors", label: "Speed and errors (24 h)" };
  if (b && !b.live && /not configured/i.test(b.reason)) {
    return { ...base, value: "Off", status: "off", summary: "Speed and error measuring is not set up on this site." };
  }
  if (!b || !b.live) {
    return {
      ...base,
      value: "Not read",
      status: "warning",
      summary: "Speed and errors could not be measured. IT: look at \"AE query failed\" in the server log.",
      ...(b ? { detail: scrubError(b.reason) } : {}),
    };
  }
  const i = b.inputs;
  const waits = i.waits?.opens ? `${i.waits.waits} waits over 3 s in ${i.waits.opens} openings on ${i.waits.day}` : "waits not measured";
  const figures = `95% of requests within ${i.p95} ms, ${i.fiveXX} server errors, ${i.feErrCount} screen errors, ${waits}`;
  const tone = b.status.tone;
  if (tone !== "green" && !stillWaiting && dayIsOver(i, b.recent, nowMs)) {
    const r = b.recent!;
    const lately = r.fewErrors ? `${r.fewErrors} server error${r.fewErrors > 1 ? "s" : ""}` : "no server errors";
    return {
      ...base,
      value: "Over",
      status: "ok",
      summary: `Normal for the last ${OVER_AFTER_HOURS} hours: 95% of requests within ${r.p95} ms, ${lately}. All 24 hours: 95% within ${i.p95} ms, ${i.fiveXX} server errors${r.lastErrorAt ? `, most of them until ${clock(r.lastErrorAt)}` : ""}.`,
      detail: b.status.detail,
    };
  }
  return {
    ...base,
    value: tone === "green" ? "Green" : tone === "amber" ? "Amber" : "Red",
    status: tone === "green" ? "ok" : tone === "amber" ? "warning" : "critical",
    summary:
      tone === "green"
        ? `Normal: ${figures}.`
        : `${figures}. IT: see the errors and slow pages listed in IT Support.`,
    ...(tone === "green" ? {} : { detail: b.status.detail }),
  };
}

function endpointCheck(rows: EndpointRow[] | null): HubCheck | null {
  if (!rows || rows.length === 0) return null;
  const top = (from: EndpointRow[], by: "p95" | "hits", max = 3) => {
    const seen = new Set<string>();
    const out: (EndpointRow & { name: string })[] = [];
    for (const r of [...from].sort((a, b) => b[by] - a[by])) {
      const name = maskRoute(r.route);
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ ...r, name: cut(name, 48) });
      if (out.length === max) break;
    }
    return out;
  };
  // A person or a person's AI waits for these; the timer jobs are told apart.
  const waitedFor = rows.filter((r) => !r.route.startsWith(TIMER_JOBS));
  const job = top(rows.filter((r) => r.route.startsWith(TIMER_JOBS)), "p95")[0];
  const slow = top(waitedFor, "p95", 10);
  const busy = top(waitedFor, "hits");
  const isSlow = !!slow[0] && slow[0].p95 >= SLOW_MS;
  const isJobSlow = !!job && job.p95 > SLOW_JOB_MS;
  // First, so that the length limit never cuts it off.
  const jobSaid = job ? `Background job nobody waits for: ${job.name} ${job.p95} ms. ` : "";
  return {
    key: "apis",
    label: "Slow or busy APIs",
    value: slow[0] ? `Slowest ${slow[0].p95} ms` : "Nobody waiting",
    status: isSlow || isJobSlow ? "warning" : "ok",
    summary: isSlow
      ? "Some pages are slow. IT: start with the slowest addresses below."
      : isJobSlow
        ? "A background job nobody waits for takes over a minute. IT: look at the timer jobs."
        : "No busy address is unusually slow.",
    // Only the 20 busiest are measured, the same set GET /api/admin/health/by-endpoint ranks.
    detail: slow[0]
      ? `${jobSaid}Slowest: ${slow.map((r) => `${r.name} ${r.p95} ms`).join(", ")}. Busiest: ${busy.map((r) => `${r.name} ${r.hits}x`).join(", ")}.`
      : jobSaid.trim(),
  };
}

/** Which pages people waited on today, by part of the day: "Start of work 12 of 210: Worker app · Scan 7x up to 18.7 s". */
function slowTimesCheck(t: SlowTimes | null): HubCheck | null {
  if (!t) return null;
  const { waits, opens } = dayWaits(t)!;
  const slow = t.parts.filter((p) => p.waits > 0);
  const worst = [...slow].sort((a, b) => b.waits - a.waits)[0];
  // A bad afternoon is over when the evening is quiet.
  const latest = t.parts.filter((p) => p.opens > 0).at(-1);
  const base = { key: "slow_times", label: "When is it slow", value: `${waits} waits, ${opens} pages opened` };
  if (!worst) return { ...base, status: "ok", summary: `Nobody waited longer than 3 seconds for a page on ${t.day}.` };
  return {
    ...base,
    status: tooManyWaits({ waits, opens }) && latest && latest.waits > latest.opens * SLOW_WAITS_SHARE ? "warning" : "ok",
    summary: `On ${t.day} somebody waited longer than 3 seconds ${waits} times. Worst: ${worst.label.toLowerCase()}, ${worst.pages[0]!.name}.`,
    detail: slow
      .map((p) => `${p.label} ${p.waits} of ${p.opens}: ${p.pages.slice(0, 3).map((x) => `${x.name} ${x.waits}x up to ${(x.worstMs / 1000).toFixed(1)} s`).join(", ")}`)
      .join(". "),
  };
}

/** How long one scan takes on the phones; a warning when saving is slow or many cameras are closed without a code. */
function scanTimesCheck(t: ScanTimes | null | undefined): HubCheck | null {
  if (!t) return null;
  const base = { key: "scan_times", label: "How long a scan takes" };
  const opened = t.phones.reduce((n, p) => n + p.opened, 0);
  const gaveUp = t.phones.reduce((n, p) => n + p.gaveUp, 0);
  if (!opened) return { ...base, value: "No scans", status: "ok", summary: `Nobody opened the scan camera on ${t.day}.` };
  const slowSaves = t.phones.some((p) => p.steps.some((s) => s.metric === "scan_post_ms" && s.count >= SCANS_MIN && s.usualMs > SLOW_SAVE_MS));
  return {
    ...base,
    value: `${opened} openings, ${gaveUp} read nothing`,
    status: slowSaves || (opened >= SCANS_MIN && gaveUp * 3 > opened) ? "warning" : "ok",
    summary: `On ${t.day} the scan camera was opened ${opened} times and closed ${gaveUp} times without reading a code.`,
    detail: t.phones
      .map((p) => `${p.phone === "Other" ? "Phone not known" : p.phone}: ${p.steps.filter((s) => s.count).map((s) => `${s.label.toLowerCase()} ${(s.usualMs / 1000).toFixed(1)} s, slow ${(s.slowMs / 1000).toFixed(1)} s`).join("; ")}`)
      .concat(t.refused?.length ? [`Complete was refused: ${t.refused.map((r) => `${r.why}, ${r.times} times on ${r.cards} order${r.cards === 1 ? "" : "s"}`).join("; ")}`] : [])
      .join(". "),
  };
}

/** The pages people waited on most, with the requests behind it: that is where IT has to look. */
function slowPageProblems(t: SlowTimes | null): HubProblem[] {
  if (!t) return [];
  const start = Date.parse(`${t.day}T00:00:00+08:00`);
  return t.parts
    .flatMap((part) => part.pages.map((page) => ({ part, page })))
    .sort((a, b) => b.page.waits - a.page.waits)
    .slice(0, MAX_SLOW_PAGES)
    .map(({ part, page }) => ({
      at: new Date(start + part.fromMin * 60_000).toISOString(),
      what: `${part.label}: ${page.waits} wait${page.waits === 1 ? "" : "s"} longer than 3 seconds in ${page.opens} openings, up to ${(page.worstMs / 1000).toFixed(1)} s`,
      where: page.name,
      error: page.requests.map((r) => `${maskRoute(r.path)} ${r.n}x`).join(", ") || null,
    }));
}

/** A job that runs every few minutes is often good again at once. */
const GITHUB_FAILING_MS = 2 * 3_600_000;

/** The copy outside our database provider, its monthly trial, and every other job on GitHub that has not finished since it failed. */
function githubCheck(g: HubSignals["github"], nowMs: number): HubCheck | null {
  if (!g) return null;
  const base = { key: "github_jobs", label: "Jobs on GitHub" };
  if (!g.configured) return { ...base, value: "Not connected", status: "off", summary: "The key for reading GitHub is not set." };
  const bad = g.failing.filter((w) => !(nowMs - Date.parse(w.since) < GITHUB_FAILING_MS));
  if (!bad.length) return { ...base, value: "OK", status: "ok", summary: "No job on GitHub has been failing for 2 hours or more." };
  return {
    ...base,
    value: `${bad.length} failing`,
    status: "warning",
    summary: `${bad[0]!.name}: has not finished since it failed${bad.length > 1 ? `, and ${bad.length - 1} more` : ""}. IT: open its last run on GitHub, which says why.`,
    detail: bad.map((w) => `${w.name}${w.since ? `, failing since ${w.since.slice(0, 10)}` : ""}`).join("; "),
  };
}

export function buildHealthReport(s: HubSignals, nowIso: string): HubHealthReport {
  const slow = slowTimesCheck(s.slowTimes);
  const checks = [
    databaseCheck(s.db),
    sizeCheck(s.dbSizeBytes),
    emailCheck(s.emails),
    historyCheck(s.history),
    scanCheck(s.scans),
    goodsCheck(s.goodsLeft),
    backgroundCheck(s.background, Date.parse(nowIso)),
    bannerCheck(s.banner, Date.parse(nowIso), slow?.status === "warning"),
    endpointCheck(s.endpoints),
    slow,
    scanTimesCheck(s.scanTimes),
    ...jobChecks(s.jobs, Date.parse(nowIso)),
    githubCheck(s.github, Date.parse(nowIso)),
  ]
    .filter((c): c is HubCheck => c !== null)
    .slice(0, MAX_CHECKS)
    .map((c) => ({
      ...c,
      value: cut(c.value, 40),
      summary: cut(c.summary, 200),
      ...(c.detail ? { detail: cut(c.detail, MAX_DETAIL) } : {}),
    }));
  const counts: HubHealthReport["counts"] = {
    emails_waiting: s.emails?.waiting ?? null,
    emails_failed_24h: s.emails?.failed24h ?? null,
    emails_failed_total: s.emails?.failedTotal ?? null,
    emails_failed_open: s.emails?.failedOpen ?? null,
    emails_without_file: s.emails?.withoutFile ?? null,
    history_not_saved: s.history?.unsaved ?? null,
    history_given_up: s.history?.givenUp ?? null,
    db_size_gb: s.dbSizeBytes === null ? null : Math.round((s.dbSizeBytes / GB) * 100) / 100,
    scans_waiting: s.scans?.waiting ?? null,
    scans_failed_24h: s.scans?.failed24h ?? null,
    finished_goods_not_in_stock: s.goodsLeft,
  };
  if (s.banner?.live) {
    counts.p95_ms_24h = s.banner.inputs.p95;
    counts.server_errors_24h = s.banner.inputs.fiveXX;
    counts.screen_errors_24h = s.banner.inputs.feErrCount;
    counts.requests_24h = s.banner.inputs.requests ?? null;
    // Already counted for the dashboard's sparkline, so the hub gets it for free.
    if (s.banner.hourly?.length) counts.requests_by_hour = s.banner.hourly.map((n) => Math.round(n)).join(",");
  }
  return {
    ok: s.db.ok && !checks.some((c) => c.status === "critical"),
    time: nowIso,
    db: s.db,
    counts: Object.fromEntries(Object.entries(counts).slice(0, MAX_COUNTS)),
    checks,
    problems: s.problems.slice(0, MAX_PROBLEMS).map((p) => ({
      at: cut(p.at, 40),
      what: cut(p.what, 200),
      where: p.where ? cut(p.where, 120) : null,
      error: p.error ? cut(p.error, 300) : null,
    })),
  };
}

// ── Reading the signals ──────────────────────────────────────────────────────

const READ_TIMEOUT_MS = 8_000;
const SEND_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      // eslint-disable-next-line no-restricted-syntax -- server-side read timeout, not UI
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function attempt<T>(name: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await within(read(), READ_TIMEOUT_MS);
  } catch (e) {
    console.warn(`[health-hub] ${name} not read:`, e instanceof Error ? e.message : e);
    return null;
  }
}

const num = (v: unknown) => Number(v) || 0;
// timestamptz comes back as a Date, TEXT columns as a string.
const iso = (v: unknown) => {
  const t = v ? new Date(v as string).getTime() : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : "";
};
const minutesSince = (v: unknown, now: number) => {
  const t = iso(v);
  return t ? Math.max(0, Math.round((now - Date.parse(t)) / 60_000)) : 0;
};

export interface HealthHubDeps {
  db: D1Database;
  measureBanner: () => Promise<BannerMeasure>;
  measureEndpoints: () => Promise<EndpointRow[] | null>;
  measureSlowTimes: () => Promise<SlowTimes | null>;
  measureScanTimes?: () => Promise<ScanTimes | null>;
  /** Where the errors of the last day were (error-places.ts). */
  measureErrorPlaces: () => Promise<HubProblem[] | null>;
  /** Work nobody is watching (health-jobs.ts). */
  readJobs?: () => Promise<JobSignals>;
  /** The last run of the five-minute job (background-run.ts). */
  readBackground?: () => Promise<BackgroundRun | null>;
  readGithub?: () => Promise<{ configured: boolean; error?: string; failing?: { name: string; since: string }[] }>;
  now?: Date;
}

export async function collectSignals(deps: HealthHubDeps): Promise<HubSignals> {
  const { db } = deps;
  const now = (deps.now ?? new Date()).getTime();
  const since = new Date(now - DAY_MS).toISOString();
  const nowIso = new Date(now).toISOString();

  const t0 = Date.now();
  const alive = await attempt("database", async () => {
    await db.prepare("SELECT 1 AS ok").first();
    return true;
  });
  const dbState: HubSignals["db"] = alive
    ? { ok: true, latency_ms: Date.now() - t0 }
    : { ok: false, latency_ms: null, error: "database did not answer" };

  const [banner, endpoints, slowTimes, errorPlaces, scanTimes, github] = await Promise.all([
    attempt("speed and errors", deps.measureBanner),
    attempt("endpoints", deps.measureEndpoints),
    attempt("slow times", deps.measureSlowTimes),
    attempt("error places", deps.measureErrorPlaces),
    attempt("scan times", async () => deps.measureScanTimes?.() ?? null),
    attempt("jobs on GitHub", async () => {
      const read = await deps.readGithub?.();
      return read && !read.error ? { configured: read.configured, failing: read.failing ?? [] } : null;
    }),
  ]);
  const signals: HubSignals = { db: dbState, emails: null, history: null, scans: null, goodsLeft: null, dbSizeBytes: null, banner, endpoints, slowTimes, scanTimes, github, problems: [] };
  if (deps.readBackground) {
    const read = deps.readBackground;
    const answer = await attempt("background work", async () => ({ run: await read() }));
    signals.background = answer ? answer.run ?? undefined : null;
  }
  if (!alive) {
    signals.problems.push({ at: nowIso, what: "The database did not answer the health check" });
    return signals;
  }

  signals.emails = await attempt("emails", async () => {
    const waiting = await db
      .prepare(
        "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM outbox_emails WHERE status IN ('PENDING','RETRYING','SENDING')",
      )
      .first<{ n: number | string; oldest: unknown }>();
    const failed = await db
      .prepare(
        `SELECT SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS total,
                SUM(CASE WHEN status = 'FAILED' AND last_attempt_at >= ? THEN 1 ELSE 0 END) AS recent,
                SUM(CASE WHEN ${FAILED_OPEN} THEN 1 ELSE 0 END) AS open,
                SUM(CASE WHEN status = 'SENT' AND ${STILL_COUNTS} THEN 1 ELSE 0 END) AS nofile
           FROM outbox_emails
          WHERE status = 'FAILED' OR (status = 'SENT' AND last_error LIKE '${SENT_WITHOUT_FILE}%')`,
      )
      .bind(since, since, since)
      .first<{ total: number | string | null; recent: number | string | null; open: number | string | null; nofile: number | string | null }>();
    return {
      waiting: num(waiting?.n),
      oldestMinutes: minutesSince(waiting?.oldest, now),
      failed24h: num(failed?.recent),
      failedTotal: num(failed?.total),
      failedOpen: num(failed?.open),
      withoutFile: num(failed?.nofile),
    };
  });

  signals.history = await attempt("history", async () => {
    await ensureAuditDlq(db);
    const r = await db
      .prepare(
        "SELECT COUNT(*) AS n, MIN(attempted_at) AS oldest, SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS parked FROM audit_dlq WHERE replayed_at IS NULL",
      )
      .bind(MAX_ATTEMPTS)
      .first<{ n: number | string; oldest: unknown; parked: number | string | null }>();
    return { unsaved: num(r?.n), oldestMinutes: minutesSince(r?.oldest, now), givenUp: num(r?.parked) };
  });

  signals.dbSizeBytes = await attempt("database size", async () => {
    const r = await db.prepare("SELECT pg_database_size(current_database()) AS bytes").first<{ bytes: number | string }>();
    const bytes = Number(r?.bytes);
    if (!(bytes > 0)) throw new Error("no size returned");
    return bytes;
  });

  signals.scans = await attempt("scans", async () => {
    // Whatever its age: the sweep closes what was left in a closed upload window (scan-queue.ts).
    const waiting = await db
      .prepare(
        "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM scan_queue WHERE status IN ('queued','processing')",
      )
      .first<{ n: number | string; oldest: unknown }>();
    const failed = await db
      .prepare(`SELECT COUNT(*) AS n FROM scan_queue WHERE status = 'failed' AND completed_at >= ? AND COALESCE(error, '') NOT LIKE '${NOT_FINISHED}%'`)
      .bind(since)
      .first<{ n: number | string }>();
    return { waiting: num(waiting?.n), oldestMinutes: minutesSince(waiting?.oldest, now), failed24h: num(failed?.n) };
  });

  if (deps.readJobs) {
    signals.jobs = (await attempt("work nobody watches", deps.readJobs))
      ?? { mailIn: null, chatNotices: null, ledger: null, backup: null, push: null, sister: null };
  }

  signals.goodsLeft = await attempt("finished goods", async () => {
    // Today's are left out: the five-minute job may still be on its way to them.
    const today = mytYmd(nowIso);
    return (await findOrdersLeft(db)).filter((po) => po.completedDate.slice(0, 10) < today).length;
  });

  const emailProblems = await attempt("failed emails", async () => {
    const r = await db
      .prepare(
        `SELECT last_attempt_at AS at, last_error AS error FROM outbox_emails WHERE ${FAILED_OPEN} ORDER BY last_attempt_at DESC LIMIT 15`,
      )
      .bind(since)
      .all<{ at: unknown; error: unknown }>();
    return (r.results ?? []).map((x) => ({
      at: iso(x.at),
      what: "An email could not be sent",
      where: "Mail Center, Auto-sent",
      error: scrubError(x.error),
    }));
  });
  const historyProblems = await attempt("given-up history", async () => {
    const r = await db
      .prepare(
        "SELECT attempted_at AS at, error_kind AS kind, error_message AS error FROM audit_dlq WHERE replayed_at IS NULL AND attempts >= ? ORDER BY attempted_at DESC LIMIT 5",
      )
      .bind(MAX_ATTEMPTS)
      .all<{ at: unknown; kind: unknown; error: unknown }>();
    return (r.results ?? []).map((x) => ({
      at: iso(x.at),
      what: "A change history record could not be written",
      where: String(x.kind ?? ""),
      error: scrubError(x.error),
    }));
  });
  const scanProblems = await attempt("failed scans", async () => {
    const r = await db
      .prepare(
        `SELECT completed_at AS at, error AS error FROM scan_queue WHERE status = 'failed' AND completed_at >= ? AND COALESCE(error, '') NOT LIKE '${NOT_FINISHED}%' ORDER BY completed_at DESC LIMIT 15`,
      )
      .bind(since)
      .all<{ at: unknown; error: unknown }>();
    return (r.results ?? []).map((x) => ({
      at: iso(x.at),
      what: "A document scan failed",
      where: "Document upload",
      error: scrubError(x.error),
    }));
  });
  const newestFirst = (a: HubProblem, b: HubProblem) => b.at.localeCompare(a.at);
  const errors = [...(errorPlaces ?? []), ...slowPageProblems(slowTimes)];
  // A day with many failed mails must not push these off the list.
  const others = [...(emailProblems ?? []), ...(historyProblems ?? []), ...(scanProblems ?? [])].sort(newestFirst).slice(0, MAX_PROBLEMS - errors.length);
  signals.problems = [...errors, ...others].sort(newestFirst);
  if (emailProblems && historyProblems && scanProblems) {
    const of = (transfer: "email" | "history" | "scans", list: HubProblem[]) => list.map((p) => ({ ...p, transfer }));
    signals.transferItems = [...of("email", emailProblems), ...of("history", historyProblems), ...of("scans", scanProblems)];
  }
  return signals;
}

// ── Sending ──────────────────────────────────────────────────────────────────

let saidNotConfigured = false;

export async function sendHealthToHub(
  env: { IT_HUB_URL?: string; IT_HUB_API_KEY?: string },
  deps: HealthHubDeps & { sendDetails?: (target: { base: string; key: string }, signals: HubSignals, report: HubHealthReport) => Promise<unknown> },
): Promise<{ sent: boolean; reason?: string }> {
  try {
    const base = (env.IT_HUB_URL ?? "").trim().replace(/\/+$/, "");
    const key = (env.IT_HUB_API_KEY ?? "").trim();
    if (!base || !key) {
      if (!saidNotConfigured) console.log("[health-hub] IT_HUB_URL or IT_HUB_API_KEY not set; no report sent");
      saidNotConfigured = true;
      return { sent: false, reason: "not configured" };
    }
    const signals = await collectSignals(deps);
    const report = buildHealthReport(signals, (deps.now ?? new Date()).toISOString());
    const resp = await fetch(`${base}/api/v1/sys/health`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!resp.ok) {
      console.warn(`[health-hub] IT Hub answered ${resp.status}`);
      return { sent: false, reason: `IT Hub ${resp.status}` };
    }
    // The report has arrived. Whatever happens to the details, that stays true.
    try {
      await deps.sendDetails?.({ base, key }, signals, report);
    } catch (e) {
      console.warn("[health-hub] details failed:", e instanceof Error ? e.message : e);
    }
    return { sent: true };
  } catch (e) {
    console.warn("[health-hub] send failed:", e instanceof Error ? e.message : e);
    return { sent: false, reason: "send failed" };
  }
}
