// ---------------------------------------------------------------------------
// site-scope.ts — keeps the live site and the test site out of each other's
// cache.
//
// Both are deployments of one Pages project, so both are handed the same
// SESSION_CACHE namespace, while each reads its own database (db-url.ts). Keys
// name the org and the question but not the site, so a list, a dashboard figure
// or a version stamp stored by one site was served by the other.
//
// Every key now starts with the site that wrote it. The live site has a prefix
// of its own because old preview deployments stay reachable for good and keep
// writing bare keys with the code they were built from: a live site that still
// read bare keys would still read theirs.
//
// The one bare key left on the live site is `idem:` (lib/idempotency.ts). A
// phone that retries a save across the deploy that shipped this file would
// otherwise miss the record of its first try and save twice. Those keys are
// random per request, so the two sites cannot meet on one.
// ---------------------------------------------------------------------------
import { isPreviewHostname } from "./db-url";

export type SiteScope = "live" | "test";

/** The same rule that picks the database, so a cache never outlives its data source. */
export function siteScope(requestUrl: string): SiteScope {
  return isPreviewHostname(requestUrl) ? "test" : "live";
}

const wrappers = new WeakSet<object>();

/** `kv` seen through one site: every key it reads, writes or lists is that site's own. */
export function scopedKv(kv: KVNamespace, scope: SiteScope): KVNamespace {
  if (wrappers.has(kv)) return kv;
  const prefix = `${scope}:`;
  const own = (key: string) => (scope === "live" && key.startsWith("idem:") ? key : prefix + key);
  const wrapper = {
    get: (key: string, ...rest: unknown[]) => (kv.get as (...a: unknown[]) => unknown)(own(key), ...rest),
    getWithMetadata: (key: string, ...rest: unknown[]) =>
      (kv.getWithMetadata as (...a: unknown[]) => unknown)(own(key), ...rest),
    put: (key: string, ...rest: unknown[]) => (kv.put as (...a: unknown[]) => unknown)(own(key), ...rest),
    delete: (key: string) => kv.delete(own(key)),
    list: async (options?: KVNamespaceListOptions) => {
      const found = await kv.list({ ...options, prefix: prefix + (options?.prefix ?? "") });
      return { ...found, keys: found.keys.map((k) => ({ ...k, name: k.name.slice(prefix.length) })) };
    },
  } as unknown as KVNamespace;
  wrappers.add(wrapper);
  return wrapper;
}

/**
 * The bindings a request may use. A copy: one isolate can serve both sites (a
 * production build is also reachable at its own preview address), so the object
 * Cloudflare hands us is never changed. A request the app makes to itself passes
 * on what it was given, which is already scoped and stays as it is.
 */
export function scopeEnv<T extends { SESSION_CACHE?: KVNamespace }>(env: T, requestUrl: string): T {
  if (!env?.SESSION_CACHE || wrappers.has(env.SESSION_CACHE)) return env;
  return { ...env, SESSION_CACHE: scopedKv(env.SESSION_CACHE, siteScope(requestUrl)) };
}
