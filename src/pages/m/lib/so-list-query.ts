// ---------------------------------------------------------------------------
// so-list-query.ts — the phone Sales list's chip, search, sheet filters and
// sort as the server's query (GET /api/sales-orders?page= and /stats, meanings
// in src/api/lib/so-list-filters.ts).
//
// null = one of them cannot be asked of the server, so the screen reads the
// full list and filters it in the browser as before. Those are: the sheet's
// text filters (Company SO, Customer SO, Customer PO, Customer, State,
// Reference), Qty and Items, and a sort other than newest, Expected DD, Order
// Date, Amount or Customer.
//
// Kept free of React / "@/" imports so the test can load it.
// ---------------------------------------------------------------------------
import { chipStatuses, type Filter } from "./so-filter-presets";

export const SERVER_SORTS: ReadonlySet<string> = new Set(["expectedDD", "orderDate", "amount", "customer"]);

export type SoListQuery = {
  /** Query of the paged list: chip, search, filters and sort. */
  list: string;
  /** Query of /stats: the same without the chip, which the counts are split by. */
  counts: string;
};

const DATE_PARAMS: Record<string, [string, string]> = {
  expectedDD: ["expFrom", "expTo"],
  orderDate: ["from", "to"],
};

export function soListQuery(
  chip: string,
  filters: Record<string, Filter>,
  search: string,
  sort: { key: string; dir: "asc" | "desc" } | null,
): SoListQuery | null {
  const counts = new URLSearchParams();
  if (search.trim()) counts.set("search", search.trim());
  const statuses = chipStatuses(chip);

  for (const [key, f] of Object.entries(filters)) {
    if (f.type === "enum") {
      if (f.selected.length === 0) continue;
      // With a chip as well both apply; the screen never sets the two together.
      if (key !== "status" || statuses) return null;
      counts.set("statusIs", f.selected.join(","));
    } else if (f.type === "date") {
      if (!f.from && !f.to) continue;
      const names = DATE_PARAMS[key];
      if (!names) return null;
      // An order with no date is under no date filter; `to` alone would let a blank order date through.
      const from = f.from || (key === "orderDate" ? "0000-01-01" : "");
      if (from) counts.set(names[0], from);
      if (f.to) counts.set(names[1], f.to);
    } else if (f.type === "number") {
      if (f.a == null) continue;
      if (key !== "amount") return null;
      const b = f.op === "between" ? f.b : null;
      if (f.op === "between" && b == null) continue;
      let min: number | null = null;
      let max: number | null = null;
      if (f.op === "eq") [min, max] = [f.a, f.a];
      else if (f.op === "gt") min = Math.floor(f.a) + 1;
      else if (f.op === "gte") min = Math.ceil(f.a);
      else if (f.op === "lt") max = Math.ceil(f.a) - 1;
      else if (f.op === "lte") max = Math.floor(f.a);
      else [min, max] = [Math.ceil(Math.min(f.a, b!)), Math.floor(Math.max(f.a, b!))];
      if (min != null) counts.set("minSen", String(min));
      if (max != null) counts.set("maxSen", String(max));
    } else if (f.contains.trim()) {
      return null;
    }
  }

  if (sort && !SERVER_SORTS.has(sort.key)) return null;
  const list = new URLSearchParams(counts);
  if (statuses) list.set("statusIs", statuses.join(","));
  if (sort) list.set("sort", `${sort.key}:${sort.dir}`);
  return { list: list.toString(), counts: counts.toString() };
}

/** The pages under page 1. `run` changes whenever they are thrown away (another question, or an edit). */
export type LaterPages<R> = { url: string; run: symbol; rows: R[]; pages: number; total: number; failed: boolean; busy: boolean };

export const freshPages = <R>(url: string): LaterPages<R> => ({ url, run: Symbol(), rows: [], pages: 1, total: 0, failed: false, busy: false });

/**
 * `held` with the answer for page `page` added; null = it failed. An answer asked for by an earlier
 * run is dropped: added to a list started again, it would leave out the pages before it.
 */
export function withPage<R>(held: LaterPages<R>, run: symbol, page: number, answer: { rows: R[]; total: number } | null): LaterPages<R> {
  if (held.run !== run || page !== held.pages + 1) return held;
  if (!answer) return { ...held, busy: false, failed: true };
  return { ...held, busy: false, pages: page, total: answer.total, rows: [...held.rows, ...answer.rows] };
}

export type SoStats = {
  total?: number;
  byStatus?: Record<string, number>;
  revenueByStatus?: Record<string, number>;
  csRevenueSen?: number;
};

/** Chip counts and the summary figures from /stats: the desktop cards' own numbers. */
export function soStatsFigures(stats: SoStats, chip: string, chipKeys: readonly string[]) {
  const byStatus = stats.byStatus ?? {};
  const sum = (of: Record<string, number>, statuses: readonly string[]) =>
    statuses.reduce((n, s) => n + (Number(of[s]) || 0), 0);
  const counts: Record<string, number> = {};
  for (const k of chipKeys) counts[k] = sum(byStatus, chipStatuses(k) ?? []);
  counts.all = stats.total ?? 0;
  const statuses = chipStatuses(chip);
  return {
    counts,
    count: statuses ? sum(byStatus, statuses) : counts.all,
    // "All" is Confirmed Sales (csRevenueSen, BUG-2026-12-01-646); a chip is exactly its own orders.
    rev: statuses ? sum(stats.revenueByStatus ?? {}, statuses) : stats.csRevenueSen ?? 0,
  };
}
