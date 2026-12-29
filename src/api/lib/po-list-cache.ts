// ---------------------------------------------------------------------------
// po-list-cache.ts — the per-org version key behind the KV cache for
// GET /api/production-orders.
//
// Lives in lib/ (not inside production-orders.ts) because writers OUTSIDE the
// production module also have to invalidate the dept sheets: an SO/CO status
// cascade (ON_HOLD / CANCELLED / RESUME) rewrites production_orders.status for
// every downstream PO, and the operator must see that on the NEXT render, not
// five minutes later.
//
// The list keeps its body under a stable KV key with this version in the metadata
// (production-orders/kept-list.ts). A copy whose version still matches is sent without
// asking the database, so a writer that skips the bump stays invisible for up to five
// minutes. WHICH orders changed is not the writer's to say: the renewal finds them.
// ---------------------------------------------------------------------------
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../worker";
import { DEFAULT_ORG_ID, tryGetOrgId } from "./tenant";

export async function poListCacheVersion(
  c: Context<Env>,
  orgId: string,
): Promise<string> {
  const kv = c.env?.SESSION_CACHE;
  if (!kv) return "0";
  try {
    return (await kv.get(`pos:version:${orgId}`)) ?? "0";
  } catch {
    return "0";
  }
}

/**
 * After a write to production_orders or job_cards: the next read of
 * GET /api/production-orders looks at the database again, and whoever wrote is never
 * shown a list from before their own save.
 *
 * The writers are spread across six route modules: see
 * tests/production-write-invalidation-class.test.mjs, which enumerates them
 * and fails when a new one forgets. Best-effort by contract: callers own the
 * try/catch, because a failed cache write must never roll back a committed
 * business write.
 *
 * Whoever saved in the office reads the list next, so their answer waits until
 * the new version is stored. A worker who scanned does not read it: the store
 * takes ~350 ms and runs behind their answer.
 */
export async function invalidateProductionListCaches(
  c: Context<Env>,
  orgId: string,
): Promise<void> {
  const version = String(Date.now());
  const own = ownWriteKey(c, orgId);
  const stored = Promise.all([bumpPoListCacheVersion(c, orgId, version), own && markOwnPoWrite(c, own, version)]);
  if (!own) {
    try {
      c.executionCtx.waitUntil(stored);
    } catch {
      /* no ExecutionContext (tests): it runs all the same */
    }
  }
  if (own) await stored;
}

/** For whole groups of routes whose saves change a card or an order on the sheets
 *  (racks, outside work, swapped pieces, new dates): worker.ts names them. */
export const sheetsLookAfterSave: MiddlewareHandler<Env> = async (c, next) => {
  await next();
  if (c.req.method === "GET" || !c.res.ok) return;
  await invalidateProductionListCaches(c, tryGetOrgId(c) ?? DEFAULT_ORG_ID).catch((err) =>
    console.error("[sheets] saved, but the lists were not told", err),
  );
};

// Read-your-own-writes. The list serves the previous body after a write and
// rebuilds behind it, so whoever just saved reloaded into the pre-save list.
// Their version is kept per user; the list route never serves them an older one.
function ownWriteKey(c: Context<Env>, orgId: string): string | null {
  const userId = (c.get as (k: string) => string | undefined)("userId");
  return userId ? `pos:wrote:${orgId}:${userId}` : null;
}

async function markOwnPoWrite(c: Context<Env>, key: string, version: string): Promise<void> {
  const kv = c.env?.SESSION_CACHE;
  if (!kv) return;
  try {
    // 300: a copy older than five minutes is never shown unchecked anyway.
    await kv.put(key, version, { expirationTtl: 300 });
  } catch (err) {
    console.error("[markOwnPoWrite] kv write failed", err);
  }
}

export async function predatesOwnPoWrite(
  c: Context<Env>,
  orgId: string,
  bodyVersion: string | undefined,
): Promise<boolean> {
  const kv = c.env?.SESSION_CACHE;
  const key = ownWriteKey(c, orgId);
  if (!kv || !key) return false;
  try {
    const wrote = await kv.get(key);
    return !!wrote && Number(bodyVersion ?? 0) < Number(wrote);
  } catch {
    return false;
  }
}

export async function bumpPoListCacheVersion(
  c: Context<Env>,
  orgId: string,
  version = String(Date.now()),
): Promise<void> {
  const kv = c.env?.SESSION_CACHE;
  if (!kv) return;
  // BUG-2026-05-12: original implementation fired the kv.put via waitUntil so
  // the response would return faster, but that meant the operator's NEXT GET
  // (typically <100 ms later when the auto-refresh kicks in or they navigate
  // away + back) could still read the OLD version key, build the OLD cache
  // key, and hit the OLD cached payload — i.e. the date the operator just
  // saved looked "missing". Contributes to the operator-reported "set then
  // gone" symptom. Block on the put to guarantee the very next read sees the
  // new version (~350 ms, measured 2026-12-27; a scan does not wait for it).
  try {
    await kv.put(`pos:version:${orgId}`, version, { expirationTtl: 86400 });
  } catch (err) {
    console.error("[bumpPoListCacheVersion] kv write failed", err);
  }
}
