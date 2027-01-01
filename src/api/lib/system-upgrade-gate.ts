// The outermost door (docs/MAINTENANCE-SWITCH.md): called by functions/api/[[route]].ts before the review copy, the
// database, sign-in and every route. Off and far from a closing it only reads a value in memory and lets go.
import { validateAnswers } from "./kpi-survey-token";
import { sessionRowKey } from "./session-token-hash";
import {
  CAME_AT_HEADER, FRESH_MS, jobsPaused, noticeOf, upgradeCode, upgradeStatus, type KeepAlive, type UpgradeEnv, type UpgradeStatus,
} from "./system-upgrade";
import { canKeep, heldCounts, holdItem, MAX_HELD_BYTES, noteRefusedClockIn, putBackHeld, type HeldItem, type HeldKind, type PutBackResult } from "./system-upgrade-held";
import { CATCH_UP_TICK, TIMED_JOBS, type JobRule } from "./system-upgrade-jobs";

export const UPGRADE_HEADER = "X-System-Upgrade";
export const UPGRADE_MESSAGE =
  "The system is under maintenance. This press was not accepted. If you already pressed Save before this message, check the list first.";
/** mail-sync/sync.mjs says it: every run posts the last days again, so a refusal loses nothing. */
const SENT_AGAIN_HEADER = "x-sent-again";

const STATUS_PATH = "/api/system-upgrade";
const MAIL_PATH = "/api/mail-center/inbound";
const EVENT_PATH = "/api/it-support/hub-events";
const CLOCK_PATH = "/api/worker/clock";
const SURVEY_PATH = /^\/api\/public\/survey\/[0-9a-f]{64}$/;
/** Booking a meeting room as a guest: lives in the IT Hub, never touches this database. */
const GUEST_BOOKING = /^\/api\/(v1\/)?public\/meetings\//;
const OPEN_PATHS = new Set(["/api/health", "/api/pg-ping"]);
const PUT_BACK_TICK = { jobs: true, startForMs: 4 * 60_000 };
const PUT_BACK_ASIDE = { jobs: false, startForMs: 15_000 };
const MOST_SURVEYS = 500;
let surveysKept = 0;

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isRead = (request: Request): boolean => request.method === "GET" || request.method === "HEAD";
const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

/** Compares hashes, so the time taken says nothing about the secret. */
async function sameSecret(given: string | null, expected: string | undefined): Promise<boolean> {
  if (!given || !expected || expected.length < 16) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function testerPass(request: Request): string {
  const header = request.headers.get("X-Tester-Pass");
  if (header) return header.trim();
  const cookie = /(?:^|;\s*)hz_tester=([^;]+)/.exec(request.headers.get("Cookie") ?? "")?.[1] ?? "";
  try {
    return decodeURIComponent(cookie).trim();
  } catch {
    return "";
  }
}

async function isTester(request: Request, status: UpgradeStatus): Promise<boolean> {
  const pass = testerPass(request);
  const hash = status.window?.testerHash;
  if (!pass || !hash || pass.length > 200) return false;
  return [...(await sha256(pass))].map((b) => b.toString(16).padStart(2, "0")).join("") === hash;
}

function answer(request: Request, env: UpgradeEnv, status: number, body: unknown, extra: Record<string, string> = {}): Response {
  const origin = request.headers.get("Origin") ?? "";
  const known = (env.API_CORS_ORIGIN ?? "").split(",").map((s) => s.trim().replace(/\/+$/, ""));
  return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Vary: "Origin",
      ...(origin && known.includes(origin) ? { "Access-Control-Allow-Origin": origin, "Access-Control-Expose-Headers": UPGRADE_HEADER } : {}),
      ...extra,
    },
  });
}

const iso = (at: number | null | undefined): string | null => (at == null ? null : new Date(at).toISOString());

async function detail(env: UpgradeEnv, code: string | null): Promise<Record<string, unknown>> {
  const counts = code
    ? await heldCounts(env, code).catch((e: unknown) => {
        console.error("[system-upgrade] the kept items could not be counted:", why(e));
        return { held: null, failed: null };
      })
    : { held: null, failed: null };
  const missing = [
    ...(code ? [] : ["The server does not know which system it is (SYSTEM_UPGRADE_CODE)."]),
    ...(canKeep(env) ? [] : ["The key that protects kept mail and answers is not set (SYSTEM_UPGRADE_HOLD_KEYS)."]),
    ...(code && counts.held === null ? ["The store for kept mail and answers does not answer (SESSION_CACHE)."] : []),
  ];
  return { ready: missing.length === 0, missing, ...counts };
}

/** What a route of this app answers, asked from inside: the door is not passed again. */
export type AskApp = (request: Request) => Promise<Response>;
type Door = { request: Request; env: UpgradeEnv; keepAlive: KeepAlive | null; askApp: AskApp };

async function ownStatus({ request, env, keepAlive, askApp }: Door, url: URL): Promise<Response> {
  const code = upgradeCode(env, request.url);
  const full = url.searchParams.get("detail") === "1";
  const status: UpgradeStatus = code ? await upgradeStatus(env, code, keepAlive, full ? 0 : FRESH_MS) : { phase: "open", window: null, forcedOpenUntil: null };
  const { phase } = status;
  const shown = phase === "open" ? null : status.window;
  const more = full ? await detail(env, code) : {};
  // The hub asks this after an opening, and the test site has no timer: what came from outside goes back at once.
  if (code && phase === "open" && keepAlive && Number(more.held) > 0) keepAlive(putBack(env, code, request.url, askApp, PUT_BACK_ASIDE));
  return answer(request, env, 200, {
    state: phase,
    covered: code !== null,
    forcedOpen: status.forcedOpenUntil !== null,
    forcedOpenUntil: status.forcedOpenUntil,
    changedAt: status.window?.changedAt ?? null,
    windowId: shown?.windowId ?? null,
    now: new Date().toISOString(),
    startsAt: iso(shown?.startsAt),
    serverClosesAt: iso(shown?.serverClosesAt),
    expectedEndAt: shown?.expectedEndAt ?? null,
    note: shown ? { en: shown.note, zh: "" } : null,
    ...noticeOf(status.window, Date.now()),
    tester: await isTester(request, status),
    ...more,
  });
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Under maintenance</title><body style="margin:0;min-height:100vh;box-sizing:border-box;padding:32px 28px;background:#13201c;color:#e7eae4;font:18px/1.55 system-ui,sans-serif"><h1 style="color:#fff">Under maintenance</h1><p>Hookka ERP is closed for a short time. Please open this again later.</p></body></html>`;

function refusal(request: Request, env: UpgradeEnv, status: UpgradeStatus): Response {
  const headers = { "Retry-After": "60", [UPGRADE_HEADER]: "closed" };
  // Somebody opened a file, a link in a mail or the way back from Google in the address bar.
  if (request.method === "GET" && /text\/html/i.test(request.headers.get("Accept") ?? "")) {
    return new Response(PAGE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...headers } });
  }
  return answer(request, env, 503, {
    success: false, error: UPGRADE_MESSAGE, message: UPGRADE_MESSAGE, code: "SYSTEM_UPGRADE", expectedEndAt: status.window?.expectedEndAt ?? null,
  }, headers);
}

async function keep(door: Door, code: string, kind: HeldKind, path: string, body: Uint8Array<ArrayBuffer>, said: unknown): Promise<Response | null> {
  try {
    await holdItem(door.env, code, { kind, path, body });
    return answer(door.request, door.env, 200, said);
  } catch (e) {
    console.error(`[system-upgrade] a ${kind} could not be kept:`, why(e));
    return null;
  }
}

const bodyOf = async (request: Request): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await request.clone().arrayBuffer());

/** What came from outside and would not come again. null = nothing of that kind, or it could not be kept. */
async function keepIncoming(door: Door, code: string, path: string): Promise<Response | null> {
  const { request, env } = door;
  if (request.method !== "POST" || Number(request.headers.get("Content-Length") ?? 0) > MAX_HELD_BYTES) return null;
  if (path === MAIL_PATH) {
    if (request.headers.get(SENT_AGAIN_HEADER) || !(await sameSecret(request.headers.get("x-mail-secret"), env.MAIL_INBOUND_SECRET))) return null;
    return keep(door, code, "mail", path, await bodyOf(request), { ok: true, held: true });
  }
  if (path === EVENT_PATH) {
    if (!(await sameSecret(request.headers.get("x-it-hub-secret"), env.IT_HUB_WEBHOOK_SECRET))) return null;
    return keep(door, code, "event", path, await bodyOf(request), { ok: true, held: true });
  }
  if (!SURVEY_PATH.test(path) || surveysKept >= MOST_SURVEYS) return null;
  const body = await bodyOf(request);
  if (body.length > 20_000) return null;
  try {
    if (!validateAnswers((JSON.parse(new TextDecoder().decode(body)) as { answers?: unknown } | null)?.answers)) return null;
  } catch {
    return null;
  }
  surveysKept += 1;
  return keep(door, code, "survey", path, body, { success: true });
}

/** A timed job that comes while the system is closing or closed. Only a caller with the secret is told more than "closed". */
async function pausedJob(door: Door, code: string, path: string, rule: Exclude<JobRule, "byHand">): Promise<Response | null> {
  const { request, env } = door;
  const ours = rule === "late"
    ? await sameSecret(request.headers.get("x-push-secret"), env.PUSH_CRON_SECRET)
    : await sameSecret(request.headers.get("x-cron-secret"), env.CRON_SECRET);
  if (!ours) return null;
  if (rule !== "kept") return answer(request, env, 200, { ok: true, paused: true });
  let body = await bodyOf(request);
  if (path === "/api/qc-pending/trigger") {
    const said = (await request.clone().json().catch(() => null)) as { slot?: unknown } | null;
    const { currentSlotIso } = await import("../routes/qc-pending");
    body = new TextEncoder().encode(JSON.stringify({ slot: typeof said?.slot === "string" ? said.slot : currentSlotIso() }));
  }
  return keep(door, code, "job", path, body, { ok: true, held: true });
}

async function putBackOne(env: UpgradeEnv, origin: string, askApp: AskApp, item: HeldItem): Promise<PutBackResult> {
  const secrets: Record<HeldKind, Record<string, string>> = {
    mail: { "x-mail-secret": env.MAIL_INBOUND_SECRET ?? "", [CAME_AT_HEADER]: item.at },
    event: { "x-it-hub-secret": env.IT_HUB_WEBHOOK_SECRET ?? "", [CAME_AT_HEADER]: item.at },
    survey: {},
    job: { "x-cron-secret": env.CRON_SECRET ?? "" },
  };
  const request = new Request(origin + item.path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...secrets[item.kind] },
    body: item.body,
  });
  // A job gets a run of its own, as it has from the timer: some work out a whole month of pay.
  const res = item.kind === "job" ? await fetch(request, { signal: AbortSignal.timeout(10 * 60_000) }) : await askApp(request);
  const text = await res.text().catch(() => "");
  let said: { error?: unknown; state?: unknown; held?: unknown } = {};
  try {
    said = (JSON.parse(text) as typeof said | null) ?? {};
  } catch {
    // Not one of our own answers: the number decides.
  }
  // The next maintenance began just now: the door wrote the job down again instead of running it.
  if (item.kind === "job" && said.held === true) return { finished: false, why: "The system closed again before it ran.", retry: true };
  if (res.ok) return { finished: true };
  // Nobody made this link, or its one reply is already in.
  if (item.kind === "survey" && (res.status === 404 || said.state === "USED")) return { finished: true };
  const reason = typeof said.error === "string" ? said.error : `The answer was ${res.status}.`;
  return { finished: false, why: reason, retry: item.kind === "job" || res.status >= 500 || res.status === 429 };
}

async function putBack(env: UpgradeEnv, code: string, url: string, askApp: AskApp, limits: typeof PUT_BACK_TICK): Promise<void> {
  const open = async () => !jobsPaused(await upgradeStatus(env, code, null, FRESH_MS), Date.now());
  try {
    const { origin } = new URL(url);
    const done = await putBackHeld(env, code, limits, open, (item) => putBackOne(env, origin, askApp, item));
    if (done.finished + done.waiting + done.failed > 0) console.log(`[system-upgrade] put back ${done.finished}, waiting ${done.waiting}, for a person ${done.failed}`);
  } catch (e) {
    console.error("[system-upgrade] the kept items could not be put back:", why(e));
  }
}

/** After the 5-minute tick did its own work: what was kept goes back. The timer waits for the answer, so this may take its time. */
export async function afterTick(request: Request, env: UpgradeEnv, answered: Response, askApp: AskApp): Promise<void> {
  if (request.method !== "POST" || !answered.ok || new URL(request.url).pathname !== CATCH_UP_TICK) return;
  const code = upgradeCode(env, request.url);
  if (code && canKeep(env)) await putBack(env, code, request.url, askApp, PUT_BACK_TICK);
}

async function listForHr({ request, env }: Door, code: string): Promise<void> {
  const token = request.headers.get("x-worker-token");
  if (!token || token.length > 200) return;
  try {
    const body = (await request.clone().json()) as { action?: unknown } | null;
    await noteRefusedClockIn(env, code, await sessionRowKey(token), body?.action === "CLOCK_OUT");
  } catch (e) {
    console.error("[system-upgrade] a refused clock-in was not listed:", why(e));
  }
}

/** Answers the request itself (status address, refusal, kept item), or null to let it through. */
export async function systemUpgradeGate(door: Door): Promise<Response | null> {
  const { request, env, keepAlive } = door;
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === STATUS_PATH && isRead(request)) return ownStatus(door, url);
  if (request.method === "OPTIONS" || GUEST_BOOKING.test(path) || (isRead(request) && OPEN_PATHS.has(path))) return null;
  const code = upgradeCode(env, request.url);
  if (!code) return null;
  const rule = request.method === "POST" ? TIMED_JOBS[path] : undefined;
  const status = await upgradeStatus(env, code, keepAlive, rule ? FRESH_MS : isRead(request) ? "read" : "save");
  if (status.phase === "open") return null;
  if (rule && rule !== "byHand" && jobsPaused(status, Date.now())) return (await pausedJob(door, code, path, rule)) ?? refusal(request, env, status);
  if (status.phase !== "closed" || (await isTester(request, status))) return null;
  const kept = await keepIncoming(door, code, path);
  if (kept) return kept;
  if (request.method === "POST" && path === CLOCK_PATH) await listForHr(door, code);
  return refusal(request, env, status);
}
