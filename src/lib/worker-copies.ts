// What a worker page showed last time, kept on this phone: the page opens with it and the server's answer
// replaces it. The office pages have the same in cached-fetch.ts.
//
// Pay and hours are private: every copy carries the worker's id, only that worker is shown it, and signing
// out, a refused sign-in and the next worker's sign-in take all of them off the phone.
import { onForgetApiCache, saveLocal } from "./local-store";

export const WORKER_TOKEN_KEY = "hookka.worker.token";
export const WORKER_ME_KEY = "hookka.worker.me";
const PREFIX = "hookka.worker.copy:";
const KEEP = 30;
const MAX_AGE_MS = 4 * 24 * 60 * 60 * 1000; // a long weekend, as for the office lists
// Saved without the worker's id until 2026-12-26: the next worker on the phone saw them for a moment.
const OLD_KEYS = ["hookka.worker.todayCache", "hookka.worker.annCache"];

/** The id of the worker signed in on this phone, "" when nobody is. */
export function signedInWorker(): string {
  try {
    const me = JSON.parse(localStorage.getItem(WORKER_ME_KEY) ?? "null") as { id?: unknown } | null;
    return typeof me?.id === "string" ? me.id : "";
  } catch {
    return "";
  }
}

const keyOf = (worker: string, name: string) => `${PREFIX}${worker}:${name}`;

function copyKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").filter((k) => k.startsWith(PREFIX));
}

// A copy is stored as "<saved at>|<json>": its age is read without parsing it.
const savedAt = (raw: string | null) => Number(raw?.slice(0, raw.indexOf("|")) ?? 0) || 0;

/** What this worker saw last under `name`, at most four days ago. The caller checks its shape: an older release may have saved it. */
export function workerCopy(name: string): unknown {
  const worker = signedInWorker();
  if (!worker) return null;
  try {
    const raw = localStorage.getItem(keyOf(worker, name));
    if (!raw || Date.now() - savedAt(raw) > MAX_AGE_MS) return null;
    return JSON.parse(raw.slice(raw.indexOf("|") + 1));
  } catch {
    return null;
  }
}

/** Home's copy on a new morning: it knows the worker, not today's punch or pieces. */
export function onlyOfToday<T extends { date: string }>(copy: T, today: string): T {
  if (copy.date === today) return copy;
  return { ...copy, date: today, attendance: null, deptDay: null, pending: 0, inProgress: 0, doneToday: 0, doneByDept: {}, earningsSen: 0 };
}

/** Keep what `worker` was sent. `worker` is who asked: an answer that comes after someone else signed in is not kept. */
export function saveWorkerCopy(worker: string, name: string, answer: unknown): void {
  if (!worker || worker !== signedInWorker()) return;
  try {
    if (!saveLocal(keyOf(worker, name), `${Date.now()}|${JSON.stringify(answer)}`)) return;
    const keys = copyKeys();
    if (keys.length <= KEEP) return;
    keys.sort((a, b) => savedAt(localStorage.getItem(a)) - savedAt(localStorage.getItem(b)));
    for (const k of keys.slice(0, keys.length - KEEP)) localStorage.removeItem(k);
  } catch {
    /* no storage: the page asks the server as before */
  }
}

/** The server says this worker may not see it any more. */
export function dropWorkerCopy(name: string): void {
  try {
    localStorage.removeItem(keyOf(signedInWorker(), name));
  } catch {
    /* no storage */
  }
}

export function forgetWorkerCopies(): void {
  try {
    for (const k of [...copyKeys(), ...OLD_KEYS]) localStorage.removeItem(k);
  } catch {
    /* no storage */
  }
}

// A screen that crashed may have been given a copy it cannot draw (error-boundary.tsx).
onForgetApiCache(forgetWorkerCopies);
if (typeof window !== "undefined") {
  try {
    for (const k of OLD_KEYS) localStorage.removeItem(k);
  } catch {
    /* no storage */
  }
}
