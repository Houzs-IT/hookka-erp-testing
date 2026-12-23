// Raw-material stock for a month that has no stock take yet (owner 2026-12-07:
// 「如果当月还没有close 就不要显示」 opening stock; accumulated 「用第一种」).
//
// Under stock_take_only a month-end RM value is exactly the owner's count, 0
// when none is saved. A month not yet counted then read opening − 0: the whole
// last count was expensed in that month (Dec 2026: RM 108,932 of November's
// stock as December cost), and the FY accumulated window did the same.
//
// The rule now: a window's RM opening and closing come from the last COUNTED
// month at or before each end. A window with no counted month in it shows no
// opening and no closing at all — its raw-material cost is its purchases. Once
// the month is counted, both come back by themselves. WIP / FG are untouched.

/** Months with a raw-material count: any stock_take row of a real group, plus the opening seed month. */
export function countedRmMonths(
  stockTakeByGroupYm: ReadonlyMap<string, ReadonlyMap<string, number>>,
  seedYm: string | null | undefined,
): Set<string> {
  const out = new Set<string>();
  for (const [g, perYm] of stockTakeByGroupYm) {
    if (g === "WIP" || g === "FG") continue;
    for (const ym of perYm.keys()) out.add(ym);
  }
  if (seedYm) out.add(seedYm);
  return out;
}

/** The latest counted month at or before `ym` (YYYY-MM), or null. */
export function lastCountedAtOrBefore(counted: ReadonlySet<string>, ym: string | null): string | null {
  if (!ym) return null;
  let best: string | null = null;
  for (const m of counted) if (m <= ym && (best === null || m > best)) best = m;
  return best;
}

/**
 * Which month-end counts a window [prevKey+1 .. endKey] opens and closes on.
 * `blank`: no counted month inside the window — show neither (both 0).
 */
export function rmStockKeys(
  counted: ReadonlySet<string>,
  prevKey: string | null,
  endKey: string,
): { openKey: string | null; closeKey: string | null; blank: boolean } {
  const openKey = lastCountedAtOrBefore(counted, prevKey);
  const closeKey = lastCountedAtOrBefore(counted, endKey);
  const blank = !counted.has(endKey) && closeKey === openKey;
  return blank ? { openKey: null, closeKey: null, blank } : { openKey, closeKey, blank };
}
