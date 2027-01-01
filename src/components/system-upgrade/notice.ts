// The line about a planned or cancelled maintenance: who sees it, and OK.
import { isAuthenticated } from "@/lib/auth";
import { WORKER_TOKEN_KEY } from "@/lib/worker-copies";
import type { UpgradeAnswer } from "./state";
import { spoken } from "./words";

const SEEN = "hookka.maintenance-seen";
const HOUR_MS = 60 * 60_000;
/** Opened by people without an account, or before signing in. */
const NOT_STAFF = /^\/(login|forgot-password|reset-password|invite|book|track|d|r|p|s)(\/|$)/;

export type UpgradeNotice = { kind: "planned" | "cancelled"; key: string; startsAt: number; endsAt: number | null };
type Seen = { key: string; at: number };
let hiddenHere: Seen | null = null;

const workerSignedIn = (): boolean => {
  try {
    return !!localStorage.getItem(WORKER_TOKEN_KEY);
  } catch {
    return false;
  }
};

/** Who is at this screen: a worker in the worker app, somebody of the office, or neither. */
export function signedInAs(): "worker" | "office" | null {
  const path = window.location.pathname;
  if (/^\/worker(\/|$)/.test(path)) return workerSignedIn() && path !== "/worker/login" ? "worker" : null;
  return !NOT_STAFF.test(path) && isAuthenticated() ? "office" : null;
}

function lastSeen(): Seen | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SEEN) ?? "null") as Partial<Seen> | null;
    return typeof raw?.key === "string" && typeof raw.at === "number" ? { key: raw.key, at: raw.at } : hiddenHere;
  } catch {
    return hiddenHere;
  }
}

/** OK was pressed. A new time is a new key, so it shows again. */
export function noticeSeen(notice: UpgradeNotice, now: number): void {
  hiddenHere = { key: notice.key, at: now };
  try {
    localStorage.setItem(SEEN, JSON.stringify(hiddenHere));
  } catch {
    // Kept for this page only.
  }
}

function hidden(notice: UpgradeNotice, now: number): boolean {
  const seen = lastSeen();
  if (seen?.key !== notice.key) return false;
  if (notice.kind === "cancelled") return true;
  const hourBefore = notice.startsAt - HOUR_MS;
  return spoken(seen.at).day === spoken(now).day && !(now >= hourBefore && seen.at < hourBefore);
}

export function upgradeNotice(answer: UpgradeAnswer | undefined, now: number): UpgradeNotice | null {
  if (answer?.state !== "open") return null;
  const said = answer.planned ?? answer.cancelled;
  if (!said || said.startsAt <= now || signedInAs() === null) return null;
  const kind = answer.planned ? "planned" : "cancelled";
  const notice: UpgradeNotice = { kind, key: `${kind}:${said.startsAt}:${said.endsAt ?? ""}`, startsAt: said.startsAt, endsAt: said.endsAt };
  return hidden(notice, now) ? null : notice;
}
