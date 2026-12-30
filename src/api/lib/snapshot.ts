// ---------------------------------------------------------------------------
// snapshot.ts — Generic cache-aside snapshot helper.
//
// Single library used by every snapshot-ized endpoint (sales-orders/stats,
// invoice/stats, dashboard/overview, accounting/aging, etc.). Each caller
// constructs a SnapshotConfig with its specific table name and source-table
// list, then calls `withSnapshot()` which handles the entire read-through
// + write-back lifecycle.
//
// Architecture (cache-aside, write-back-on-miss):
//
//   Read flow inside withSnapshot():
//     1. SELECT snapshot row + cross-table MAX(updated_at) in parallel.
//     2. If snapshot row exists AND built_from >= currentMax → return data.
//     3. Else call computeFresh(), UPSERT the result into the snapshot
//        table with built_from = currentMax, return the data.
//
//   Mutations: no active maintenance. Source-table writes bump their own
//   updated_at column (existing convention in every Hookka route);
//   Layer 2 picks up the bump on the next read.
//
//   Layer 3: nightly cron (per-snapshot) wipes the row, forcing a
//   recompute. Belt-and-braces against any write that skipped updated_at.
//
// Per the 2026-05-20 /plan-eng-review D2 pivot — see the AUDIT-BACKLOG
// file for the rationale (incremental-in-tx was too expensive to
// implement; cache-aside achieves the same user-visible behaviour).
// ---------------------------------------------------------------------------

import {
  getMaxSourceUpdatedAt as probeMaxSourceUpdatedAt,
  getSourceSignature,
  type SourceSignature,
} from "./snapshot-freshness";
import { refusedReads } from "./refused-reads";

// Re-exported: four routes (working-hour-entries x2, department-performance,
// job-cards) import the whole snapshot module and need the signature probe from
// the same place they get readSnapshot / isSnapshotFresh.
export { getSourceSignature };

export type SnapshotConfig = {
  /** Snapshot table name, e.g. "invoice_stats_snapshot". */
  tableName: string;
  /** Tables whose MAX(updated_at) collectively determines snapshot freshness. */
  sourceTables: readonly string[];
};

export type SnapshotRow = {
  data: Record<string, unknown>;
  builtFrom: string;
  builtAt: string;
  refreshCount: number;
  /**
   * COUNT(*) across the source tables when this row was built, or null when the
   * column does not exist yet / could not be read. Null means "unknown", which
   * isSnapshotFresh treats as stale-once rather than as a match.
   */
  sourceRows: number | null;
};

// ---------------------------------------------------------------------------
// Read a single snapshot row. Returns null if missing or unparseable.
// cacheKey defaults to '' for param-less endpoints.
// ---------------------------------------------------------------------------
export async function readSnapshot(
  db: D1Database,
  config: SnapshotConfig,
  orgId: string,
  cacheKey: string = "",
): Promise<SnapshotRow | null> {
  // `SELECT *`, ON PURPOSE, and NO migration call on this path.
  //
  // v1 of this fix named source_rows explicitly and ran the runtime ALTER here.
  // Every snapshot read then performed DDL, on 31 tables, and cached the
  // in-flight promise across requests — which db-pg.ts warns in capitals must
  // never happen ("Cannot perform I/O on behalf of a different request").
  // /api/sales-orders, its stats and overdue-counts all 500'd from the moment
  // it deployed, and because Workers aborts the whole request for that class of
  // error, the try/catch added afterwards could not save it either.
  //
  // A star select needs neither. It returns source_rows when the column exists
  // and simply omits it when it does not, so reads keep working before, during
  // and after the column appears — and the read path does no schema work at all.
  const row = await db
    .prepare(
      `SELECT * FROM ${config.tableName} WHERE org_id = ? AND cache_key = ?`,
    )
    .bind(orgId, cacheKey)
    .first<{
      data: string;
      builtFrom?: string;
      built_from?: string;
      builtAt?: string;
      built_at?: string;
      refreshCount?: number;
      refresh_count?: number;
      sourceRows?: number | string | null;
      source_rows?: number | string | null;
    }>();
  if (!row) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed =
      typeof row.data === "string"
        ? (JSON.parse(row.data) as Record<string, unknown>)
        : (row.data as Record<string, unknown>);
  } catch {
    return null;
  }
  // Dual-keyed: db-pg's columnFrom camelCases what it returns, but a star
  // select through other paths can hand back the raw snake_case names. Reading
  // only one form is the repo's most-repeated bug.
  const rawRows = row.sourceRows ?? row.source_rows ?? null;
  return {
    data: parsed,
    builtFrom: (row.builtFrom ?? row.built_from) as string,
    builtAt: (row.builtAt ?? row.built_at) as string,
    refreshCount: Number(row.refreshCount ?? row.refresh_count ?? 0),
    sourceRows: rawRows === null || rawRows === undefined ? null : Number(rawRows),
  };
}

// ---------------------------------------------------------------------------
// Write or update a snapshot row. Increments refresh_count on every write.
// ---------------------------------------------------------------------------
export async function writeSnapshot(
  db: D1Database,
  config: SnapshotConfig,
  orgId: string,
  data: Record<string, unknown>,
  builtFrom: string,
  cacheKey: string = "",
  sourceRows: number | null = null,
): Promise<void> {
  const dataJson = JSON.stringify(data);
  const builtAt = new Date().toISOString();
  // Schema work happens HERE and nowhere else. A rebuild is rare (the whole
  // point of a snapshot) whereas reads are constant, so this is the one place
  // where a once-per-isolate ALTER costs nothing and risks little — and a
  // failure here is already tolerated by the caller.
  const withRows = await ensureSourceRowsColumn(db, config.tableName);
  const cols = withRows
    ? "(org_id, cache_key, data, built_from, built_at, refresh_count, source_rows)"
    : "(org_id, cache_key, data, built_from, built_at, refresh_count)";
  const vals = withRows ? "(?, ?, ?, ?, ?, 1, ?)" : "(?, ?, ?, ?, ?, 1)";
  const setRows = withRows ? "\n           source_rows = EXCLUDED.source_rows," : "";
  const binds: unknown[] = [orgId, cacheKey, dataJson, builtFrom, builtAt];
  if (withRows) binds.push(sourceRows);
  await db
    .prepare(
      `INSERT INTO ${config.tableName} ${cols}
       VALUES ${vals}
       ON CONFLICT (org_id, cache_key) DO UPDATE
       SET data = EXCLUDED.data,
           built_from = EXCLUDED.built_from,
           built_at = EXCLUDED.built_at,${setRows}
           refresh_count = ${config.tableName}.refresh_count + 1`,
    )
    .bind(...binds)
    .run();
}

// ---------------------------------------------------------------------------
// Add source_rows to one snapshot table. Returns whether the column can be used.
//
// The cache is a Set of TABLE NAMES — plain data with no I/O identity. v1
// cached the in-flight Promise instead, which is exactly what db-pg.ts forbids
// ("MUST NOT be cached across requests… Cannot perform I/O on behalf of a
// different request") and is the most likely reason it took production down:
// a second request awaiting the first request's socket. A Set cannot do that.
//
// Failure is NOT fatal and NOT silent. The real driver message is logged — the
// generic 500 body is precisely what stopped me diagnosing v1 — and the caller
// writes the old column list instead, so the snapshot keeps working exactly as
// it did before this feature existed.
// ---------------------------------------------------------------------------
const _rowsColReady = new Set<string>();
const _rowsColFailed = new Set<string>();
export async function ensureSourceRowsColumn(
  db: D1Database,
  tableName: string,
): Promise<boolean> {
  if (_rowsColReady.has(tableName)) return true;
  if (_rowsColFailed.has(tableName)) return false;
  try {
    await db
      .prepare(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS source_rows BIGINT`)
      .run();
    _rowsColReady.add(tableName);
    return true;
  } catch (e) {
    _rowsColFailed.add(tableName);
    console.error(
      `[snapshot] ${tableName}: could not add source_rows — delete-detection is OFF for this table. ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return false;
  }
}

/**
 * Pull source_rows off a snapshot row, whichever casing the driver returned.
 *
 * Shared so the four modules that read snapshots WITHOUT going through
 * withSnapshot (dashboard-snapshot, delivery-snapshot, invoice-snapshot,
 * worker-perf) cannot each get the dual-key wrong in their own way. Absent or
 * unparseable means "unknown", which isSnapshotFresh treats as stale-once.
 */
export function pickSourceRows(row: Record<string, unknown> | null): number | null {
  if (!row) return null;
  const v = row.sourceRows ?? row.source_rows;
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** For tests — drop the per-table migration cache. */
export function _resetSourceRowsMigForTests(): void {
  _rowsColReady.clear();
  _rowsColFailed.clear();
}

// ---------------------------------------------------------------------------
// Compute the cross-table MAX(updated_at) for the config's source tables.
// One round-trip via UNION ALL. Returns null if every source table is empty.
// ---------------------------------------------------------------------------
export async function getMaxSourceUpdatedAt(
  db: D1Database,
  config: SnapshotConfig,
): Promise<string | null> {
  // Bug fix 2026-05-21 — delegate to the schema-aware probe. Source
  // tables that lack an `updated_at` column (line-item / append-only
  // tables) made the old hard-coded MAX(updated_at) error with
  // `column "updated_at" does not exist` -> HTTP 500.
  return probeMaxSourceUpdatedAt(db, config.sourceTables);
}

// ---------------------------------------------------------------------------
// Comparison rule. Snapshot is fresh iff builtFrom >= currentMax.
//   • null snapshot       → never fresh (cold cache)
//   • null currentMax     → trivially fresh (every source table empty)
//
// Bug fix 2026-05-26 — type-aware compare. The original code did
//   `snapshot.builtFrom >= currentMax`
// and the type annotations claimed both were strings. They are not:
//   • `built_from` is a TIMESTAMP column → pg driver returns Date object.
//   • `currentMax` is MAX(updated_at). Some source tables type updated_at
//     as TEXT (e.g. sales_orders, customers, products, all the old
//     D1→Postgres carry-overs) — MAX(TEXT) returns a string. Other
//     tables type it as TIMESTAMP — MAX returns Date.
// So this comparison was a mix of `Date >= string`, `string >= string`,
// and `Date >= Date` depending on which source table dominated. The
// `Date >= string` path coerces both via ToNumber: Date → epoch ms,
// string → NaN. `x >= NaN` is always false → "never fresh" → snapshot
// computed every request. The `string >= string` path is lexicographic
// — that works ONLY if both strings share the same ISO format. The
// driver formats TIMESTAMP→string as "2026-05-22T12:21:32.000Z" (with
// T+Z) but the TEXT updated_at is written via `new Date().toISOString()`
// which produces the same format... usually. Inconsistent formats =
// silent wrong answer either direction.
//
// Sales-orders bug: snapshot built 2026-05-22 stayed "fresh" against
// MAX(updated_at)=2026-05-26 because Date >= string returned false
// (recompute), but then writeSnapshot received `currentMax` (a string)
// and stored it as TIMESTAMP — and the post-write readback STILL saw the
// snapshot as stale, so it kept recomputing on every request, which
// should have shown the user fresh data. But it didn't. The root
// behaviour was even subtler: `refresh_count` stayed at 1 since
// 2026-05-22, meaning the early-return branch fired. Coercing both to
// numeric timestamps via Date.parse is the only robust answer — works
// for Date objects, ISO strings, and postgres-format strings alike.
// ---------------------------------------------------------------------------
export function isSnapshotFresh(
  snapshot: SnapshotRow | null,
  currentMax: string | null,
  /**
   * COUNT(*) across the source tables right now.
   *
   * MAX(updated_at) CANNOT SEE A DELETE — removing rows never raises a maximum.
   * Measured on production 2026-08-02: 0 draft sales orders in the database,
   * two of them still being served, because the last edit was the previous day
   * and built_from was newer than MAX. It would have stayed wrong forever.
   *
   * undefined = caller opted out; null = could not be counted. Both skip the
   * check and fall back to the timestamp-only rule, never to "always stale".
   */
  currentRows?: number | null,
): boolean {
  if (!snapshot) return false;
  // Checked FIRST: it is the only signal that perceives a deletion. A snapshot
  // written before the column existed has sourceRows null — stale exactly once,
  // then it rebuilds and carries the count from then on. No backfill needed.
  if (currentRows !== undefined && currentRows !== null) {
    if (snapshot.sourceRows === null) return false;
    if (snapshot.sourceRows !== currentRows) return false;
  }
  if (!currentMax) return true;
  // `as unknown` because the type annotations lie — the runtime values
  // may be Date objects (TIMESTAMP cols) or strings (TEXT cols).
  // new Date(Date) and new Date(string) both return a valid Date for
  // any ISO-ish input; .getTime() gives a numeric ms-since-epoch we can
  // safely `>=`. NaN guards the malformed-string case (treat as stale
  // and recompute rather than serve old data).
  const builtMs = new Date(snapshot.builtFrom as unknown as string).getTime();
  const currentMs = new Date(currentMax as unknown as string).getTime();
  if (Number.isNaN(builtMs) || Number.isNaN(currentMs)) return false;
  return builtMs >= currentMs;
}

// ---------------------------------------------------------------------------
// One background refresh at a time per copy, per isolate.
//
// Holds the START TIME, never the promise: work belongs to the request that
// started it and dies with it, so a request that waited on another's promise
// hung or failed when that person left (BUG-2026-11-24-553 class). A request
// with no copy to serve computes for itself. Background work is cut 30 s after
// the response without running `finally`, so an older mark counts as gone.
// ---------------------------------------------------------------------------
export const REFRESH_MARK_MS = 30_000;

/** Claims `key`; null when a refresh of it is running. Call the result when done. */
export function claimRefresh(marks: Map<string, number>, key: string): (() => void) | null {
  const now = Date.now();
  const running = marks.get(key);
  if (running !== undefined && now - running < REFRESH_MARK_MS) return null;
  // The keys carry the data signature: dead marks would pile up.
  for (const [k, at] of marks) if (now - at >= REFRESH_MARK_MS) marks.delete(k);
  marks.set(key, now);
  return () => {
    if (marks.get(key) === now) marks.delete(key);
  };
}

const refreshMarks = new Map<string, number>();

// The signature is part of the key: a caller that sees newer source data must
// not be held back by a refresh that started before that data was written.
function refreshKey(
  tableName: string,
  orgId: string,
  cacheKey: string,
  currentMax: string | null,
  sourceRows: number | null,
): string {
  return `${tableName}::${orgId}::${cacheKey}::${currentMax}::${sourceRows}`;
}

// A watermark as ISO, or null. The values may arrive as Date objects
// (TIMESTAMP columns) or strings (TEXT columns) — see isSnapshotFresh.
function isoOrNull(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const t = new Date(v as string).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// computeFresh() + write-back, for the calling request only.
async function computeAndStore<T extends Record<string, unknown>>(
  db: D1Database,
  config: SnapshotConfig,
  orgId: string,
  computeFresh: () => Promise<T>,
  cacheKey: string,
  currentMax: string | null,
  sourceRows: number | null,
  shouldStore?: (data: T) => boolean,
  behind?: (p: Promise<unknown>) => void,
): Promise<T> {
  const before = refusedReads(db).length;
  const data = await computeFresh();
  if (shouldStore && !shouldStore(data)) return data;
  // A loader took "no answer" for "nothing there": good enough for this reader at most.
  if (refusedReads(db).length > before) {
    console.warn(`[${config.tableName}] not stored: the database refused a read`);
    return data;
  }
  const stored = writeSnapshot(
    db,
    config,
    orgId,
    data,
    currentMax ?? new Date().toISOString(),
    cacheKey,
    sourceRows,
  ).catch((e: unknown) => console.warn(`[${config.tableName}] write-back failed:`, e));
  if (behind) behind(stored);
  else await stored;
  return data;
}

// HK-0225: the probe reads every source table, so a stalled database held the
// dashboard feed past the browser's 30 s limit with a stored copy on hand.
const PROBE_BUDGET_MS = 3_000;

function withinBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    // eslint-disable-next-line no-restricted-syntax -- Worker code, not a component; cleared in finally below
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// High-level wrapper — the only function endpoint handlers normally need.
//
// Returns the payload. If the snapshot is fresh, returns the cached
// data (5ms). If stale, calls computeFresh(), writes the result back
// (best-effort; errors swallowed), and returns the fresh data.
//
// Write-back failures are logged but don't propagate — the caller's
// computed payload is still returned. The cache is a perf optimisation,
// not load-bearing.
// ---------------------------------------------------------------------------
export async function withSnapshot<T extends Record<string, unknown>>(
  db: D1Database,
  config: SnapshotConfig,
  orgId: string,
  computeFresh: () => Promise<T>,
  cacheKey: string = "",
  // Optional Hono context. Two uses, both backwards-compatible (no-op when
  // omitted): (1) emit cache.hit / cache.miss counters to Analytics Engine;
  // (2) `executionCtx.waitUntil` powers the serve-stale background refresh
  // below. The `executionCtx` getter throws outside a Worker isolate (tests,
  // local node), so we read it via optional chaining — those paths simply
  // fall back to a synchronous recompute.
  c?: {
    env: unknown;
    executionCtx?: { waitUntil(p: Promise<unknown>): void };
  },
  opts?: {
    // Serve-stale-while-revalidate. When the snapshot is stale BUT a prior
    // copy exists, return that copy immediately and refresh in the background
    // (needs a Worker runtime for waitUntil). Removes the ~2-3s recompute wait
    // from the read path — the lag ("卡") case. Opt-in per endpoint, so the
    // brief one-revalidation staleness is only accepted where it's fine
    // (production sheets, dashboards). Cold (no prior copy) still computes
    // synchronously — we can't serve nothing.
    staleWhileRevalidate?: boolean;
    // Fired once after a background revalidation writes fresh data. The
    // production list uses it to bump its KV-layer version so the edge cache
    // stops serving the stale body it cached during the SWR window.
    onRevalidated?: () => void | Promise<void>;
    // A copy older than this counts as stale even when the source tables say
    // it is current — the safety net for an input the source-table list cannot
    // see (an edit that bumps no timestamp, a table the list does not name).
    // With staleWhileRevalidate the old copy is still served and refreshed
    // behind it. Added 2026-10-19 for the P&L / Balance Sheet snapshots.
    maxAgeMs?: number;
    // A copy built longer ago than this is never served stale: the request
    // rebuilds and waits, so a rebuild that is never saved cannot hide for ever.
    maxStaleMs?: number;
    // Return false to hand the result back without saving it, e.g. a payload
    // with a failed section that must not outlive this request.
    shouldStore?: (data: T) => boolean;
    // Answer as soon as the data is worked out and store the copy behind the
    // answer: a copy of several MB takes a while to write.
    storeBehind?: boolean;
    // Called when this request is answered with the stale copy (the
    // staleWhileRevalidate path), with the source watermark that copy was
    // built from and the newest source change now, both ISO (null when
    // unreadable, or when the copy is only past maxAgeMs). Lets a route tell its
    // page to ask again once the rebuild has landed (owner 2026-11-10,
    // src/lib/stale-refresh.ts).
    onServedStale?: (copy: { builtFrom: string | null; sourceMax: string | null }) => void;
    // Called when the answer is a stored copy, fresh or stale, with the time it
    // was built (ISO; null when unreadable), so the page can date the figures.
    onCopy?: (builtAt: string | null) => void;
    probeBudgetMs?: number;
    // The handle for the freshness probe when `db` is freshReads(...): that one
    // sends reads started together as ONE transaction, so the copy would arrive
    // only with the probe and the budget would mean nothing (BUG-2026-12-24-904).
    probeDb?: D1Database;
  },
): Promise<T> {
  // The executionCtx getter throws outside a Worker (tests, local node).
  let waitUntil: ((p: Promise<unknown>) => void) | undefined;
  let behind: typeof waitUntil;
  if (opts?.staleWhileRevalidate || opts?.storeBehind) {
    try {
      const ctx = c?.executionCtx;
      if (ctx?.waitUntil) behind = ctx.waitUntil.bind(ctx);
    } catch {
      /* no Worker runtime: recompute synchronously */
    }
  }
  if (opts?.staleWhileRevalidate) waitUntil = behind;

  // One socket per request: the copy is read first so it never queues behind
  // the probe.
  const snapRead = readSnapshot(db, config, orgId, cacheKey);
  const probe = getSourceSignature(opts?.probeDb ?? db, config.sourceTables);
  const [snap, probed] = await Promise.all([
    snapRead,
    waitUntil ? withinBudget(probe, opts?.probeBudgetMs ?? PROBE_BUDGET_MS) : probe,
  ]);

  // maxAgeMs: an unreadable build time counts as too old (refresh, never trust).
  const tooOld = (s: SnapshotRow): boolean => {
    if (opts?.maxAgeMs === undefined) return false;
    const builtMs = new Date(s.builtAt as unknown as string).getTime();
    return Number.isNaN(builtMs) || Date.now() - builtMs > opts.maxAgeMs;
  };
  // Judged once, here: a late probe must not find the copy older than it was
  // when it was served.
  const snapTooOld = !!snap && tooOld(snap);
  // An unreadable build time fails the comparison: rebuild.
  const servable =
    !!snap &&
    (opts?.maxStaleMs === undefined ||
      Date.now() - new Date(snap.builtAt as unknown as string).getTime() <= opts.maxStaleMs);
  const isCurrent = ({ maxUpdatedAt: currentMax, rowCount: sourceRows }: SourceSignature): boolean =>
    isSnapshotFresh(snap, currentMax, sourceRows) && !!snap && !snapTooOld;
  const warnRevalidate = (e: unknown) =>
    console.warn(`[${config.tableName}] revalidate failed:`, e);
  // Only the request that starts the rebuild fires onRevalidated.
  const startRefreshUnlessRunning = async (sig: SourceSignature): Promise<void> => {
    const done = claimRefresh(
      refreshMarks,
      refreshKey(config.tableName, orgId, cacheKey, sig.maxUpdatedAt, sig.rowCount),
    );
    if (!done) return;
    await computeAndStore(
      db,
      config,
      orgId,
      computeFresh,
      cacheKey,
      sig.maxUpdatedAt,
      sig.rowCount,
      opts?.shouldStore,
    )
      .then(() => opts?.onRevalidated?.())
      .catch(warnRevalidate)
      .finally(done);
  };

  // Probe late, copy on hand: answer with the copy and finish the check behind
  // the response. onRevalidated also fires when the copy was current or the
  // probe failed, so the caller drops what it cached as possibly stale.
  if (!probed && snap && servable && waitUntil) {
    waitUntil(
      probe
        .then((sig) => (isCurrent(sig) ? opts?.onRevalidated?.() : startRefreshUnlessRunning(sig)))
        .catch(async (e) => {
          warnRevalidate(e);
          await opts?.onRevalidated?.();
        }),
    );
    opts?.onServedStale?.({ builtFrom: isoOrNull(snap.builtFrom), sourceMax: null });
    opts?.onCopy?.(isoOrNull(snap.builtAt));
    return snap.data as T;
  }
  const signature = probed ?? (await probe);
  const { maxUpdatedAt: currentMax, rowCount: sourceRows } = signature;

  if (isCurrent(signature) && snap) {
    if (c) {
      try {
        const { emitCounter } = await import("./observability");
        emitCounter(c as never, "cache.hit", { resource: config.tableName });
      } catch { /* swallow */ }
    }
    opts?.onCopy?.(isoOrNull(snap.builtAt));
    return snap.data as T;
  }

  if (c) {
    try {
      const { emitCounter } = await import("./observability");
      emitCounter(c as never, "cache.miss", { resource: config.tableName });
    } catch { /* swallow */ }
  }

  // Serve-stale-while-revalidate: a stale-but-present snapshot + a Worker
  // runtime → hand back the old copy now and refresh in the background. The
  // first request refreshes; the others just serve the copy.
  if (snap && servable && waitUntil) {
    waitUntil(startRefreshUnlessRunning(signature));
    // A copy that is only too old may already hold the newest source change, so
    // its watermark would tell the page to stop asking before the rebuild lands.
    opts?.onServedStale?.({ builtFrom: isoOrNull(snap.builtFrom), sourceMax: snapTooOld ? null : isoOrNull(currentMax) });
    opts?.onCopy?.(isoOrNull(snap.builtAt));
    return snap.data as T;
  }

  // Cold (no prior copy), SWR not enabled, or no Worker runtime → recompute
  // for this request.
  return computeAndStore<T>(
    db,
    config,
    orgId,
    computeFresh,
    cacheKey,
    currentMax,
    sourceRows,
    opts?.shouldStore,
    opts?.storeBehind ? behind : undefined,
  );
}

// ---------------------------------------------------------------------------
// Explicit invalidation. Used by admin scripts that bypass the standard
// updated_at bump (rare). Layer 2 normally handles invalidation
// automatically; this is a force-clear escape hatch.
// ---------------------------------------------------------------------------
export async function invalidateSnapshot(
  db: D1Database,
  config: SnapshotConfig,
  orgId: string,
  cacheKey?: string,
): Promise<void> {
  if (cacheKey === undefined) {
    // Wipe every cache_key row for this org.
    await db
      .prepare(`DELETE FROM ${config.tableName} WHERE org_id = ?`)
      .bind(orgId)
      .run();
  } else {
    await db
      .prepare(
        `DELETE FROM ${config.tableName} WHERE org_id = ? AND cache_key = ?`,
      )
      .bind(orgId, cacheKey)
      .run();
  }
}

/** The Inventory finished goods list (GET /api/inventory/fg-stock). */
export const FG_STOCK_SNAPSHOT: SnapshotConfig = {
  tableName: "inventory_fg_stock_snapshot",
  sourceTables: [
    "production_orders",
    "job_cards",
    "delivery_order_items",
    "delivery_orders",
    "consignment_items",
    "consignment_notes",
  ],
};

/** After finished dead stock was put in or taken off: the list serves its old
 *  copy once while it rebuilds, and the person is looking at it now. The save
 *  already stands, so a failure here (no copy yet) is only logged. */
export async function dropFgStockSnapshot(db: D1Database, orgId: string): Promise<void> {
  try {
    await invalidateSnapshot(db, FG_STOCK_SNAPSHOT, orgId);
  } catch (e) {
    console.warn("[fg-stock] old copy not cleared", e instanceof Error ? e.message : e);
  }
}

// ---------------------------------------------------------------------------
// Belt-and-braces explicit invalidation for the snapshots that render hub /
// branch / customer-state fields. Called after a successful
// PATCH /api/sales-orders/:id/hub or PATCH /api/consignment-orders/:id/hub
// cascade completes.
//
// Why explicit on top of the auto-freshness layer? The cache-aside helpers
// (this file, dashboard-snapshot.ts, delivery-snapshot.ts, invoice-snapshot.ts)
// auto-invalidate by comparing built_from against MAX(updated_at) across the
// configured sourceTables. The hub-edit cascade does bump updated_at on every
// row it touches, so the freshness probe SHOULD detect staleness on the next
// read. In practice we have hit edge cases where the probe lies:
//   • Mixed TIMESTAMP / TEXT columns across source tables produce subtly
//     wrong MAX comparisons (see snapshot.ts isSnapshotFresh comment, the
//     2026-05-26 sales-orders 4-day-stale incident).
//   • Source tables that don't have updated_at at all (line items / append-
//     only) get silently skipped by the schema probe.
//   • Replication lag between the cascade's write batch and the snapshot
//     read's freshness probe on the same request.
//
// Hub changes are operator-visible and rare (<10/month) — a 7-row DELETE is
// negligible cost. Wiping the affected rows GUARANTEES the next read recomputes,
// regardless of whether the auto-freshness layer would have caught the bump.
//
// Each DELETE is wrapped in try/catch — a missing snapshot table or a transient
// failure must NOT roll back the hub change. The cascade has already committed
// at this point; the worst case is the snapshot stays stale until the nightly
// rebuild (Layer 3) or the next source-table bump trips the freshness probe.
//
// `kind` selects the snapshot set:
//   • 'sales'       — SO hub change. Wipes SO list / stats, production list,
//                     dashboard, delivery stats + po-values, invoice stats.
//   • 'consignment' — CO hub change. Wipes CO stats, CN stats, production list,
//                     dashboard.
// ---------------------------------------------------------------------------
const HUB_CHANGE_SNAPSHOT_TABLES: Record<"sales" | "consignment", readonly string[]> = {
  sales: [
    "sales_orders_list_snapshot",
    "sales_orders_stats_snapshot",
    "dashboard_snapshot",
    "delivery_stats_snapshot",
    "delivery_po_values_snapshot",
    "invoice_stats_snapshot",
  ],
  consignment: [
    "consignment_orders_stats_snapshot",
    "consignment_notes_stats_snapshot",
    "dashboard_snapshot",
  ],
};

export async function invalidateHubChangeSnapshots(
  db: D1Database,
  orgId: string,
  kind: "sales" | "consignment",
): Promise<void> {
  const tables = HUB_CHANGE_SNAPSHOT_TABLES[kind];
  await Promise.all(
    tables.map(async (table) => {
      try {
        await db
          .prepare(`DELETE FROM ${table} WHERE org_id = ?`)
          .bind(orgId)
          .run();
      } catch (err) {
        // Never fail the hub edit because a snapshot wipe failed. Log and
        // continue — the freshness probe / nightly rebuild still cover us.
        console.warn(
          `[invalidateHubChangeSnapshots] DELETE ${table} failed:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }),
  );
}

// Same wipe set, different trigger — kept as a named alias so the call site
// reads honestly instead of claiming a hub change happened.
//
// An SO/CO status cascade (ON_HOLD / CANCELLED / RESUME, cascadeSOStatusToPOs)
// rewrites production_orders.status for every downstream PO. The dept sheets
// render that status (amber ON HOLD row + reason), the SO list renders the SO
// status, and the dashboard counts both — exactly the tables this set wipes.
// Without it the freshness probe is the only thing standing between the hold
// and the shop floor, and it is documented above as unreliable: on 2026-07-22
// SO-2607-120 went ON_HOLD at 14:22 while the Fab Sew snapshot (built 06:19)
// kept serving PENDING rows, so the sheet showed no hold at all on first load.
// A hold that the floor cannot see is a hold that did not happen.
export const invalidateOrderCascadeSnapshots = invalidateHubChangeSnapshots;
