/** `batch` for a hand-written fake database. Reads go through it too (freshReads
 *  in worker-perf.ts), so a SELECT must come back with its rows, whichever of
 *  the fake's `first` / `all` knows them. Statements must carry their `sql`. */
export async function stubBatch(stmts) {
  const out = [];
  for (const st of stmts) {
    if (!/^\s*(SELECT|WITH)/i.test(st.sql ?? "")) {
      await st.run();
      out.push({ success: true, results: [], meta: { changes: 1 } });
      continue;
    }
    const rows = (await st.all()).results ?? [];
    const row = rows.length > 0 ? null : await st.first();
    out.push({ success: true, results: row ? [row] : rows });
  }
  return out;
}
