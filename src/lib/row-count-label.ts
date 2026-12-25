// "200 of 200 records" read as everything on lists the server sends in pages.
export function rowCountLabel(shown: number, loaded: number, serverFrom?: number, serverTotal?: number): string {
  if (serverFrom === undefined || serverTotal === undefined || serverTotal <= loaded) return `${shown} of ${loaded} records`;
  const range = `rows ${serverFrom.toLocaleString()}–${(serverFrom + loaded - 1).toLocaleString()} of ${serverTotal.toLocaleString()}`;
  return shown === loaded ? `R${range.slice(1)}` : `${shown.toLocaleString()} of ${range}`;
}
