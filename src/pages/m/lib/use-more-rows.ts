// Long lists paint 40 rows and "Show more". Only the painting is paged: counts, totals,
// search and "select all" stay on the full array the caller holds.
import { useState } from "react";

export const PAGE_SIZE = 40;

/** `resetKey` names what is being looked at (chip / search / sort): a change starts again at 40. */
export function useMoreRows<T>(rows: readonly T[], resetKey: string) {
  const [count, setCount] = useState(PAGE_SIZE);
  const [lastKey, setLastKey] = useState(resetKey);
  if (resetKey !== lastKey) {
    setLastKey(resetKey);
    setCount(PAGE_SIZE);
  }
  return {
    shown: rows.slice(0, count),
    hidden: Math.max(0, rows.length - count),
    more: () => setCount((n) => n + PAGE_SIZE),
  };
}
