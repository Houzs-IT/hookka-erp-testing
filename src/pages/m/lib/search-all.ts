// The phone's "Search All": which lists it loads and how one query matches them.
import { cachedFetchJsonResult, peekCache } from "@/lib/cached-fetch";
import { MODULE_CONFIGS } from "../config/modules";
import type { DataSource, ModuleConfig, RawRow, RowVM } from "../config/types";

export type Hit = {
  key: string;
  moduleTitle: string;
  path: string | null;
  vm: RowVM;
};

export type Group = { moduleTitle: string; results: Hit[] };

/** Every list body this sheet has received, by URL (null = it failed). */
export type SearchLists = ReadonlyMap<string, unknown>;

// Max hits shown per module source (keeps the sheet scannable).
const PER_SOURCE = 6;

// A source with no columns is a panel (the Employees overview, over the 6 MB
// dashboard feed) with no rows to find, so it is not downloaded.
export const SEARCH_URLS: string[] = Array.from(
  new Set(
    MODULE_CONFIGS.flatMap((c) => c.sources)
      .filter((s) => s.columns.length > 0)
      .map((s) => s.url),
  ),
);

export function loadSearchLists(
  onList: (url: string, data: unknown, ok: boolean) => void,
): void {
  for (const url of SEARCH_URLS) {
    void cachedFetchJsonResult(url).then((r) => {
      // 403: this role cannot read the list, so it holds nothing for them.
      // Any other failure keeps the saved copy searchable but is reported.
      const refused = !r.ok && r.status === 403;
      onList(url, r.ok ? r.data : (r.data ?? (refused ? [] : null)), r.ok || refused);
    });
  }
}

/** Rows of one source: what this sheet received, else the saved copy while the
 * request is still running. The read cache alone cannot hold them: the lists
 * overflow localStorage and its memory fallback keeps 9 (BUG-2026-12-24-894). */
function rowsOf(src: DataSource, lists: SearchLists): RawRow[] {
  const cached = lists.get(src.url) ?? peekCache<unknown>(src.url);
  if (cached == null) return [];
  try {
    const rows = src.select(cached);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** The searchable haystack for one row = its declared text columns (the
 * module's real "search matches"). Cheap: just the column getters. */
function matchesQuery(src: DataSource, row: RawRow, ql: string): boolean {
  for (const col of src.columns) {
    if (col.type !== "text") continue;
    try {
      const v = col.value(row);
      if (typeof v === "string" && v.toLowerCase().includes(ql)) return true;
    } catch {
      /* skip a bad column getter */
    }
  }
  return false;
}

export function searchModule(
  cfg: ModuleConfig,
  ql: string,
  lists: SearchLists,
): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  for (const src of cfg.sources) {
    let count = 0;
    for (const row of rowsOf(src, lists)) {
      if (count >= PER_SOURCE) break;
      // Match first: toVM on every row of every list froze the phone.
      if (!matchesQuery(src, row, ql)) continue;
      let vm: RowVM;
      try {
        vm = src.toVM(row);
      } catch {
        continue;
      }
      const path = cfg.detailPath?.(vm, row) ?? `/m/${cfg.slug}`;
      const dedupe = `${cfg.slug}:${vm.id}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push({ key: dedupe, moduleTitle: cfg.title, path, vm });
      count++;
    }
  }
  return out;
}

export function searchAll(ql: string, lists: SearchLists): Group[] {
  const out: Group[] = [];
  for (const cfg of MODULE_CONFIGS) {
    const results = searchModule(cfg, ql, lists);
    if (results.length > 0) out.push({ moduleTitle: cfg.title, results });
  }
  return out;
}
