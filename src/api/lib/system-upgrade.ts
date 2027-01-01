// The maintenance switch, server side (docs/MAINTENANCE-SWITCH.md): is this system open, about to close, or closed?
// The switch itself is in the IT Hub; this only asks the hub and remembers what it said. No answer = open.
import { isPreviewHostname } from "./db-url";

const HUB_STATE_URL = "https://support.houzscentury.com/api/system-upgrade/state";
export const FRESH_MS = 15_000;
/** A save is not let in on an "open" that was asked for longer ago than this. */
export const SAVE_ASKS_AFTER_MS = 90_000;
const HUB_LIMIT_MS = 1_500;
const SAVED_LIMIT_MS = 1_000;
const WARNING_MS = 90_000;
const ANNOUNCED_MS = 15 * 60_000;
const CONFIRMED_WITHIN_MS = 5 * 60_000;
const SAVE_SOON_AGAIN_MS = 60_000;
const LONGEST_OVERRIDE_MS = 24 * 60 * 60_000;
/** When a kept item first came. Read by two routes only, each behind its own secret. */
export const CAME_AT_HEADER = "x-came-at";
const CODE = /^[A-Z0-9]{2,12}$/;

export type UpgradeEnv = {
  SESSION_CACHE?: KVNamespace;
  SYSTEM_UPGRADE_CODE?: string;
  SYSTEM_UPGRADE_FORCE_OPEN_UNTIL?: string;
  SYSTEM_UPGRADE_HOLD_KEYS?: string;
  CRON_SECRET?: string;
  PUSH_CRON_SECRET?: string;
  MAIL_INBOUND_SECRET?: string;
  IT_HUB_WEBHOOK_SECRET?: string;
  API_CORS_ORIGIN?: string;
};

export type UpgradePhase = "open" | "soon" | "closed";
export type PlannedTimes = { startsAt: string; expectedEndAt: string | null };

export type UpgradeWindow = {
  changedAt: number;
  on: boolean;
  windowId: string | null;
  startsAt: number | null;
  serverClosesAt: number | null;
  expectedEndAt: string | null;
  note: string;
  testerHash: string | null;
  cancelled: PlannedTimes | null;
};

export type KnownUpgrade = { window: UpgradeWindow; confirmedAt: number };
export type UpgradeStatus = { phase: UpgradePhase; window: UpgradeWindow | null; forcedOpenUntil: string | null };
export type KeepAlive = (work: Promise<unknown>) => void;

type Memory = {
  known: KnownUpgrade | null;
  saved: KnownUpgrade | null;
  /** When the last question ended, answered or not. */
  checkedAt: number;
  acceptedAskedAt: number;
  asking: { since: number; answer: Promise<void> } | null;
};

const memories = new Map<string, Memory>();
const logged = new Set<string>();

function logOnce(key: string, message: string): void {
  if (logged.has(key)) return;
  logged.add(key);
  console.error(`[system-upgrade] ${message}`);
}

/** For tests: forget everything this process has learnt. */
export function forgetUpgradeState(): void {
  memories.clear();
  logged.clear();
}

const isLocal = (url: string): boolean => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);

/**
 * HK on the live site, HK-TEST on the test site and on a developer's computer. Both are served with the same settings
 * (wrangler.toml [vars]), so the address decides, by the rule that also picks the database.
 */
export function upgradeCode(env: UpgradeEnv, requestUrl: string): string | null {
  const code = (env.SYSTEM_UPGRADE_CODE ?? "").trim();
  if (!CODE.test(code) || !env.SESSION_CACHE) {
    logOnce("code", "SYSTEM_UPGRADE_CODE or the key store is not set: the maintenance gate is off");
    return null;
  }
  return isPreviewHostname(requestUrl) || isLocal(requestUrl) ? `${code}-TEST` : code;
}

/** Everything of the switch is kept in the key store: it must be readable while the database is being worked on. */
export function upgradeStore(env: UpgradeEnv): KVNamespace {
  if (!env.SESSION_CACHE) throw new Error("no key store");
  return env.SESSION_CACHE;
}
export const upgradeKey = (code: string, rest: string): string => `system-upgrade/${code}/${rest}`;

const instant = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : null;
};
const instantText = (value: unknown): string | null => (instant(value) === null ? null : String(value));

function readCancelled(raw: unknown): PlannedTimes | null {
  const r = raw as Record<string, unknown> | null | undefined;
  const startsAt = instantText(r?.startsAt);
  return startsAt === null ? null : { startsAt, expectedEndAt: instantText(r?.expectedEndAt) };
}

export function readWindow(raw: unknown): UpgradeWindow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.changedAt !== "number" || !Number.isFinite(r.changedAt) || typeof r.on !== "boolean") return null;
  const startsAt = instant(r.startsAt);
  if (r.on && startsAt === null) return null;
  const note = typeof r.note === "string" ? r.note : (r.note as Record<string, unknown> | null | undefined)?.en;
  return {
    changedAt: r.changedAt,
    on: r.on,
    windowId: typeof r.windowId === "string" ? r.windowId : null,
    startsAt,
    serverClosesAt: startsAt === null ? null : Math.max(instant(r.serverClosesAt) ?? 0, startsAt + WARNING_MS),
    expectedEndAt: instantText(r.expectedEndAt),
    note: typeof note === "string" ? note.slice(0, 500) : "",
    testerHash: typeof r.testerHash === "string" && /^[0-9a-f]{64}$/i.test(r.testerHash) ? r.testerHash.toLowerCase() : null,
    cancelled: r.on ? null : readCancelled(r.cancelled),
  };
}

const NEVER_CLOSED: UpgradeWindow = {
  changedAt: 0, on: false, windowId: null, startsAt: null, serverClosesAt: null, expectedEndAt: null, note: "", testerHash: null, cancelled: null,
};

const isAnnounced = ({ on, startsAt }: UpgradeWindow, now: number): boolean => on && startsAt !== null && now >= startsAt - ANNOUNCED_MS;

/** What signed-in staff are told days ahead. It never changes what the server accepts. */
export function noticeOf(window: UpgradeWindow | null, now: number): { planned: PlannedTimes | null; cancelled: PlannedTimes | null } {
  const planned = window?.on && window.startsAt !== null && !isAnnounced(window, now)
    ? { startsAt: new Date(window.startsAt).toISOString(), expectedEndAt: window.expectedEndAt }
    : null;
  const cancelled = window?.cancelled && Date.parse(window.cancelled.startsAt) > now ? window.cancelled : null;
  return { planned, cancelled };
}

export function phaseOf(known: KnownUpgrade, now: number): UpgradePhase {
  const { serverClosesAt } = known.window;
  if (serverClosesAt === null || !isAnnounced(known.window, now)) return "open";
  if (now < serverClosesAt) return "soon";
  if (serverClosesAt - known.confirmedAt > CONFIRMED_WITHIN_MS) {
    logOnce(`unconfirmed:${known.window.changedAt}`, "a planned closing was not confirmed by the hub in time: staying open");
    return "open";
  }
  return "closed";
}

async function askHub(code: string): Promise<UpgradeWindow | null> {
  try {
    const res = await fetch(HUB_STATE_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(HUB_LIMIT_MS) });
    if (!res.ok) return null;
    const body = (await res.json()) as { v?: unknown; systems?: Record<string, unknown> } | null;
    if (body?.v !== 1 || typeof body.systems !== "object" || body.systems === null) return null;
    return code in body.systems ? readWindow(body.systems[code]) : NEVER_CLOSED;
  } catch {
    return null;
  }
}

const isNewer = (a: KnownUpgrade, b: KnownUpgrade | null): boolean =>
  b === null || a.window.changedAt > b.window.changedAt || (a.window.changedAt === b.window.changedAt && a.confirmedAt > b.confirmedAt);

async function readSaved(env: UpgradeEnv, code: string): Promise<KnownUpgrade | null> {
  const r = await upgradeStore(env).get<{ window?: Record<string, unknown>; confirmedAt?: unknown }>(upgradeKey(code, "state.json"), "json");
  if (!r?.window || typeof r.confirmedAt !== "number") return null;
  const time = (v: unknown) => (typeof v === "number" ? new Date(v).toISOString() : null);
  const window = readWindow({ ...r.window, startsAt: time(r.window.startsAt), serverClosesAt: time(r.window.serverClosesAt) });
  return window && { window, confirmedAt: r.confirmedAt };
}

/** The key store has no "only if unchanged", so the newest is checked just before. A live hub answer always wins over it. */
async function save(env: UpgradeEnv, code: string, known: KnownUpgrade): Promise<KnownUpgrade> {
  const stored = await readSaved(env, code);
  if (stored && !isNewer(known, stored)) return stored;
  await upgradeStore(env).put(upgradeKey(code, "state.json"), JSON.stringify(known));
  return known;
}

function worthSaving(known: KnownUpgrade, saved: KnownUpgrade | null): boolean {
  if (known.window.changedAt === 0) return false;
  if (!saved || known.window.changedAt !== saved.window.changedAt) return true;
  const closesAt = known.window.serverClosesAt;
  if (closesAt === null || !isAnnounced(known.window, known.confirmedAt) || saved.confirmedAt >= closesAt) return false;
  return known.confirmedAt >= closesAt || known.confirmedAt - saved.confirmedAt >= SAVE_SOON_AGAIN_MS;
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function learn(env: UpgradeEnv, code: string, memory: Memory, keepAlive: KeepAlive | null): Promise<void> {
  const askedAt = Date.now();
  const live = await askHub(code);
  if (live) {
    memory.checkedAt = Date.now();
    if (askedAt < memory.acceptedAskedAt) return;
    memory.acceptedAskedAt = askedAt;
    const known = { window: live, confirmedAt: askedAt };
    memory.known = known;
    if (!worthSaving(known, memory.saved)) return;
    const saving = save(env, code, known)
      .then((stored) => { memory.saved = stored; })
      .catch((e: unknown) => { console.error("[system-upgrade] the saved copy was not written:", why(e)); });
    if (phaseOf(known, Date.now()) === "closed" || !keepAlive) await saving;
    else keepAlive(saving);
    return;
  }
  try {
    const saved = await readSaved(env, code);
    if (saved && isNewer(saved, memory.known)) memory.known = saved;
    if (!memory.known) logOnce("unknown", "the hub and the saved copy gave no state: open");
  } catch (e) {
    console.error("[system-upgrade] the hub and the saved copy could not be read:", why(e));
  }
  memory.checkedAt = Date.now();
}

function ask(env: UpgradeEnv, code: string, memory: Memory, keepAlive: KeepAlive | null): Promise<void> {
  if (memory.asking && Date.now() - memory.asking.since < HUB_LIMIT_MS + SAVED_LIMIT_MS) return memory.asking.answer;
  const asking = { since: Date.now(), answer: Promise.resolve() };
  asking.answer = learn(env, code, memory, keepAlive).finally(() => {
    if (memory.asking === asking) memory.asking = null;
  });
  memory.asking = asking;
  keepAlive?.(asking.answer);
  return asking.answer;
}

function atMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // eslint-disable-next-line no-restricted-syntax -- server code: how long a request may wait for the hub
  const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export function forcedOpenUntil(env: UpgradeEnv, now: number): string | null {
  const raw = (env.SYSTEM_UPGRADE_FORCE_OPEN_UNTIL ?? "").trim();
  if (!raw) return null;
  const until = instant(raw);
  if (until === null || until - now > LONGEST_OVERRIDE_MS) {
    logOnce(`override:${raw}`, "SYSTEM_UPGRADE_FORCE_OPEN_UNTIL is not a time within the next 24 hours: ignored");
    return null;
  }
  return until > now ? new Date(until).toISOString() : null;
}

/**
 * How old an "open" may be before the hub is asked again and waited for.
 * `read`: any age. `save`: asked for, answered or not, in the last 90 seconds, so a hub that is away costs one wait and
 * not one per save. A number: really confirmed by the hub within that many milliseconds.
 */
export type OpenGoodFor = "read" | "save" | number;

function openIsGood(memory: Memory, now: number, goodFor: OpenGoodFor): boolean {
  const { known } = memory;
  if (known && isAnnounced(known.window, now)) return false;
  if (goodFor === "read") return memory.checkedAt > 0;
  if (goodFor === "save") return now - memory.checkedAt < SAVE_ASKS_AFTER_MS;
  return known !== null && now - known.confirmedAt < goodFor;
}

export async function upgradeStatus(env: UpgradeEnv, code: string, keepAlive: KeepAlive | null, goodFor: OpenGoodFor): Promise<UpgradeStatus> {
  const until = forcedOpenUntil(env, Date.now());
  if (until !== null) return { phase: "open", window: null, forcedOpenUntil: until };
  let memory = memories.get(code);
  if (!memory) memories.set(code, (memory = { known: null, saved: null, checkedAt: 0, acceptedAskedAt: 0, asking: null }));
  if (Date.now() - memory.checkedAt >= FRESH_MS) {
    const asking = ask(env, code, memory, keepAlive);
    if (!openIsGood(memory, Date.now(), goodFor) || !keepAlive) await atMost(asking, HUB_LIMIT_MS + SAVED_LIMIT_MS);
  }
  const { known } = memory;
  return { phase: known ? phaseOf(known, Date.now()) : "open", window: known?.window ?? null, forcedOpenUntil: null };
}

/** True from the announced start, 90 seconds before the server refuses, so a job does not begin work that would run into the closing. */
export const jobsPaused = ({ phase, window }: UpgradeStatus, now: number): boolean =>
  phase === "closed" || (phase === "soon" && window?.startsAt != null && now >= window.startsAt);
