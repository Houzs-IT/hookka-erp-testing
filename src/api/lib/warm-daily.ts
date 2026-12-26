// The nightly warm (POST /api/internal/warm-daily): each report is asked of its
// own route, in process, so the copy stored is the one the live handler would
// store — same compute, same key. No HTTP call to ourselves.
import { Hono } from "hono";
import type { Env } from "../worker";
import accounting from "../routes/accounting";
import invoices from "../routes/invoices";
import { freshReads } from "./db-reads";
import { runningMonthYm } from "./labour-to-date";
import { withStepTiming } from "./step-timing";
import { addMonths } from "../../lib/fiscal-year";

export type Warmed = { name: string; ms: number };
export type WarmFailure = Warmed & { error: string };

/** The default view of each report, as its page asks for it in `ym` (the running month). */
export function warmDailyPaths(ym: string): [name: string, path: string][] {
  const closed = [1, 2].map((n) => addMonths(ym, -n));
  return [
    ["pl-statement", `/accounting/pl-statement?period=${ym}&line=all`],
    ["pl", `/accounting/pl?period=${ym}`],
    ["pl-monthly", `/accounting/pl-monthly?line=all&anchor=${ym}`],
    ["cost-structure", "/accounting/cost-structure"],
    ["cashflow-forecast", "/accounting/cashflow-forecast"],
    ["bs-forecast", "/accounting/bs-forecast"],
    ...closed.map((m): [string, string] => [`stock-summary ${m}`, `/accounting/stock-summary?period=${m}`]),
    ...closed.map((m): [string, string] => [`cashflow-statement ${m}`, `/accounting/cashflow-statement?period=${m}`]),
    // The running month and the six before it: six closed months stored.
    ["pl-trend", `/accounting/pl-trend?line=all&months=7&anchor=${ym}`],
    ["ar-aging", "/invoices/aging"],
  ];
}

export async function warmDaily(
  db: D1Database,
  env: Env["Bindings"],
  orgId: string,
  paths = warmDailyPaths(runningMonthYm()),
): Promise<{ warmed: Warmed[]; failed: WarmFailure[] }> {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    // No user behind a cron call: the routes' own permission checks see the
    // system, and only the CRON_SECRET-checked endpoint reaches this app.
    const set = c.set as unknown as (k: string, v: unknown) => void;
    set("DB", freshReads(db)); // a stored copy is never built from cached reads (C29)
    set("orgId", orgId);
    set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/accounting", accounting);
  app.route("/invoices", invoices);

  const warmed: Warmed[] = [];
  const failed: WarmFailure[] = [];
  // One at a time. No executionCtx is passed, so a stale copy is rebuilt before
  // the answer rather than behind it.
  for (const [name, path] of paths) {
    const t0 = Date.now();
    try {
      // memo: the once-per-read-request loads a live GET gets.
      const res = await withStepTiming([], async () => app.request(path, {}, env), { memo: true });
      const body = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
      if (res.status !== 200 || body?.success === false) throw new Error(`${res.status} ${body?.error ?? ""}`.trim());
      warmed.push({ name, ms: Date.now() - t0 });
    } catch (e) {
      console.error(`[warm-daily] ${name} failed:`, e);
      failed.push({ name, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { warmed, failed };
}
