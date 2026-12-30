// ---------------------------------------------------------------------------
// KV cache helper — TRUE stale-while-revalidate over Cloudflare KV.
//
// Usage from a route:
//   import { cached } from '../lib/kv-cache';
//   const bom = await cached(c, 'bom:fg:' + sku, 3600, () =>
//     c.var.DB.prepare('SELECT ...').bind(sku).first()
//   );
//
// Behaviour (2026-07-14 — was block-on-miss, now serve-stale):
//   * Fresh hit (age < ttlSeconds)     → return cached value; no DB round trip.
//   * STALE hit (ttl elapsed, not hard-expired) → return the STALE value
//       IMMEDIATELY and revalidate in the background (waitUntil). The user NEVER
//       blocks on a recompute once the key has ever been warmed — this is what
//       kills the periodic cold-recompute stall (e.g. dashboard/overview's ~7.6s
//       hit once per 60s TTL window). Bounded staleness: the value can be at most
//       `ttlSeconds` old in the normal case (revalidation refreshes it), and at
//       most the hard TTL old in the pathological case where every revalidation
//       fails — after which the key hard-expires in KV and the next read blocks
//       for one fresh recompute.
//   * Miss (never warmed / hard-expired) → block on `fetcher` once, store, return.
//   * Writes → invalidate() deletes the key → next read is a miss → blocks for a
//       fresh value. So post-write freshness is unaffected by serve-stale.
//
// Values are wrapped as { __swr:1, v, soft } (soft = epoch-ms when it goes
// stale). Legacy raw entries (pre-2026-07-14) are treated as stale on first read
// and upgraded to the wrapped form by the background revalidation — no flush
// needed.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";

interface SwrEnvelope<T> {
  __swr: 1;
  v: T;
  soft: number; // epoch ms; value is fresh while Date.now() < soft
  at?: number; // epoch ms the count behind v began
}

function isEnvelope<T>(x: unknown): x is SwrEnvelope<T> {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as { __swr?: unknown }).__swr === 1 &&
    typeof (x as { soft?: unknown }).soft === "number"
  );
}

// How long KV physically retains an entry past its soft-stale point. Generous
// enough that steady traffic keeps serving stale-then-revalidated data without
// ever blocking, but bounded so a stuck revalidation can't serve ancient data
// forever (after this, the key is gone → one blocking recompute).
function hardTtl(ttlSeconds: number): number {
  return Math.max(ttlSeconds * 6, ttlSeconds + 300);
}

// When this isolate last started to refresh a key. Every request that met a stale
// copy used to recompute it by itself: thirty phones opening one page together ran
// the same query thirty times, and kept doing so for up to a minute after the new
// copy was written, because KV goes on serving the old one at the edge that long.
const refreshStarted = new Map<string, number>();
const ONE_REFRESH_SECONDS = 60;

export async function cached<T>(
  c: Context<Env>,
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  /** How long a stale value may still be served (instantly, refreshed in the
   *  background) before it hard-expires. Default: hardTtl(ttlSeconds). */
  // awaitStale: recompute a stale value before returning, for a cron whose work
  // outlasts the 30 s a Worker gives waitUntil.
  // notBefore: a kept value made before this moment (epoch ms) is made again for
  // this answer, waited for and kept: the reader knows of a save that it may lack.
  opts?: { staleSeconds?: number; awaitStale?: boolean; notBefore?: number },
): Promise<T> {
  const kv = c.env.SESSION_CACHE;
  if (!kv) return fetcher();

  const store = async (value: T, at: number): Promise<void> => {
    const env: SwrEnvelope<T> = {
      __swr: 1,
      v: value,
      soft: Date.now() + ttlSeconds * 1000,
      at,
    };
    await kv.put(key, JSON.stringify(env), {
      expirationTtl: Math.max(hardTtl(ttlSeconds), opts?.staleSeconds ?? 0),
    });
  };
  /** A new value, with the moment its reading began. */
  const make = async (): Promise<{ value: T; at: number }> => {
    const at = Date.now();
    return { value: await fetcher(), at };
  };
  // Recompute + repersist off the response path. Swallow errors — a failed
  // revalidation just leaves the (still-served) stale value in place until it
  // hard-expires.
  const revalidate = (): void => {
    const now = Date.now();
    if (now - (refreshStarted.get(key) ?? 0) < Math.min(ONE_REFRESH_SECONDS, ttlSeconds) * 1000) return;
    if (refreshStarted.size > 1000) refreshStarted.clear();
    refreshStarted.set(key, now);
    c.executionCtx?.waitUntil(
      (async () => {
        try {
          const { value, at } = await make();
          await store(value, at);
        } catch {
          // Keep serving stale until hard expiry; the next request tries again.
          refreshStarted.delete(key);
        }
      })(),
    );
  };

  const hit = await kv.get(key, { type: "json" });

  if (opts?.notBefore !== undefined && hit !== null && !(isEnvelope<T>(hit) && (hit.at ?? 0) >= opts.notBefore)) {
    const { value, at } = await make();
    // A copy that could not be written still answers this reader.
    await store(value, at).catch(() => {});
    return value;
  }

  if (isEnvelope<T>(hit)) {
    if (Date.now() < hit.soft) return hit.v; // fresh
    if (opts?.awaitStale) {
      const { value, at } = await make();
      await store(value, at);
      return value;
    }
    revalidate(); // stale → serve now, refresh in background
    return hit.v;
  }

  if (hit !== null) {
    // Legacy raw entry (pre-SWR): serve it as stale + upgrade format in the bg.
    revalidate();
    return hit as T;
  }

  // Cold miss — block once, then persist for everyone after us.
  const { value, at } = await make();
  c.executionCtx?.waitUntil(store(value, at));
  return value;
}

/** Purge one or many keys. Use after writes that invalidate cached reads. */
export async function invalidate(
  c: Context<Env>,
  ...keys: string[]
): Promise<void> {
  // A refresh that began before this write may have read the old rows.
  for (const k of keys) refreshStarted.delete(k);
  const kv = c.env.SESSION_CACHE;
  if (!kv) return;
  await Promise.all(keys.map((k) => kv.delete(k)));
}
