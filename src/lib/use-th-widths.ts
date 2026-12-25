import { useState } from "react";

/** Column widths for a plain table: drag the right edge, arrow keys, or double-click to fit. */
export function useThWidths(initial: number[]) {
  const [widths, setWidths] = useState(initial);
  const set = (i: number, w: number) => setWidths((p) => p.map((x, k) => (k === i ? Math.max(36, Math.round(w)) : x)));
  return { widths, set, total: widths.reduce((a, b) => a + b, 0) };
}
