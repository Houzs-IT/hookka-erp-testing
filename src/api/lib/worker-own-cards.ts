// Which job cards are "mine" on the worker phone: he is in one of the card's two
// PIC slots, or one of its pieces was scanned to him. Both ways take the same
// filter, so a page never reads a worker's whole history to show one day.

type DbLike = {
  prepare(sql: string): {
    bind(...args: unknown[]): { all<T = unknown>(): Promise<{ results?: T[] }> };
  };
};

export type OwnCardFilter = { sql: string; binds: unknown[] };

/** What the worker home counts: open cards, and cards finished on `day`. */
export function openOrFinishedOn(day: string): OwnCardFilter {
  return {
    sql: `(status IN ('IN_PROGRESS','WAITING','PAUSED')
           OR (status IN ('COMPLETED','TRANSFERRED') AND substr(completedDate,1,10) = ?))`,
    binds: [day],
  };
}

/**
 * Cards finished from one day to another, both included. COLLATE "C" is plain
 * character order, so the database and the check in the route agree on any text.
 */
export function finishedBetween(from: string, to: string): OwnCardFilter {
  const day = 'substr(completedDate,1,10) COLLATE "C"';
  return {
    sql: `status IN ('COMPLETED','TRANSFERRED') AND ${day} >= ? AND ${day} <= ?`,
    binds: [from, to],
  };
}

/** The worker's cards that pass `filter`: by PIC slot first, then by piece only. */
export async function loadOwnCards<T extends { id: string }>(
  db: DbLike,
  workerId: string,
  filter: OwnCardFilter,
): Promise<T[]> {
  const [bySlot, byPiece] = await Promise.all([
    db
      .prepare(`SELECT * FROM job_cards WHERE (pic1Id = ? OR pic2Id = ?) AND ${filter.sql}`)
      .bind(workerId, workerId, ...filter.binds)
      .all<T>(),
    db
      .prepare(
        `SELECT * FROM job_cards
        WHERE id IN (SELECT jobCardId FROM piece_pics WHERE pic1Id = ? OR pic2Id = ?)
          AND ${filter.sql}`,
      )
      .bind(workerId, workerId, ...filter.binds)
      .all<T>(),
  ]);
  const cards = bySlot.results ?? [];
  const seen = new Set(cards.map((c) => c.id));
  return [...cards, ...(byPiece.results ?? []).filter((c) => !seen.has(c.id))];
}
