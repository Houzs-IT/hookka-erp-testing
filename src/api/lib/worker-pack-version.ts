// ---------------------------------------------------------------------------
// worker-pack-version.ts — one counter per worker that retires that worker's
// stored My Pay / History, and nobody else's (owner 2026-12-26).
//
// The table-level freshness probe meant ANY punch by ANY worker retired EVERY
// worker's stored copy: the busier the floor, the slower the phone. The hot
// tables (punches, hour entries, job cards, piece scans, docks, hour requests)
// go through this counter instead.
//
// Rules for a write site:
//   • bump directly AFTER the write (and after its commit), before slow
//     follow-up work. A bump before the commit would let a reader store the old
//     figures under the new number; a bump at the end of a route is lost when
//     the follow-up fails or the route returns early.
//   • an edit that clears or swaps the people on a card reads them BEFORE the
//     write (workersOnCards), because afterwards nothing says who they were.
//   • never inside an open transaction: a failed bump would abort the write.
//   • a setting every phone's figures depend on (pay rules, the departments, a
//     helper flag, a name colleagues see) calls bumpAllWorkers: a DELETE of the
//     stored copies loses against a rebuild that is already running.
// A site nobody thought of is covered by the age limit in withWorkerSnapshot.
// ---------------------------------------------------------------------------
import { joinedReads } from "./db-reads";
import { memoizeSelfApply, runSelfApply } from "./self-apply";
import { DEFAULT_ORG_ID } from "./tenant";

type DbLike = D1Database;
type MaybeId = string | null | undefined;

let _packVerMig: Promise<void> | null = null;
export function ensureWorkerPackVersion(db: DbLike): Promise<void> {
  return memoizeSelfApply(
    () => _packVerMig,
    (p) => {
      _packVerMig = p;
    },
    () =>
      runSelfApply(db, "worker-pack-version", [
        `CREATE TABLE IF NOT EXISTS worker_pack_version (
           org_id TEXT NOT NULL,
           worker_id TEXT NOT NULL,
           ver INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (org_id, worker_id)
         )`,
      ]),
  );
}

/** The row that stands for everybody; no worker has this id. */
const EVERYBODY = "*";

/**
 * The worker's counter plus the one for everybody (that one alone without a
 * worker): both only go up, so the sum changes whenever either does. 0 when
 * nothing was ever bumped, null when it could not be read. Null is not 0 — the caller then has no way to tell an old copy from
 * a current one, so it must neither serve nor store one.
 */
export async function getWorkerPackVer(db: DbLike, orgId: string, workerId?: string): Promise<number | null> {
  try {
    await ensureWorkerPackVersion(db);
    const row = await db
      .prepare("SELECT SUM(ver) AS ver FROM worker_pack_version WHERE org_id = ? AND worker_id IN (?, ?)")
      .bind(orgId, EVERYBODY, workerId ?? EVERYBODY)
      .first<{ ver: number | string | null }>();
    if (!row) return 0;
    // SUM over no rows is NULL, which Number() reads as 0.
    const ver = Number(row.ver);
    return Number.isFinite(ver) ? ver : null;
  } catch (e) {
    console.warn("[worker-pack-version] read failed, working the page out live:", e);
    return null;
  }
}

/** getWorkerPackVer for everybody, in one question. */
export async function getAllPackVers(db: DbLike, orgId: string): Promise<(workerId?: string) => number> {
  await ensureWorkerPackVersion(db);
  const res = await db
    .prepare("SELECT worker_id, ver FROM worker_pack_version WHERE org_id = ?")
    .bind(orgId)
    .all<{ workerId?: string; worker_id?: string; ver: number | string }>();
  const ver = new Map((res.results ?? []).map((r) => [r.workerId ?? r.worker_id, Number(r.ver) || 0]));
  return (workerId) => (ver.get(EVERYBODY) ?? 0) + (workerId ? (ver.get(workerId) ?? 0) : 0);
}

/** Best-effort: a failed bump must never fail the write that caused it. */
export async function bumpWorkerPackVer(db: DbLike, orgId: string, workerIds: Iterable<MaybeId>): Promise<void> {
  // One order for everybody, so two bumps of the same people cannot deadlock.
  const ids = [...new Set([...workerIds].filter((x): x is string => !!x))].sort();
  if (ids.length === 0) return;
  try {
    await ensureWorkerPackVersion(db);
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      await db
        .prepare(
          `INSERT INTO worker_pack_version (org_id, worker_id, ver) VALUES ${part.map(() => "(?, ?, 1)").join(", ")}
           ON CONFLICT (org_id, worker_id) DO UPDATE SET ver = worker_pack_version.ver + 1`,
        )
        .bind(...part.flatMap((w) => [orgId, w]))
        .run();
    }
  } catch (e) {
    console.warn("[worker-pack-version] bump failed:", e);
  }
}

/**
 * For a route or job that knows the people. Workers carry no org, and the phone
 * reads every copy under DEFAULT_ORG_ID, so the bump goes there whatever
 * company the signed-in office user is looking at.
 */
export const bumpWorkers = (db: DbLike, workerIds: Iterable<MaybeId>): Promise<void> =>
  bumpWorkerPackVer(db, DEFAULT_ORG_ID, workerIds);

/** After a setting that changes everybody's figures: retires every stored copy. */
export const bumpAllWorkers = (db: DbLike): Promise<void> => bumpWorkers(db, [EVERYBODY]);

export const bumpWorkerPackVerCtx = (c: { var: { DB: DbLike } }, workerIds: Iterable<MaybeId>): Promise<void> =>
  bumpWorkers(c.var.DB, workerIds);

/** Everybody on these job cards and on their pieces. [] when it cannot be read. */
export async function workersOnCards(db: DbLike, jobCardIds: Iterable<MaybeId>): Promise<string[]> {
  const ids = [...new Set([...jobCardIds].filter((x): x is string => !!x))];
  if (ids.length === 0) return [];
  const people = new Set<string>();
  try {
    const fresh = joinedReads(db);
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200);
      const ph = part.map(() => "?").join(", ");
      const res = await Promise.all([
        fresh.prepare(`SELECT pic1Id, pic2Id FROM job_cards WHERE id IN (${ph})`).bind(...part).all<Record<string, string | null>>(),
        fresh.prepare(`SELECT pic1Id, pic2Id FROM piece_pics WHERE jobCardId IN (${ph})`).bind(...part).all<Record<string, string | null>>(),
      ]);
      for (const r of res.flatMap((x) => x.results ?? [])) {
        for (const id of [r.pic1Id ?? r.pic1_id, r.pic2Id ?? r.pic2_id]) if (id) people.add(id);
      }
    }
  } catch (e) {
    console.warn("[worker-pack-version] could not read who is on the cards:", e);
  }
  return [...people];
}

/**
 * For a writer that knows only the cards it changed: everybody on them now,
 * plus `before` (who was on them, read ahead of a write that removes people).
 */
export async function bumpCardWorkers(db: DbLike, jobCardIds: Iterable<MaybeId>, before: Iterable<MaybeId> = []): Promise<void> {
  await bumpWorkers(db, [...before, ...(await workersOnCards(db, jobCardIds))]);
}
