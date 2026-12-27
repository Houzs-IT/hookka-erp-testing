// A list with no rows because it is still loading, or because the load failed, has no count: a dash, never 0.
export const countUnknown = (loaded: number, loading: boolean, failed: boolean): boolean => loaded === 0 && (loading || failed);

/** The left end of a list's foot: never "Record 1 of 0". */
export function positionLabel(shown: number, loaded: number): string {
  if (shown > 0) return `Record 1 of ${shown.toLocaleString()}`;
  return loaded > 0 ? "No matching records" : "No records";
}

// "200 of 200 records" read as everything on lists the server sends in pages.
export function rowCountLabel(shown: number, loaded: number, serverFrom?: number, serverTotal?: number): string {
  if (serverFrom === undefined || serverTotal === undefined || serverTotal <= loaded) return `${shown} of ${loaded} records`;
  const range = `rows ${serverFrom.toLocaleString()}–${(serverFrom + loaded - 1).toLocaleString()} of ${serverTotal.toLocaleString()}`;
  return shown === loaded ? `R${range.slice(1)}` : `${shown.toLocaleString()} of ${range}`;
}
