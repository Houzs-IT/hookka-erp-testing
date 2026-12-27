// ---------------------------------------------------------------------------
// ref-cache.ts - version-keyed KV cache for the reference lists every form reads.
//
// The key holds one version per table the list reads. The versions are rows of
// `ref_versions` in the database: a save must be seen by the very next read, and
// waiting for that in KV took ~345 ms per table (lib/behind-reply.ts). Only the
// lists themselves are in KV. The versions are bumped by the database adapter
// (worker.ts wires refWriteTracker to it), so no route has to remember to. Writes from outside the Worker (scripts, SQL console) do not
// bump: the one-day TTL is their backstop.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import type { Env } from "../worker";
import { BUILD_COMMIT } from "../build-stamp";
import { behindReply } from "./behind-reply";
import { UNCACHED } from "./db-reads";
import { onceSelfApply } from "./self-apply";

export const REF_TTL_S = 86_400;

const ensureVersionTable = onceSelfApply("ref-versions", [
  "CREATE TABLE IF NOT EXISTS ref_versions (table_name TEXT PRIMARY KEY, version TEXT NOT NULL)",
]);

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

export async function bumpRefVersions(db: D1Database, tables: Iterable<string>): Promise<void> {
  // Sorted: two saves that touch the same tables lock the rows in the same order.
  const names = [...new Set(tables)].sort();
  if (!names.length) return;
  const version = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const put = async () => {
    await ensureVersionTable(db);
    await db
      .prepare(
        `INSERT INTO ref_versions (table_name, version) VALUES ${names.map(() => "(?, ?)").join(", ")}
         ON CONFLICT (table_name) DO UPDATE SET version = EXCLUDED.version`,
      )
      .bind(...names.flatMap((t) => [t, version]))
      .run();
  };
  try {
    await put();
  } catch {
    // Once more: a lost bump serves the old list for a day.
    await put().catch((err) => console.error(`[ref-cache] version bump failed for ${names.join(", ")}`, err));
  }
}

/** The versions now, one per table ("0" = never written), in the order asked. */
async function readVersions(db: D1Database, tables: readonly RefTable[]): Promise<string[]> {
  await ensureVersionTable(db);
  const { results } = await db
    .prepare(
      `SELECT table_name, version FROM ref_versions WHERE table_name IN (${tables.map(() => "?").join(", ")}) AND ${UNCACHED}`,
    )
    .bind(...tables)
    .all<{ table_name?: string; tableName?: string; version: string }>();
  const now = new Map(results.map((r) => [r.tableName ?? r.table_name, r.version]));
  return tables.map((t) => now.get(t) ?? "0");
}

/**
 * Per request: collects the tables written and bumps them once, before the
 * response leaves. A write after that (waitUntil work) bumps at once.
 */
export function refWriteTracker(db: D1Database) {
  const pending = new Set<RefTable>();
  let flushed = false;
  return {
    onWrite(sql: string, rows?: number): Promise<void> | void {
      const tables = writtenTables(sql, rows);
      if (!tables.length) return;
      if (flushed) return bumpRefVersions(db, tables);
      for (const t of tables) pending.add(t);
    },
    async flush(): Promise<void> {
      flushed = true;
      await bumpRefVersions(db, pending);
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
    const versions = await readVersions(c.var.DB, tables);
    key = `ref:${BUILD_COMMIT}:${variant}:${versions.join(".")}`;
    const hit = (await kv.get(key, { type: "json" })) as { v: T } | null;
    if (hit && "v" in hit) return hit.v;
  } catch {
    return fetcher(); // never serve when unsure
  }
  const value = await fetcher();
  const body = JSON.stringify({ v: value });
  behindReply(c, (async () => kv.put(key, body, { expirationTtl: REF_TTL_S }))());
  return value;
}
