// The job card columns the production lists ask for, instead of `SELECT *`.
// tests/production-card-columns.test.mjs runs the mappers over a row that says which
// field was read: a mapper that starts to read another column fails there until the
// column is named here.
import { isAbsentSchema } from "../../lib/absent-schema";

/** What every card of a list needs: its place, and the date cell of another department. */
const EVERY_CARD = [
  "id", "productionOrderId", "departmentCode", "sequence", "status", "dueDate", "completedDate", "wipKey", "wipType", "branchKey",
];
/** What rowToMinimalJobCard shows besides. On a department sheet: of its own cards only. */
const OWN_CARD = [
  "wipCode", "wipLabel", "wipQty", "prerequisiteMet", "pic1Id", "pic1Name", "pic2Id", "pic2Name",
  "productionTimeMinutes", "estMinutes", "category", "rackingNumber", "distributedAt", "distributed_by",
];
/** What only the full shape (rowsToPOsBatch) shows. */
const FULL_SHAPE = ["departmentId", "departmentName", "actualMinutes", "overdue"];

export type CardColumns = { sql: string; binds: string[] };

/** `binds` come first in the statement: the columns stand before its WHERE. */
export function cardColumns(minimal: boolean, dept: string | null): CardColumns {
  if (!minimal) return { sql: [...EVERY_CARD, ...OWN_CARD, ...FULL_SHAPE].join(", "), binds: [] };
  if (!dept) return { sql: [...EVERY_CARD, ...OWN_CARD].join(", "), binds: [] };
  const own = OWN_CARD.map((c) => `CASE WHEN departmentCode = ? THEN ${c} END AS ${c}`);
  return { sql: [...EVERY_CARD, ...own].join(", "), binds: OWN_CARD.map(() => dept) };
}

/**
 * Reads cards with those columns. `distributed_by` and the archive's later columns are
 * added at run time: where one is still missing, a named column is an error and
 * `SELECT *` is not, so that one error is answered with the whole row.
 */
export async function readCards<T>(minimal: boolean, dept: string | null, read: (columns: CardColumns) => Promise<T>): Promise<T> {
  try {
    return await read(cardColumns(minimal, dept));
  } catch (err) {
    if (!isAbsentSchema(err)) throw err;
    return read({ sql: "*", binds: [] });
  }
}
