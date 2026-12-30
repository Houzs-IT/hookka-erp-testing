// ---------------------------------------------------------------------------
// site-scope.ts — keeps the live site and the test site out of each other's
// cache, and the test site away from everything outside the app.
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

/** "review" is the store-review copy's Worker (lib/review-app.ts). */
export type SiteScope = "live" | "test" | "review";

/** The same rule that picks the database, so a cache never outlives its data source. */
export function siteScope(requestUrl: string): SiteScope {
  return isPreviewHostname(requestUrl) ? "test" : "live";
}

/**
 * What the test site is never handed, whatever the dashboard holds. Its records
 * are copied from live, so with these it reaches real people and shared systems:
 * phones (VAPID), mailboxes (RESEND, BREVO), the company chat (CONNECT), the IT
 * Hub's tickets and meetings, the HR system's clock records, the production
 * Google Sheet and the System Health counters with their alert email. Every
 * feature here already answers "not connected" without its key.
 */
const LIVE_ONLY = [
  "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "RESEND_API_KEY", "BREVO_API_KEY", "CONNECT_LOGIN_KEY",
  "IT_HUB_API_KEY", "HRMS_ATTENDANCE_KEY", "GOOGLE_SHEETS_SA_KEY", "ERP_METRICS",
] as const;

const wrappers = new WeakSet<object>();

/** How long one request's calls to the key store took (Server-Timing, lib/observability.ts). */
export type KvTimer = { calls: number; ms: number };
const timers = new WeakMap<object, KvTimer>();
export const kvTimerOf = (kv: KVNamespace | undefined): KvTimer | undefined => kv && timers.get(kv);

/** `kv` seen through one site: every key it reads, writes or lists is that site's own. */
export function scopedKv(kv: KVNamespace, scope: SiteScope): KVNamespace {
  if (wrappers.has(kv)) return kv;
  const prefix = `${scope}:`;
  const own = (key: string) => (scope === "live" && key.startsWith("idem:") ? key : prefix + key);
  const timer: KvTimer = { calls: 0, ms: 0 };
  const timed = async <R>(call: () => R): Promise<Awaited<R>> => {
    const start = Date.now();
    timer.calls++;
    try {
      return await call();
    } finally {
      timer.ms += Date.now() - start;
    }
  };
  const wrapper = {
    get: (key: string, ...rest: unknown[]) => timed(() => (kv.get as (...a: unknown[]) => unknown)(own(key), ...rest)),
    getWithMetadata: (key: string, ...rest: unknown[]) =>
      timed(() => (kv.getWithMetadata as (...a: unknown[]) => unknown)(own(key), ...rest)),
    put: (key: string, ...rest: unknown[]) => timed(() => (kv.put as (...a: unknown[]) => unknown)(own(key), ...rest)),
    delete: (key: string) => timed(() => kv.delete(own(key))),
    list: async (options?: KVNamespaceListOptions) => {
      const found = await kv.list({ ...options, prefix: prefix + (options?.prefix ?? "") });
      return { ...found, keys: found.keys.map((k) => ({ ...k, name: k.name.slice(prefix.length) })) };
    },
  } as unknown as KVNamespace;
  wrappers.add(wrapper);
  timers.set(wrapper, timer);
  return wrapper;
}

/**
 * The bindings a request may use. A copy: one isolate can serve both sites (a
 * production build is also reachable at its own preview address), so the object
 * Cloudflare hands us is never changed. A request the app makes to itself passes
 * on what it was given, which is already scoped and stays as it is.
 */
export function scopeEnv<T extends { SESSION_CACHE?: KVNamespace }>(env: T, requestUrl: string): T {
  if (!env || (env.SESSION_CACHE && wrappers.has(env.SESSION_CACHE))) return env;
  const scope = siteScope(requestUrl);
  if (scope === "live" && !env.SESSION_CACHE) return env;
  const own = { ...env };
  if (env.SESSION_CACHE) own.SESSION_CACHE = scopedKv(env.SESSION_CACHE, scope);
  if (scope === "test") for (const key of LIVE_ONLY) delete (own as Record<string, unknown>)[key];
  return own;
}
