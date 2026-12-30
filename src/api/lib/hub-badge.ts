// The IT Hub counts on the page shell. The hub is another system: a slow or dead one answers as "not known", never as our error.
import type { Context } from "hono";
import type { Env } from "../worker";

/** The hub request itself is abandoned after this. */
export const HUB_BADGE_TIMEOUT_MS = 4_000;
/** A screen is answered after this; a later answer is still kept for the next read. */
export const HUB_WAIT_MS = 3_000;
/** Just under the screens' 60 s timer: at a full 60 s every second read would still get the old number. */
const HUB_CACHE_MS = 55_000;
const hubCache = new Map<string, { n: number; at: number }>();

export const lastHubCount = (key: string): number | null => hubCache.get(key)?.n ?? null;

/** The count, or null when the hub did not give one in time. `fresh` skips the cache. */
export async function hubCount(c: Context<Env>, key: string, fresh: boolean, read: () => Promise<number | null>): Promise<number | null> {
  const hit = hubCache.get(key);
  if (hit && !fresh && Date.now() - hit.at < HUB_CACHE_MS) return hit.n;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<null>((resolve) => {
    // eslint-disable-next-line no-restricted-syntax -- server code: a per-request time limit, cleared below
    timer = setTimeout(() => resolve(null), HUB_WAIT_MS);
  });
  const answer = read()
    .then((n) => {
      if (n !== null) hubCache.set(key, { n, at: Date.now() });
      return n;
    })
    .catch((e: unknown) => {
      console.warn("[hub-badge] hub count:", e instanceof Error ? e.message : String(e));
      return null;
    });
  try {
    c.executionCtx.waitUntil(answer);
  } catch {
    // No execution context (tests): the read carries on by itself.
  }
  return Promise.race([answer, tooSlow]).finally(() => clearTimeout(timer));
}
