// Test stub for "@/lib/cached-fetch": serves fixture data synchronously so a screen can be
// server-rendered in node:test. Fixtures are looked up by URL prefix on
// globalThis.__CACHED_FIXTURES__ (longest matching prefix wins); no fixture = no data.
function lookup(url) {
  const fx = globalThis.__CACHED_FIXTURES__ || {};
  if (!url) return undefined;
  const key = Object.keys(fx).filter((k) => url.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  return key === undefined ? undefined : fx[key];
}
// Optional, for tests that need them: every non-null URL a screen asks for is pushed onto globalThis.__CACHED_REQUESTS__ (when that
// array exists), and a URL whose prefix is in globalThis.__CACHED_LOADING__ reads as "still loading" with no data.
export function useCachedJson(url) {
  if (url && Array.isArray(globalThis.__CACHED_REQUESTS__)) globalThis.__CACHED_REQUESTS__.push(url);
  if (url && (globalThis.__CACHED_LOADING__ || []).some((k) => url.startsWith(k))) return { data: null, loading: true, error: null, refresh() {}, isValidating: true };
  const data = lookup(url);
  return { data: data ?? null, loading: false, error: null, refresh() {}, isValidating: false };
}
export function peekCache() { return null; }
export function invalidateCache() {}
export function invalidateCachePrefix() {}
export function clearAllCache() {}
export async function cachedFetchJson() { return null; }
export async function cachedFetchJsonResult() { return { ok: false }; }
export function cachedAt() { return null; }
