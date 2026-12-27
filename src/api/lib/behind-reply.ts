// Two ways not to let a person wait for the key store (Cloudflare KV). Measured in
// Singapore on 27 Dec 2026: a key asked for lately 3-5 ms, a key that is not there
// ~185 ms, every write or delete ~345 ms. One database question takes 5-20 ms.
import type { Context } from "hono";
import type { Env } from "../worker";

/** Runs on after the answer has left. Only for work the answer does not depend on. */
export function behindReply(c: Context<Env>, work: Promise<unknown>): void {
  const logged = work.catch((err) => console.warn("[behind-reply]", err));
  try {
    c.executionCtx.waitUntil(logged);
  } catch {
    /* no ExecutionContext (tests): it runs all the same */
  }
}

/** How long a request waits for the key store before it asks the database as well. */
export const KV_PATIENCE_MS = 40;

/**
 * A short-lived copy in the key store of something the database knows. No copy, a
 * failing store or a slow one: the database is asked, and the first valid answer
 * counts. A copy that arrives after the database's answer is ignored. Rejects only
 * when neither has an answer, with the database's error.
 *
 * `ask` must read past Hyperdrive's cache (UNCACHED, db-reads.ts).
 */
export async function copyOrAsk<T>(
  c: Context<Env>,
  copy: () => Promise<T | null>,
  ask: () => Promise<T>,
  /** Keeps a copy, called only when there was none. `drop` takes it away again. */
  keep: { put: (value: NonNullable<T>) => Promise<unknown>; drop: () => Promise<unknown> },
): Promise<T> {
  const found = (async () => copy())().catch((err) => {
    console.warn("[copy-or-ask] key store failed, asking the database", err);
    return null;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = Symbol();
  const early = await Promise.race([
    found,
    // eslint-disable-next-line no-restricted-syntax -- backend Worker module, not React
    new Promise<typeof slow>((done) => (timer = setTimeout(done, KV_PATIENCE_MS, slow))),
  ]);
  clearTimeout(timer);
  if (early !== slow && early !== null) return early as T;

  const asked = ask();
  behindReply(
    c,
    (async () => {
      const value = await asked.catch(() => null);
      if (value === null || value === undefined || (await found) !== null) return;
      // Refused or not: it may have been stored all the same, so always asked again.
      await keep.put(value).catch((err) => console.warn("[copy-or-ask] copy not kept", err));
      // Somebody blocked or changed since we asked: their delete of the copy may have
      // come before our put. Asked again after it, the database tells.
      const now = await ask().catch(() => null);
      if (JSON.stringify(now) !== JSON.stringify(value)) await keep.drop();
    })(),
  );
  const late = found.then((value) => value ?? Promise.reject(new Error("no copy")));
  return Promise.any([asked, late as Promise<T>]).catch(() => asked);
}
