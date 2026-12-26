// ---------------------------------------------------------------------------
// in-chunks — read rows for a long list of ids, a few hundred ids at a time.
//
// Postgres takes at most 65,535 bound values in one statement, so a single
// `IN (?, ?, …)` over every id of a growing table works until the day it does
// not, and then the whole list answers with an error.
// ---------------------------------------------------------------------------
export const ID_CHUNK = 500;

/** Runs `read(ids, "?, ?, …")` for each chunk and returns the rows in order. */
export async function inChunks<T>(
  ids: string[],
  read: (chunk: string[], placeholders: string) => Promise<T[]>,
  size = ID_CHUNK,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) {
    const chunk = ids.slice(i, i + size);
    for (const row of await read(chunk, chunk.map(() => "?").join(", "))) out.push(row);
  }
  return out;
}
