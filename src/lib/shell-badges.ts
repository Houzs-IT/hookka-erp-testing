// ---------------------------------------------------------------------------
// shell-badges — the one read behind every menu badge (GET /api/shell/badges).
//
// One timer and one request a minute for the whole app, however many badges are
// on screen. A hidden tab asks only when something needs it (the desktop bell's
// OS pop-up), and then only for the notification count. A count the server
// could not read comes back null: the last known number stays.
// ---------------------------------------------------------------------------
import { useEffect, useSyncExternalStore } from "react";
import { subscribeNotifications } from "./notifications-feed";
import { AI_APPROVALS_CHANGED } from "./ai-approvals";

export const SHELL_BADGES_URL = "/api/shell/badges";
const EVERY_MS = 60_000;
/** A screen that opens just after a read uses that answer. */
const FRESH_MS = 15_000;

export type BadgeName = "notifications" | "mail" | "meetings" | "it" | "aiApprovals";
export type NotificationCounts = { total: number; critical: number; warning: number; info: number; latest: string };
export type ShellBadges = {
  notifications: NotificationCounts;
  mail: number;
  meetings: number;
  it: number;
  aiApprovals: number;
  /** The notification counts have been read at least once. */
  loaded: boolean;
};

const EMPTY: ShellBadges = {
  notifications: { total: 0, critical: 0, warning: 0, info: 0, latest: "" },
  mail: 0,
  meetings: 0,
  it: 0,
  aiApprovals: 0,
  loaded: false,
};

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** The reply laid over what is already known. Absent or null = keep. */
export function mergeBadges(prev: ShellBadges, body: unknown): ShellBadges {
  const b = (body ?? {}) as Partial<Record<BadgeName, unknown>>;
  const next = { ...prev };
  for (const name of ["mail", "meetings", "it", "aiApprovals"] as const) {
    if (b[name] !== null && b[name] !== undefined) next[name] = count(b[name]);
  }
  const n = b.notifications as Partial<NotificationCounts> | null | undefined;
  if (n) {
    next.notifications = {
      total: count(n.total),
      critical: count(n.critical),
      warning: count(n.warning),
      info: count(n.info),
      latest: String(n.latest ?? ""),
    };
    next.loaded = true;
  }
  return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
}

let state = EMPTY;
let fullReadAt = 0;
const inflight = new Map<BadgeName | "", Promise<void>>();
const listeners = new Set<() => void>();
let hiddenSubscribers = 0;
let stop: (() => void) | null = null;

function load(only: BadgeName | "" = "", fresh = false): Promise<void> {
  const running = inflight.get(only);
  if (running) return running;
  const q = new URLSearchParams();
  if (only) q.set("only", only);
  if (fresh) q.set("fresh", "1");
  const query = q.toString(); // not q.size: older iPhones lack it
  const url = query ? `${SHELL_BADGES_URL}?${query}` : SHELL_BADGES_URL;
  const request = fetch(url, { credentials: "include" })
    .then(async (res) => {
      if (!res.ok) return;
      const next = mergeBadges(state, await res.json());
      if (!only) fullReadAt = Date.now();
      if (next === state) return;
      state = next;
      listeners.forEach((l) => l());
    })
    .catch(() => {
      /* a badge is a nudge: keep the last numbers */
    })
    .finally(() => inflight.delete(only));
  inflight.set(only, request);
  return request;
}

/**
 * Re-read one badge now, after this person changed it. A request already on the
 * way may have left before the change, so wait for it first.
 */
export function refreshShellBadge(name: BadgeName): Promise<void> {
  const running = [inflight.get(""), inflight.get(name)].filter(Boolean);
  return running.length ? Promise.all(running).then(() => load(name, true)) : load(name, true);
}

const visible = () => document.visibilityState === "visible";
const onShow = () => {
  if (visible() && Date.now() - fullReadAt >= FRESH_MS) void load();
};

function start(): () => void {
  // eslint-disable-next-line no-restricted-syntax -- one module timer shared by every badge, cleared when the last one leaves
  const timer = window.setInterval(() => {
    if (visible()) void load();
    else if (hiddenSubscribers > 0) void load("notifications");
  }, EVERY_MS);
  const unsubscribe = subscribeNotifications(() => void refreshShellBadge("notifications"));
  const onApproval = () => void refreshShellBadge("aiApprovals");
  window.addEventListener(AI_APPROVALS_CHANGED, onApproval);
  window.addEventListener("focus", onShow);
  document.addEventListener("visibilitychange", onShow);
  return () => {
    window.clearInterval(timer);
    unsubscribe();
    window.removeEventListener(AI_APPROVALS_CHANGED, onApproval);
    window.removeEventListener("focus", onShow);
    document.removeEventListener("visibilitychange", onShow);
  };
}

/** `whenHidden`: keep the notification count coming while the tab is out of sight. */
export function subscribeShellBadges(listener: () => void, whenHidden = false): () => void {
  listeners.add(listener);
  if (whenHidden) hiddenSubscribers++;
  if (listeners.size === 1) stop = start();
  if (Date.now() - fullReadAt >= FRESH_MS) void load();
  return () => {
    if (!listeners.delete(listener)) return;
    if (whenHidden) hiddenSubscribers--;
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}

const snapshot = () => state;

export function useShellBadges(): ShellBadges {
  return useSyncExternalStore(subscribeShellBadges, snapshot, () => EMPTY);
}

/** The bell's read: the same numbers, kept coming while the tab is hidden. */
export function useShellBadgesWhileHidden(): ShellBadges {
  const badges = useSyncExternalStore(subscribeShellBadges, snapshot, () => EMPTY);
  useEffect(() => subscribeShellBadges(() => {}, true), []);
  return badges;
}
