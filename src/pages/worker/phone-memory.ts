// What the worker home keeps on the phone between visits. Phones are shared on
// the floor, so all of it belongs to one worker: the one who is signed in.
import { WORKER_ME_KEY } from "@/layouts/WorkerLayout";

export function signedInWorkerId(): string {
  try {
    const me = JSON.parse(localStorage.getItem(WORKER_ME_KEY) ?? "null") as { id?: unknown } | null;
    return typeof me?.id === "string" ? me.id : "";
  } catch {
    return "";
  }
}

/** The copy the signed-in worker left here, or null. */
export function readCopy<T>(key: string): T | null {
  try {
    const kept = JSON.parse(localStorage.getItem(key) ?? "null") as { by?: string; val?: T } | null;
    return kept?.by && kept.by === signedInWorkerId() ? (kept.val ?? null) : null;
  } catch {
    return null; // corrupt or unavailable storage
  }
}

/** `workerId`: who asked for `val`, which need not be who is signed in by now. */
export function writeCopy(key: string, workerId: string, val: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify({ by: workerId, val }));
  } catch {
    /* storage full or private mode */
  }
}

/** Copies from before this file: they do not say whose they are. */
export function dropOldCopies(): void {
  try {
    localStorage.removeItem("hookka.worker.todayCache");
    localStorage.removeItem("hookka.worker.annCache");
  } catch {
    /* ignore */
  }
}

/**
 * Where the signed-in worker's own marks ("Got it", "seen") are kept. The marks
 * the phone used to keep for everybody go to the first worker who opens the
 * page, so nothing he tapped comes back; the next worker starts with what the
 * server knows about him. May throw like localStorage does: call it in a try.
 */
export function ownMarks(key: string): string {
  const id = signedInWorkerId();
  if (!id) return key;
  const own = `${key}.${id}`;
  const shared = localStorage.getItem(key);
  if (shared !== null) {
    if (localStorage.getItem(own) === null) localStorage.setItem(own, shared);
    localStorage.removeItem(key);
  }
  return own;
}
