import type { SwapCandidates } from "./order-piece-types";

/** Each row gets the first free piece on its list (the server puts the latest delivery first). */
export function suggestPairs(rows: SwapCandidates[]): Record<string, string> {
  const used = new Set<string>(), out: Record<string, string> = {};
  for (const { to, from } of rows) {
    const pick = to.reason ? undefined : from.find((f) => !f.reason && !used.has(f.jobCardId));
    if (pick) { used.add(pick.jobCardId); out[to.jobCardId] = pick.jobCardId; }
  }
  return out;
}
