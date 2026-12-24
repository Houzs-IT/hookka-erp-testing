// Extra database connections for one request, so a big save's WIP planning and
// finished-order cascades run side by side. c.var.DB is a single connection: everything on it queues.
import type { Context } from "hono";
import type { Env } from "../worker";
import { getSql } from "./db-pg";
import { pickDbUrl } from "./db-url";
import { meteredSql } from "./egress";
import { instrumentD1 } from "./observability";
import { SupabaseAdapter } from "./supabase-compat";

// Cloudflare allows 6 open connections per request; one is c.var.DB, one is spare.
const EXTRA_LANES = 4;
const PROBE_MS = 2_000;

export type DbLanes = { dbs: D1Database[]; close: () => Promise<void> };

/** c.var.DB plus up to 4 more. A connection that does not answer is left out,
 *  because work handed to it would be lost. The caller must close(). */
export async function openDbLanes(c: Context<Env>): Promise<DbLanes> {
  const url = pickDbUrl(c.env, c.req.url);
  if (!url) return { dbs: [c.var.DB], close: async () => {} };

  const sqls = Array.from({ length: EXTRA_LANES }, () => getSql(url));
  const probed = await Promise.all(
    sqls.map(async (sql) => {
      const adapter = new SupabaseAdapter(meteredSql(sql, c.get("egressMeter"))) as unknown as D1Database;
      const db = instrumentD1(adapter, new URL(c.req.url).pathname, c.get("dbTimer"), c.env);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        // eslint-disable-next-line no-restricted-syntax -- Worker code, no React here
        timer = setTimeout(() => reject(new Error("no answer")), PROBE_MS);
      });
      try {
        await Promise.race([db.prepare("SELECT 1").first(), timedOut]);
        return db;
      } catch (err) {
        console.warn("[db-lanes] connection left out:", err instanceof Error ? err.message : err);
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return {
    dbs: [c.var.DB, ...probed.filter((db) => db !== null)],
    close: async () => {
      await Promise.allSettled(sqls.map((sql) => sql.end({ timeout: 1 })));
    },
  };
}

/** Deal items out to `lanes` lists, in turn. */
export function dealToLanes<T>(items: T[], lanes: number): T[][] {
  return Array.from({ length: lanes }, (_, lane) => items.filter((_, n) => n % lanes === lane));
}
