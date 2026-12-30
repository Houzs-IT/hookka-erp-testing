// The payment voucher and official receipt lists past the newest 500
// (src/api/lib/voucher-lists.ts): "Show older", the search box and the status
// chips ask the server once the list is cut. Until then nothing else is read.
import { useMemo } from "react";
import { cachedFetchJsonResult, useCachedJson, type CachedFetchResult } from "@/lib/cached-fetch";
import { unionById, withParam } from "./older-rows";
import { useOlderList, type ListReply } from "./use-older-list";

const PV_ROOT = "/api/accounting/payment-vouchers";
const OR_ROOT = "/api/accounting/official-receipts";
export const PV_LIST = `${PV_ROOT}?paged=1`;
export const OR_LIST = `${OR_ROOT}?paged=1`;
/** The numbers of all AP vouchers come with the vouchers' counts. */
export const PV_COUNTS = `${PV_ROOT}/counts`;
const OR_COUNTS = `${OR_ROOT}/counts`;

export type DocCounts = { all: number; byStatus: Record<string, number>; apNos?: string[] };
const NONE: never[] = [];

/**
 * `first` is the reply of `url` the page already holds. `status`: the chip that
 * is on. `openId`: a document that must be among the rows (its popup or page is
 * open), read by itself when no loaded page has it.
 */
export function usePagedDocs<T extends { id: string }>(
  url: typeof PV_LIST | typeof OR_LIST,
  first: ListReply<T> | null,
  { status = null, search = "", openId = null }: { status?: string | null; search?: string; openId?: string | null } = {},
) {
  const cut = !!first?.nextCursor;
  const statusUrl = cut && status ? withParam(url, "status", status) : null;
  const byStatus = useCachedJson<ListReply<T>>(statusUrl);
  const list = useOlderList<T>(statusUrl ?? url, statusUrl ? byStatus.data : first, search);
  const newest = first?.data ?? NONE;
  const held = useMemo(() => (statusUrl ? unionById(list.rows, newest) : list.rows), [statusUrl, list.rows, newest]);
  const openUrl = cut && openId && !held.some((r) => r.id === openId) ? withParam(url, "id", openId) : null;
  const one = useCachedJson<ListReply<T>>(openUrl);
  const rows = useMemo(() => unionById(held, one.data?.data ?? NONE), [held, one.data]);
  const counts = useCachedJson<{ data?: DocCounts }>(cut ? (url === PV_LIST ? PV_COUNTS : OR_COUNTS) : null);
  return {
    ...list,
    /** Newest first; the search and the grid's own filters still apply. */
    rows,
    /** The list is longer than what the page first reads. */
    cut,
    searchFailed: list.searchFailed || (statusUrl !== null && !byStatus.data && !byStatus.loading && !!byStatus.error),
    /** Figures over every document; null while the list is whole (count the rows) or not read yet. */
    counts: counts.data?.data ?? null,
    countsLoading: cut && !counts.data && counts.loading,
    /** `openId` is still being read. */
    opening: openUrl !== null && !one.data && one.loading,
    /** Every page, for an export. Throws when one cannot be read. */
    readAll: () => readAllPages<T>(statusUrl ?? url),
  };
}

async function readAllPages<T>(url: string): Promise<T[]> {
  const all: T[] = [];
  let next: string | null = null;
  do {
    const page: CachedFetchResult<ListReply<T>> = await cachedFetchJsonResult<ListReply<T>>(next ? withParam(url, "before", next) : url);
    if (!page.ok || !page.data.data || page.data.success === false) throw new Error("Could not read every record");
    all.push(...page.data.data);
    next = page.data.nextCursor ?? null;
  } while (next);
  return all;
}
