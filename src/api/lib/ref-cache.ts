// ---------------------------------------------------------------------------
// ref-cache.ts - version-keyed KV cache for the reference lists every form reads.
//
// The key holds one version per table the list reads. The versions are bumped by
// the database adapter (worker.ts wires refWriteTracker to it), so no route has
// to remember to. Writes from outside the Worker (scripts, SQL console) do not
// bump: the one-day TTL is their backstop.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { BUILD_COMMIT } from "../build-stamp";

export const REF_TTL_S = 86_400;
// Outlives any body stored under the previous version.
const VERSION_TTL_S = 2 * REF_TTL_S;

export const REF_TABLES = [
  "users",
  "organisations",
  "inter_company_config",
  "departments",
  "workers",
  "customers",
  "delivery_hubs",
  "suppliers",
  "supplier_materials",
  "fabrics",
  "products",
  "bom_components",
  "dept_working_times",
  "bom_templates",
  "product_prices",
  "kpi_rule_settings",
] as const;
export type RefTable = (typeof REF_TABLES)[number];
const WATCHED = new Set<string>(REF_TABLES);

const WRITE_TARGET =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(\w+)/gi;

const versionKey = (table: string) => `ref:ver:${table}`;

/** Watched tables one finished statement changed. */
export function writtenTables(sql: string, rows?: number): RefTable[] {
  // A plain write that matched nothing changed nothing: the self-apply
  // statements some GETs run must not empty the cache on every read.
  if (rows === 0 && /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) return [];
  const out: RefTable[] = [];
  for (const m of sql.matchAll(WRITE_TARGET)) {
    const t = m[1].toLowerCase();
    if (WATCHED.has(t)) out.push(t as RefTable);
  }
  return out;
}

export async function bumpRefVersions(
  kv: KVNamespace | undefined,
  tables: Iterable<string>,
): Promise<void> {
  if (!kv) return;
  const value = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await Promise.all(
    [...new Set(tables)].map(async (t) => {
      const put = () => kv.put(versionKey(t), value, { expirationTtl: VERSION_TTL_S });
      try {
        await put();
      } catch {
        // KV takes one write a second per key, and a lost bump serves the old list for a day.
        // eslint-disable-next-line no-restricted-syntax -- backend Worker module, not React; a one-shot backoff delay
        await new Promise((r) => setTimeout(r, 1100));
        await put().catch((err) => console.error(`[ref-cache] version bump failed for ${t}`, err));
      }
    }),
  );
}

/**
 * Per request: collects the tables written and bumps them once, before the
 * response leaves. A write after that (waitUntil work) bumps at once.
 */
export function refWriteTracker(kv: KVNamespace | undefined) {
  const pending = new Set<RefTable>();
  let flushed = false;
  return {
    onWrite(sql: string, rows?: number): Promise<void> | void {
      const tables = writtenTables(sql, rows);
      if (!tables.length) return;
      if (flushed) return bumpRefVersions(kv, tables);
      for (const t of tables) pending.add(t);
    },
    async flush(): Promise<void> {
      flushed = true;
      await bumpRefVersions(kv, pending);
      pending.clear();
    },
  };
}

/**
 * `fetcher`'s answer, stored until one of `tables` is written (or a day, or the
 * next deploy). `variant` must name everything else the answer depends on; do
 * permission filtering on the result, not inside `fetcher`. `fetcher` should
 * read through freshReads, or a stale Hyperdrive result is stored for the day.
 */
export async function refCached<T>(
  c: Context<Env>,
  variant: string,
  tables: readonly RefTable[],
  fetcher: () => Promise<T>,
): Promise<T> {
  const kv = c.env?.SESSION_CACHE;
  if (!kv) return fetcher();
  let key: string;
  try {
    // Versions first: a write landing during the fetch then leaves this entry behind.
    const versions = await Promise.all(tables.map((t) => kv.get(versionKey(t))));
    key = `ref:${BUILD_COMMIT}:${variant}:${versions.map((v) => v ?? "0").join(".")}`;
    const hit = (await kv.get(key, { type: "json" })) as { v: T } | null;
    if (hit && "v" in hit) return hit.v;
  } catch {
    return fetcher(); // never serve when unsure
  }
  const value = await fetcher();
  try {
    await kv.put(key, JSON.stringify({ v: value }), { expirationTtl: REF_TTL_S });
  } catch (err) {
    console.error("[ref-cache] store failed", variant, err);
  }
  return value;
}
