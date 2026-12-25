// localStorage can be full. The saved API lists are only a cache, so they are
// the first thing to go when a personal setting or a sign-out needs the room.
export const API_CACHE_PREFIX = "hookka-cache:";

const dropListeners = new Set<() => void>();
/** For copies of the lists kept outside localStorage (cached-fetch's memory). */
export function onForgetApiCache(listener: () => void): void {
  dropListeners.add(listener);
}

/** Every cached list in localStorage, whichever build wrote it. */
export function dropStoredApiCache(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(API_CACHE_PREFIX)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* storage disabled */
  }
}

/** Sign-out and sign-in: nothing one account read may reach the next one. */
export function forgetApiCache(): void {
  dropStoredApiCache();
  for (const cb of dropListeners) cb();
}

/** Save a personal setting; when storage is full, drop the lists and try once more. */
export function saveLocal(key: string, text: string): boolean {
  try {
    localStorage.setItem(key, text);
    return true;
  } catch {
    dropStoredApiCache();
    try {
      localStorage.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }
}
