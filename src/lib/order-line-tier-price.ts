// ---------------------------------------------------------------------------
// order-line-tier-price — the screen-side twin of the server's line pricer
// (src/api/lib/line-pricer.ts). Line editors (sales + consignment, create +
// edit) use it to SHOW the base price the save will bill: the fabric tier
// picks the (height, tier) seat cell or the bedframe Price 1/2/3, from the
// customer's own price list first and the master product as the fallback.
// Pure; BUG-2026-11-30-644/648.
// ---------------------------------------------------------------------------
import {
  bedframeTierPriceSen,
  fabricTierForCategory,
  matchSeatTierSen,
  type FabricTierFields,
  type TierSeatPrice,
} from "./so-base-price";

type PriceSource = {
  basePriceSen?: number | null;
  price1Sen?: number | null;
  seatHeightPrices?: TierSeatPrice[] | null;
};

export function tieredLineBasePriceSen(i: {
  category: string | null | undefined;
  fabric: FabricTierFields | null | undefined;
  seatHeight: string | null | undefined;
  /** Customer's own (assigned) price row, if any. */
  customer: PriceSource | null | undefined;
  /** Master product. Never its cost price. */
  master: PriceSource | null | undefined;
}): number | null {
  const cat = String(i.category ?? "").toUpperCase();
  const tier = fabricTierForCategory(i.fabric, cat);
  const cp = i.customer ?? null;
  const m = i.master ?? null;
  if (cat === "SOFA") {
    const seats =
      cp?.seatHeightPrices && cp.seatHeightPrices.length > 0
        ? cp.seatHeightPrices
        : (m?.seatHeightPrices ?? null);
    const cell = matchSeatTierSen(seats, i.seatHeight, tier);
    if (cell != null) return cell;
    return (cp?.basePriceSen || m?.basePriceSen || 0) || null;
  }
  const p2 = cp?.basePriceSen || m?.basePriceSen || null;
  if (cat === "BEDFRAME") {
    return bedframeTierPriceSen(tier, p2, cp?.price1Sen ?? m?.price1Sen ?? null);
  }
  return p2;
}
