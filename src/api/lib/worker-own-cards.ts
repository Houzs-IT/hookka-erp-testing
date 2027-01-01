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

/** What the worker home and history read of a card. */
export type OwnCard = {
  id: string;
  productionOrderId: string;
  departmentCode: string | null;
  status: string;
  pic1Id: string | null;
  pic2Id: string | null;
  completedDate: string | null;
  estMinutes: number;
  actualMinutes: number | null;
  wipCode: string | null;
  wipLabel: string | null;
  wipQty: number | null;
};
/** Every field of OwnCard, so that no page can read one that was not asked for. */
const ASKED: Record<keyof OwnCard, true> = {
  id: true, productionOrderId: true, departmentCode: true, status: true, pic1Id: true, pic2Id: true, completedDate: true,
  estMinutes: true, actualMinutes: true, wipCode: true, wipLabel: true, wipQty: true,
};
const COLUMNS = Object.keys(ASKED).join(", ");

/**
 * The worker's cards that pass `filter`: by PIC slot first, then by piece only. Most cards
 * are his both ways, so the second half leaves out what the first has. One statement: a
 * scan saved between two would drop its card from both. Not one OR: each half has its index.
 */
export async function loadOwnCards(db: DbLike, workerId: string, filter: OwnCardFilter): Promise<OwnCard[]> {
  const cards = (await db
    .prepare(
      `SELECT ${COLUMNS} FROM job_cards WHERE (pic1Id = ? OR pic2Id = ?) AND ${filter.sql}
        UNION ALL
       SELECT ${COLUMNS} FROM job_cards
        WHERE id IN (SELECT jobCardId FROM piece_pics WHERE pic1Id = ? OR pic2Id = ?)
          AND COALESCE(pic1Id, '') <> ? AND COALESCE(pic2Id, '') <> ? AND ${filter.sql}`,
    )
    .bind(workerId, workerId, ...filter.binds, workerId, workerId, workerId, workerId, ...filter.binds)
    .all<OwnCard>()).results ?? [];
  const bySlot = (c: OwnCard) => c.pic1Id === workerId || c.pic2Id === workerId;
  return [...cards.filter(bySlot), ...cards.filter((c) => !bySlot(c))];
}
