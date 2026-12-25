/** `?, ?` for an IN list. */
export const marks = (values: unknown[]): string => values.map(() => "?").join(", ");

/** `(?, ?), (?, ?)` for a VALUES list. Used as a table (`FROM (VALUES ...) AS v`),
 *  Postgres reads its columns as text: CAST the ones that are not. */
export const tuples = (rows: unknown[][]): string => rows.map((row) => `(${marks(row)})`).join(", ");
