import { useEffect, useRef } from "react";

/** A chip row opens with its selected chip fully in view. Moves the row only, never the page.
 *  `counted` turns true when the counts arrive and widen the chips. */
export function useShowSelectedChip(selected: string, counted: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = ref.current;
    const chip = row?.querySelector('[aria-pressed="true"]');
    if (!row || !chip) return;
    const r = row.getBoundingClientRect();
    const c = chip.getBoundingClientRect();
    if (c.right > r.right) row.scrollLeft += c.right - r.right + 18;
    else if (c.left < r.left) row.scrollLeft -= r.left - c.left + 18;
  }, [selected, counted]);
  return ref;
}
