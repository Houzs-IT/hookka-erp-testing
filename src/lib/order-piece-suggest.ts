import type { SwapCandidates } from "./order-piece-types";

/** Each row gets the first free piece on its list (the server puts the latest delivery
 *  first), but only of an order delivered later: another one can still be picked by hand. */
export function suggestPairs(rows: SwapCandidates[]): Record<string, string> {
  const used = new Set<string>(), out: Record<string, string> = {};
  for (const { to, from } of rows) {
    const pick = to.reason ? undefined : from.find((f) => !f.reason && !used.has(f.jobCardId) && (!to.deliveryDate || !f.deliveryDate || f.deliveryDate > to.deliveryDate));
    if (pick) { used.add(pick.jobCardId); out[to.jobCardId] = pick.jobCardId; }
  }
  return out;
}
