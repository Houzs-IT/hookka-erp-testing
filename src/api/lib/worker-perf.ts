// ---------------------------------------------------------------------------
// worker-perf.ts — speed-up helpers for the worker portal's two heaviest reads
// (GET /api/worker/history + GET /api/worker/payslips, both of which run
// computeMonthlyEfficiencyByWorker).
//
// Two concerns live here, both ADDITIVE (no behaviour change for fresh data —
// the snapshot result is byte-identical to the live compute):
//
//   1. ensureWorkerPerfIndices / ensureWorkerSnapshotTables — runtime
//      self-apply of the 0197/0198/0199 migrations (Hookka deploys do NOT
//      replay migration files; tables + indices reach prod ONLY via these
//      CREATE … IF NOT EXISTS, memoized per isolate). Mirrors the
//      ensureNonprodRequests pattern already in worker.ts.
//
//   2. readWorkerSnapshot / withWorkerSnapshot — cache-aside read-through for
//      the /payslips and /history payloads, mirroring lib/snapshot.ts +
//      production_orders_list_snapshot. Lazy recompute-on-READ (never
//      eager-on-write): a freshness probe (MAX updated_at/created_at across the
//      configured source tables), the worker's own version number
//      (worker-pack-version.ts) and what the copy was made for decide whether to
//      serve the snapshot or rebuild; one that is only old is served and rebuilt
//      behind the reply (askWorkerCopy). The Team screen's two answers are stored the same way.
// ---------------------------------------------------------------------------

import { BUILD_COMMIT } from "../build-stamp";
import { freshReads } from "./db-reads";
import { refusedReads, stopIfRefused } from "./refused-reads";
import { currentTrial } from "./mcp-trial";
import { memoizeSelfApply, runSelfApply, selfApplyForRead } from "./self-apply";
import { getSourceSignature } from "./snapshot-freshness";
import { sha256Hex } from "./mcp-store";
import { claimRefresh, pickSourceRows } from "./snapshot";
import { todayYmdMY } from "../../lib/utils";
import { loadActiveBomRows, type BomRow } from "./wip-times-core";
import { getAllPackVers, getWorkerPackVer } from "./worker-pack-version";

// D1-compat shape (matches the SupabaseAdapter installed as c.var.DB).
type DbLike = D1Database;

// ───────────────────────── 1. runtime self-apply ─────────────────────────

let _perfIndicesMig: Promise<void> | null = null;
/**
 * Self-apply the worker-portal perf indices (migrations 0197 + 0277). Memoized
 * per isolate; awaited at the top of /history + /payslips. A warm database gets
 * no CREATE INDEX, and a refused one never fails the page.
 *
 * Columns are the REAL snake_case schema names (the route SQL uses camelCase
 * which db-pg rewrites).
 *   • job_cards(completed_date)              — efficiency range scan.
 *   • attendance_records(employee_id, date)  — /history's combined predicate.
 *   • piece_pics(pic1_id), (pic2_id)         — "the pieces this worker scanned"
 *     (worker-own-cards.ts); without them every piece row is read.
 *   • job_cards(finished day)                — the SAME expression finishedBetween
 *     filters on. The plain completed_date index cannot serve it, so every job
 *     card was read to list one worker's month.
 */
export function ensureWorkerPerfIndices(db: DbLike): Promise<void> {
  // BUG-2026-12-24-861: runSelfApply reads the catalog, so a warm database gets no CREATE INDEX.
  return selfApplyForRead("worker-perf-indices", () =>
    memoizeSelfApply(
      () => _perfIndicesMig,
      (p) => {
        _perfIndicesMig = p;
      },
      () =>
        runSelfApply(db, "worker-perf-indices", [
          "CREATE INDEX IF NOT EXISTS idx_job_cards_completed_date ON job_cards (completed_date)",
          "CREATE INDEX IF NOT EXISTS idx_attendance_employee_date ON attendance_records (employee_id, date)",
          "CREATE INDEX IF NOT EXISTS idx_piece_pics_pic1 ON piece_pics (pic1_id) WHERE pic1_id IS NOT NULL",
          "CREATE INDEX IF NOT EXISTS idx_piece_pics_pic2 ON piece_pics (pic2_id) WHERE pic2_id IS NOT NULL",
          `CREATE INDEX IF NOT EXISTS idx_job_cards_completed_day ON job_cards ((substr(completed_date, 1, 10)) COLLATE "C")`,
        ]),
    ),
  );
}

/** Where GET /api/worker/team-stats and /department-performance are stored. */
export const WORKER_TEAM_SNAPSHOT = "worker_team_snapshot";
const SNAPSHOT_TABLES = ["worker_payslips_snapshot", "worker_history_snapshot", WORKER_TEAM_SNAPSHOT];

let _snapTablesMig: Promise<void> | null = null;
/**
 * Self-apply the worker-portal snapshot tables (migrations 0198 + 0199, plus
 * worker_team_snapshot, pack_ver and made_for, which exist only here). Memoized per
 * isolate; awaited before the first snapshot read, but it never fails the page:
 * without the table or the column the copy is simply not kept.
 */
export function ensureWorkerSnapshotTables(db: DbLike): Promise<void> {
  return selfApplyForRead("worker-snapshots", () =>
    memoizeSelfApply(
      () => _snapTablesMig,
      (p) => {
        _snapTablesMig = p;
      },
      () =>
        runSelfApply(
          db,
          "worker-snapshots",
          SNAPSHOT_TABLES.flatMap((t) => [
            `CREATE TABLE IF NOT EXISTS ${t} (
               org_id        TEXT NOT NULL,
               cache_key     TEXT NOT NULL DEFAULT '',
               data          JSONB NOT NULL,
               built_from    TIMESTAMP NOT NULL,
               built_at      TIMESTAMP NOT NULL DEFAULT NOW(),
               refresh_count INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (org_id, cache_key)
             )`,
            `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS source_rows BIGINT`,
            `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS pack_ver INTEGER`,
            `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS made_for TEXT`,
          ]),
        ),
    ),
  );
}

// ──────────────── 2b. org-agnostic ACTIVE-BOM rows memo (wip-times) ─────────

// GET /api/worker/wip-times runs loadActiveBomRows(db, null, null) — a whole-
// table ACTIVE-BOM × products read — on every open and on every dept-selector
// switch. The rows are identical across workers and dept switches (the dept
// filter happens AFTER the load, in aggregateWipTimes), so a worker flipping
// between their departments re-reads the same rows repeatedly. Memoize the
// org-agnostic load for a short TTL so a session's burst collapses to one read.
// BOMs change rarely; the short TTL keeps a just-edited standard time visible
// within a few seconds.
const BOM_MEMO_TTL_MS = 15_000;
let bomMemo: { at: number; p: Promise<BomRow[]> } | null = null;

/**
 * loadActiveBomRows(db, null, null), memoized per isolate for BOM_MEMO_TTL_MS.
 * Only the org-agnostic (worker-portal) variant is memoized — the dashboard
 * passes a real orgId and keeps its own uncached path.
 */
export function loadActiveBomRowsMemoized(db: DbLike): Promise<BomRow[]> {
  const now = Date.now();
  if (bomMemo && now - bomMemo.at < BOM_MEMO_TTL_MS) return bomMemo.p;
  // A trial can stop in the middle of a read (mcp-trial.ts): nobody else may wait for it.
  if (currentTrial()) return loadActiveBomRows(db, null, null);
  const p = loadActiveBomRows(db, null, null);
  bomMemo = { at: now, p };
  void p.catch(() => {
    if (bomMemo && bomMemo.p === p) bomMemo = null;
  });
  return p;
}

// ─────────────────── 3. cache-aside snapshot read-through ───────────────────

type SnapRow = {
  data: Record<string, unknown>;
  builtFrom: string;
  /** When the figures were read; null = unknown. */
  builtAtMs: number | null;
  /** COUNT(*) across the source tables when built; null = unknown. */
  sourceRows: number | null;
  /** The worker's version when built; null = a copy without one. */
  packVer: number | null;
  /** What it was made for (copyMadeFor); null = a copy that says nothing. */
  madeFor: string | null;
};

/** built_at comes back as a Date (pg) or text; a bare timestamp is UTC. */
function timeOf(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  let s: unknown = v;
  if (typeof v === "string" && !/(z|[+-]\d{2}(:?\d{2})?)$/i.test(v)) s = `${v.replace(" ", "T")}Z`;
  const ms = new Date(s as string | Date).getTime();
  return Number.isNaN(ms) ? null : ms;
}

async function readWorkerSnapshot(
  db: DbLike,
  tableName: string,
  orgId: string,
  cacheKey: string,
): Promise<SnapRow | null> {
  try {
    const row = await db
      .prepare(
        // Star select + no schema work on the read — see lib/snapshot.ts.
        `SELECT * FROM ${tableName} WHERE org_id = ? AND cache_key = ?`,
      )
      .bind(orgId, cacheKey)
      .first<Record<string, unknown>>();
    if (!row) return null;
    const packVer = row.packVer ?? row.pack_ver;
    return {
      data:
        typeof row.data === "string"
          ? (JSON.parse(row.data) as Record<string, unknown>)
          : (row.data as Record<string, unknown>),
      builtFrom: (row.builtFrom ?? row.built_from) as string,
      builtAtMs: timeOf(row.builtAt ?? row.built_at),
      sourceRows: pickSourceRows(row),
      packVer: packVer === null || packVer === undefined ? null : Number(packVer),
      madeFor: (row.madeFor ?? row.made_for ?? null) as string | null,
    };
  } catch (e) {
    // No table yet, or a copy that does not parse: the page is worked out live.
    console.warn(`[${tableName}] stored copy not readable:`, e);
    return null;
  }
}

export type CopyToStore = {
  tableName: string;
  orgId: string;
  cacheKey: string;
  data: Record<string, unknown>;
  builtFrom: string;
  builtAt: string;
  sourceRows: number | null;
  packVer: number | null;
  madeFor: string | null;
};

/** Stores copies of one table in one statement. */
export async function writeWorkerCopies(db: DbLike, rows: readonly CopyToStore[]): Promise<void> {
  if (rows.length === 0) return;
  const { tableName } = rows[0];
  await db
    .prepare(
      `INSERT INTO ${tableName} (org_id, cache_key, data, built_from, built_at, refresh_count, source_rows, pack_ver, made_for)
       VALUES ${rows.map(() => "(?, ?, ?, ?, ?, 1, ?, ?, ?)").join(", ")}
       ON CONFLICT (org_id, cache_key) DO UPDATE
       SET data = EXCLUDED.data,
           built_from = EXCLUDED.built_from,
           built_at = EXCLUDED.built_at,
           source_rows = EXCLUDED.source_rows,
           pack_ver = EXCLUDED.pack_ver,
           made_for = EXCLUDED.made_for,
           refresh_count = ${tableName}.refresh_count + 1`,
    )
    .bind(...rows.flatMap((r) => [r.orgId, r.cacheKey, JSON.stringify(r.data), r.builtFrom, r.builtAt, r.sourceRows, r.packVer, r.madeFor]))
    .run();
  // The dates are part of the keys, so every day leaves rows nobody asks for
  // again. Once per isolate and table is enough to keep the tables small.
  if (pruned.has(tableName)) return;
  pruned.add(tableName);
  await db
    .prepare(`DELETE FROM ${tableName} WHERE built_at < ?`)
    .bind(new Date(Date.now() - 2 * 86_400_000).toISOString())
    .run();
}
const pruned = new Set<string>();

// Type-aware freshness compare — pg returns TIMESTAMP cols as Date and MAX over
// TEXT cols as string; parse both to ms before comparing. (Same rule as
// lib/snapshot.ts isSnapshotFresh — see that file for the incident writeup.)
function isFresh(
  snap: Pick<SnapRow, "builtFrom" | "sourceRows"> | null,
  currentMax: string | null,
  /** COUNT(*) now — the only signal that perceives a DELETE. */
  currentRows?: number | null,
): boolean {
  if (!snap) return false;
  if (currentRows !== undefined && currentRows !== null) {
    if (snap.sourceRows === null) return false;   // pre-column row: rebuild once
    if (snap.sourceRows !== currentRows) return false;
  }
  if (!currentMax) return true;
  const builtMs = timeOf(snap.builtFrom);
  const currentMs = timeOf(currentMax);
  if (builtMs === null || currentMs === null) return false;
  return builtMs >= currentMs;
}

// ─────────────── 3a. reads that Hyperdrive cannot serve from cache ───────────

// BUG-2026-10-01-245. Hyperdrive caches plain SELECTs at the proxy and never
// invalidates them on a write. Both halves of this snapshot were exposed:
//   • the freshness probe is the SAME parameterless SQL on every call, so a
//     cached copy hides a just-made write (the row count it carries included);
//   • when the probe does see the write, the rebuild's own reads can still come
//     from cache, and the stale result is stored under the NEW signature —
//     served as fresh until something else touches a source table.
// On staging (few writes) that pinned a worker's /history day at clock-in state
// for hours. `batch` runs inside a transaction, which Hyperdrive does not cache
// (same mechanism as freshAll in worker-penalties.ts).
// It lives in db-reads.ts now, shared with the production order module.
export { freshReads };

// The per-worker version lives in its own small file, so a writer deep in
// production does not import this one.
export { bumpAllWorkers, bumpCardWorkers, bumpWorkerPackVer, bumpWorkerPackVerCtx, bumpWorkers, getWorkerPackVer, workersOnCards } from "./worker-pack-version";

/** An own copy older than this is worked out again, bumped or not. */
export const WORKER_PACK_MAX_AGE_MS = 10 * 60_000;

export type WorkerCopy = {
  tableName: string;
  sourceTables: readonly string[];
  orgId: string;
  cacheKey: string;
  /** The worker whose own writes retire this copy (worker-pack-version.ts). */
  workerId?: string;
  maxAgeMs?: number;
};

export type UseCopy = {
  /** What else the figures are made of (copyMadeFor). A copy made for something else is never shown. */
  madeFor?: string;
  /** Runs work after the reply. With it a copy that is only past its age is answered at once and made again behind. */
  behind?: (work: Promise<unknown>) => void;
  /** Older than this is never answered, not even once. */
  maxStaleMs?: number;
  /** Takes the new copy instead of storing it: a job stores many at once (writeWorkerCopies). */
  keep?: (copy: CopyToStore) => void;
  /** Told when the answer is such an older copy: the page asks once more. */
  onOld?: () => void;
};

/**
 * Everything a copy depends on besides the data the version covers: the release
 * (a deploy may change the calculation), the Malaysia day, and what the page adds.
 * A digest, so no salary is stored in it.
 */
export async function copyMadeFor(more: unknown): Promise<string> {
  return (await sha256Hex(JSON.stringify([BUILD_COMMIT, todayYmdMY(), more]))).slice(0, 24);
}

const renewing = new Map<string, number>();

/**
 * Asks for a stored copy and for what says whether it still holds; `use` then
 * answers. Two steps, so a page can ask in the same turn as its other questions
 * and tell only afterwards what the copy has to be made for.
 *
 * `use` works the page out (computeFresh) and stores it when:
 *   • there is no copy, or it was made for something else (`madeFor`);
 *   • a source table has a newer row or another row count (`sourceTables`);
 *   • the version is not the one it was built under: `workerId`'s own, together
 *     with the one for everybody (bumpAllWorkers). His own scan or punch and every
 *     change the office makes to his pay, hours or cards move it right after they
 *     are written, so the next opening is never answered from an older copy. The
 *     version sits in the row, not in the key: a worker keeps one row per page.
 * A copy that passes all of these and is only past its age limit (`maxAgeMs`;
 * WORKER_PACK_MAX_AGE_MS for a worker's own page) is answered at once and made
 * again behind the reply, one renewal at a time. The limit is the net under a
 * write site nobody bumped. When the version cannot be read, the page is worked
 * out live and no copy is read or written.
 */
export function askWorkerCopy(db: DbLike, opts: WorkerCopy) {
  const fresh = freshReads(db);
  const maxAgeMs = opts.maxAgeMs ?? (opts.workerId ? WORKER_PACK_MAX_AGE_MS : null);
  // The figures are as old as the moment their reads began.
  let askedMs = Date.now();
  const asked = Promise.all([
    readWorkerSnapshot(fresh, opts.tableName, opts.orgId, opts.cacheKey),
    getWorkerPackVer(fresh, opts.orgId, opts.workerId),
    getSourceSignature(fresh as never, opts.sourceTables),
  ]);
  asked.catch(() => undefined); // told to `use`
  return {
    async use<T extends Record<string, unknown>>(
      how: UseCopy,
      /** Gets the DB to read with: its reads bypass Hyperdrive's cache. */
      computeFresh: (db: DbLike) => Promise<T>,
    ): Promise<T> {
      const [snap, packVer, sig] = await asked;
      // Pay and hours: a read the database refused must not become a figure, stored or not.
      const compute = async (): Promise<T> => {
        const before = refusedReads(fresh).length;
        const data = await computeFresh(fresh);
        stopIfRefused(fresh, before);
        return data;
      };
      if (packVer === null) return compute();

      const make = async (): Promise<{ data: T; stored: Promise<void> }> => {
        askedMs = Date.now();
        const data = await compute();
        const builtAt = new Date(askedMs).toISOString();
        const copy: CopyToStore = {
          tableName: opts.tableName,
          orgId: opts.orgId,
          cacheKey: opts.cacheKey,
          data,
          builtFrom: sig.maxUpdatedAt ?? builtAt,
          builtAt,
          sourceRows: sig.rowCount,
          packVer,
          madeFor: how.madeFor ?? null,
        };
        if (how.keep) {
          how.keep(copy);
          return { data, stored: Promise.resolve() };
        }
        const stored = writeWorkerCopies(db, [copy]).catch((e) => console.warn(`[${opts.tableName}] write-back failed:`, e));
        return { data, stored };
      };

      const age = snap?.builtAtMs == null ? null : Date.now() - snap.builtAtMs;
      if (
        snap &&
        snap.packVer === packVer &&
        snap.madeFor === (how.madeFor ?? null) &&
        isFresh(snap, sig.maxUpdatedAt, sig.rowCount)
      ) {
        // A copy from the future (a clock that jumped) would never grow old.
        if (maxAgeMs === null || (age !== null && age <= maxAgeMs && age > -60_000)) return snap.data as T;
        if (how.behind && age !== null && age > maxAgeMs && age <= (how.maxStaleMs ?? Infinity)) {
          const done = claimRefresh(renewing, JSON.stringify([opts.tableName, opts.orgId, opts.cacheKey, packVer, how.madeFor]));
          if (done) {
            how.behind(
              make()
                .then((made) => made.stored)
                .catch((e) => console.warn(`[${opts.tableName}] renewal failed, the copy stays:`, e))
                .finally(done),
            );
          }
          how.onOld?.();
          return snap.data as T;
        }
      }
      const { data, stored } = await make();
      if (how.behind) how.behind(stored);
      else await stored;
      return data;
    },
  };
}

/**
 * Which of these copies still hold, without reading what is in them: for a job that
 * looks after everybody's. The tests of askWorkerCopy but for the age.
 */
export async function copiesThatHold(db: DbLike, copies: readonly (WorkerCopy & { madeFor: string })[]): Promise<Set<string>> {
  const held = new Set<string>();
  if (copies.length === 0) return held;
  const { tableName, orgId, sourceTables } = copies[0];
  const fresh = freshReads(db);
  const [rows, versions, sig] = await Promise.all([
    fresh
      .prepare(`SELECT cache_key, pack_ver, made_for, built_from, source_rows FROM ${tableName} WHERE org_id = ? AND cache_key IN (${copies.map(() => "?").join(", ")})`)
      .bind(orgId, ...copies.map((x) => x.cacheKey))
      .all<Record<string, unknown>>(),
    getAllPackVers(fresh, orgId),
    getSourceSignature(fresh as never, sourceTables),
  ]);
  const byKey = new Map((rows.results ?? []).map((r) => [String(r.cacheKey ?? r.cache_key), r]));
  for (const x of copies) {
    const r = byKey.get(x.cacheKey);
    if (!r || Number(r.packVer ?? r.pack_ver ?? NaN) !== versions(x.workerId) || (r.madeFor ?? r.made_for) !== x.madeFor) continue;
    const rowsThen = r.sourceRows ?? r.source_rows;
    const snap = { builtFrom: String(r.builtFrom ?? r.built_from), sourceRows: rowsThen == null ? null : Number(rowsThen) };
    if (isFresh(snap, sig.maxUpdatedAt, sig.rowCount)) held.add(x.cacheKey);
  }
  return held;
}

/** askWorkerCopy for a page that knows everything beforehand. */
export function withWorkerSnapshot<T extends Record<string, unknown>>(
  db: DbLike,
  opts: WorkerCopy & UseCopy,
  computeFresh: (db: DbLike) => Promise<T>,
): Promise<T> {
  return askWorkerCopy(db, opts).use(opts, computeFresh);
}
