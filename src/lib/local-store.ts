// localStorage can be full. The saved API lists are only a cache, so they are
// the first thing to go when a personal setting or a sign-out needs the room.
export const API_CACHE_PREFIX = "hookka-cache:";

const dropListeners = new Set<() => void>();
/** For copies of the lists kept outside localStorage (cached-fetch's memory). */
export function onForgetApiCache(listener: () => void): void {
  dropListeners.add(listener);
}

// A saved list is `hookka-cache:<shape>:/api/...`. The other keys under the prefix are records (what a phone
// scan already made), which only a sign-out removes.
const SAVED_LIST = /^hookka-cache:[^:]*:\//;

function removeKeys(match: (key: string) => boolean): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && match(k)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* storage disabled */
  }
}

/** Every saved list, or those not under `except`. */
export function dropSavedLists(except?: string): void {
  removeKeys((k) => SAVED_LIST.test(k) && !(except && k.startsWith(except)));
}

/** Sign-out and sign-in: nothing one account read may reach the next one. */
export function forgetApiCache(): void {
  removeKeys((k) => k.startsWith(API_CACHE_PREFIX));
  for (const cb of dropListeners) cb();
}

let droppedAfterCrash = -Infinity;
/**
 * A screen crashed: what it could not draw may be a list an older release saved. Drop them all and say
 * whether to draw once more; at most once a minute, so a screen that is really broken shows its error.
 */
export function dropCopiesAfterCrash(now = Date.now()): boolean {
  if (now - droppedAfterCrash < 60_000) return false;
  droppedAfterCrash = now;
  dropSavedLists();
  for (const cb of dropListeners) cb();
  return true;
}

/** Save a personal setting; when storage is full, drop the lists and try once more. */
export function saveLocal(key: string, text: string): boolean {
  try {
    localStorage.setItem(key, text);
    return true;
  } catch {
    dropSavedLists();
    try {
      localStorage.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }
}
