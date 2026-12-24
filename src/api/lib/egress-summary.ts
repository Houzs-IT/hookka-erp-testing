// Adds the egress points of the metrics dataset up per route and per table.

type Row = Record<string, unknown>;

export type EgressSummary = {
  totalBytes: number;
  byRoute: { route: string; bytes: number; hits: number }[];
  byTable: { table: string; bytes: number; rows: number; topRoute: string }[];
};

const TOP = 30;

/** One line per kind of page: a path part holding a digit is an id, a code or a date (v1, v2 are not). */
export function routeShape(path: string): string {
  return path
    .split("/")
    .map((part) => (/\d/.test(part) && !/^v\d$/.test(part) ? ":id" : part))
    .join("/");
}

const num = (v: unknown): number => Number(v) || 0;

export function summariseEgress(requests: Row[], tables: Row[]): EgressSummary {
  const routes = new Map<string, { bytes: number; hits: number }>();
  const addRoute = (path: unknown, bytes: number, hits: number) => {
    const key = routeShape(String(path ?? ""));
    const r = routes.get(key) ?? { bytes: 0, hits: 0 };
    r.bytes += bytes;
    r.hits += hits;
    routes.set(key, r);
  };
  for (const r of requests) addRoute(r.route, num(r.bytes), num(r.hits));

  const byTable = new Map<string, { bytes: number; rows: number; from: Map<string, number> }>();
  for (const r of tables) {
    const bytes = num(r.bytes);
    // Reads after the response are not in the request's own total.
    if (r.late === "late") addRoute(r.route, bytes, 0);
    const table = String(r.tbl ?? "-");
    const t = byTable.get(table) ?? { bytes: 0, rows: 0, from: new Map<string, number>() };
    t.bytes += bytes;
    t.rows += num(r.rowsRead);
    const route = routeShape(String(r.route ?? ""));
    t.from.set(route, (t.from.get(route) ?? 0) + bytes);
    byTable.set(table, t);
  }

  return {
    totalBytes: [...routes.values()].reduce((sum, r) => sum + r.bytes, 0),
    byRoute: [...routes]
      .map(([route, r]) => ({ route, ...r }))
      .filter((r) => r.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, TOP),
    byTable: [...byTable]
      .map(([table, t]) => ({
        table,
        bytes: t.bytes,
        rows: t.rows,
        topRoute: [...t.from].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "",
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, TOP),
  };
}
