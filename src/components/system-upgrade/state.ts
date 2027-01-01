// What the maintenance switch says and what this screen shows for it (docs/MAINTENANCE-SWITCH.md).
import { lastSaveEndedAt, savesInFlight } from "../../lib/saves-in-flight";

const ASK_LIMIT_MS = 10_000;
const ASK_EVERY_MS = 30_000;
const ASK_SOONER_MS = 10_000;
/** After a refusal another server may still answer "open" from memory for this long. */
const SERVERS_AGREE_AFTER_MS = 20_000;
/** A save that ended less than this ago may be one step of a longer one. */
const SAVE_CHAIN_MS = 3_000;
const REOPENED_SHOWN_MS = 30_000;
/** Between two tries of a read that is refused although another server already said "open". */
const ASK_AGAIN_MS = 1_000;

export type PlannedTimes = { startsAt: number; endsAt: number | null };

export type UpgradeAnswer = {
  state: "open" | "soon" | "closed";
  changedAt: number | null;
  startsAt: number | null;
  serverClosesAt: number | null;
  expectedEndAt: number | null;
  note: string;
  planned: PlannedTimes | null;
  cancelled: PlannedTimes | null;
  tester: boolean;
  askedAt: number;
  /** How far the server's clock is ahead of this device's. */
  clockAhead: number;
};

export type UpgradeScreen = "none" | "soon" | "covered" | "testing" | "reopened";

const at = (value: unknown): number | null => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

const times = (value: unknown): PlannedTimes | null => {
  const said = (value ?? {}) as { startsAt?: unknown; expectedEndAt?: unknown };
  const startsAt = at(said.startsAt);
  return startsAt === null ? null : { startsAt, endsAt: at(said.expectedEndAt) };
};

export function readAnswer(raw: Record<string, unknown>, askedAt: number): UpgradeAnswer {
  const { state, changedAt, note } = raw;
  if (state !== "open" && state !== "soon" && state !== "closed") throw new Error("No maintenance status");
  const said = (note ?? {}) as { en?: unknown };
  const serverNow = at(raw.now);
  return {
    state,
    changedAt: typeof changedAt === "number" ? changedAt : null,
    startsAt: at(raw.startsAt),
    serverClosesAt: at(raw.serverClosesAt),
    expectedEndAt: at(raw.expectedEndAt),
    note: typeof said.en === "string" ? said.en : "",
    planned: times(raw.planned),
    cancelled: times(raw.cancelled),
    tester: raw.tester === true,
    askedAt,
    clockAhead: serverNow === null ? 0 : serverNow - askedAt,
  };
}

let answer: UpgradeAnswer | undefined;
/** When this page first heard of the change it goes by. */
let heardAt = 0;
let refusedAt: number | null = null;
let closedAs: number | null = null;
let covered = false;
let saveRefused = false;
let reopenedAt: number | null = null;
let asking: Promise<UpgradeAnswer | undefined> | null = null;
let opening: { promise: Promise<void>; open: () => void } | null = null;
let direct: typeof fetch = (...args) => window.fetch(...args);
const listeners = new Set<() => void>();

/** The browser's own fetch: these questions are nobody's page load and nobody's save. */
export const askThrough = (browserFetch: typeof fetch): void => { direct = browserFetch; };

export const upgradeAnswer = (): UpgradeAnswer | undefined => answer;
export function watchUpgrade(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** "Open" from a server that has not heard of the closing yet must not lift the cover of one that has. */
const isOldOpen = (said: UpgradeAnswer): boolean =>
  said.state === "open" && said.changedAt !== null && answer !== undefined && answer.changedAt !== null
  && said.changedAt < answer.changedAt && said.askedAt - heardAt < SERVERS_AGREE_AFTER_MS;

async function askOnce(): Promise<UpgradeAnswer | undefined> {
  const askedAt = Date.now();
  try {
    const response = await direct("/api/system-upgrade", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(ASK_LIMIT_MS) });
    if (!response.ok) return undefined;
    const said = readAnswer((await response.json()) as Record<string, unknown>, askedAt);
    if (isOldOpen(said)) return answer;
    if (said.changedAt !== answer?.changedAt) heardAt = askedAt;
    answer = said;
    return answer;
  } catch {
    return undefined; // the last answer stays
  } finally {
    asking = null;
    for (const tell of listeners) tell();
  }
}

/** `fresh`: an answer to a question asked from now on, not one that is already on its way. */
export async function askUpgrade(fresh = false): Promise<UpgradeAnswer | undefined> {
  if (fresh && asking) await asking;
  return (asking ??= askOnce());
}

function newerThanRefusal(said: UpgradeAnswer): boolean {
  if (refusedAt === null || said.state === "closed") return true;
  if (closedAs !== null && said.changedAt !== null && said.changedAt > closedAs) return true;
  return said.askedAt - refusedAt >= SERVERS_AGREE_AFTER_MS;
}

const stillSaving = () => savesInFlight() > 0 || Date.now() - lastSaveEndedAt() < SAVE_CHAIN_MS;

/**
 * Pages that keep working while the system is closed: a guest books a meeting room in the IT Hub, and a survey reply is
 * kept. They are covered only once the server has refused them something.
 */
const keepsWorking = (): boolean => /^\/(book|s)\//.test(window.location.pathname);

function blocked(said: UpgradeAnswer | undefined, now: number): boolean {
  if (!said) return refusedAt !== null;
  if (said.tester) return false;
  if (refusedAt === null && !covered && keepsWorking()) return false;
  if (!newerThanRefusal(said)) return true;
  if (said.state !== "soon") return said.state === "closed";
  const serverNow = now + said.clockAhead;
  if (said.startsAt === null || serverNow < said.startsAt) return false;
  return covered || !stillSaving() || serverNow >= (said.serverClosesAt ?? said.startsAt);
}

/** What the person sees now. Once covered it stays covered until an answer says open. */
export function upgradeScreen(said: UpgradeAnswer | undefined, now: number): UpgradeScreen {
  if (said?.state === "closed") closedAs = said.changedAt;
  if (blocked(said, now)) {
    covered = true;
    return "covered";
  }
  if (covered) {
    covered = false;
    saveRefused = false;
    reopenedAt = said?.tester ? null : now;
  }
  refusedAt = null;
  opening?.open();
  opening = null;
  if (said?.tester && said.state !== "open") return "testing";
  if (said?.state === "soon" && !(keepsWorking() && said.startsAt !== null && now + said.clockAhead >= said.startsAt)) return "soon";
  return reopenedAt !== null && now - reopenedAt < REOPENED_SHOWN_MS ? "reopened" : "none";
}

/** A press of this person was refused by this closing. */
export const pressRefused = (): boolean => saveRefused;
export const isCovered = (): boolean => covered;

export const nextAskIn = (said: UpgradeAnswer | undefined): number =>
  refusedAt !== null && said?.state !== "closed" ? ASK_SOONER_MS : ASK_EVERY_MS;

function whenOpen(signal: AbortSignal | null): Promise<void> {
  if (!opening) {
    let open = () => {};
    const promise = new Promise<void>((go) => { open = go; });
    opening = { promise, open };
  }
  if (!signal) return opening.promise;
  const left = new Promise<never>((_, stop) => {
    const gone = () => stop(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) gone();
    else signal.addEventListener("abort", gone, { once: true });
  });
  return Promise.race([opening.promise, left]);
}

function pressedJustNow(): boolean {
  const { userActivation } = navigator as { userActivation?: UserActivation };
  return userActivation?.isActive ?? true;
}

/** Is this our server saying "under maintenance"? */
export const isRefusal = (response: Response): boolean => response.status === 503 && response.headers.get("X-System-Upgrade") === "closed";

/** A save was refused: the cover comes and says so. `own`: sent by the page on its own, nobody pressed anything. */
export function saveWasRefused(own: boolean): void {
  refusedAt = Date.now();
  if (!own && pressedJustNow()) saveRefused = true;
  for (const tell of listeners) tell();
  void askUpgrade();
}

/** A read was refused: the page gets its answer after the opening, instead of an error it would show. */
export async function readAfterOpening(ask: () => Promise<Response>, signal: AbortSignal | null): Promise<Response> {
  for (let first = true; ; first = false) {
    // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; a single short wait
    if (!first) await new Promise((go) => setTimeout(go, ASK_AGAIN_MS));
    refusedAt = Date.now();
    for (const tell of listeners) tell();
    void askUpgrade();
    await whenOpen(signal);
    const response = await ask();
    if (!isRefusal(response)) return response;
  }
}

/** For tests: forget everything. */
export function resetUpgradeState(): void {
  answer = undefined;
  heardAt = 0;
  refusedAt = closedAs = reopenedAt = null;
  covered = saveRefused = false;
  asking = null;
  opening = null;
}

const setCookie = (value: string, rest: string) => {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `hz_tester=${encodeURIComponent(value)}; path=/; SameSite=Lax${secure}${rest}`;
};
export const keepTesterCode = (code: string): void => setCookie(code, "");
export const dropTesterCode = (): void => setCookie("", "; Max-Age=0");
