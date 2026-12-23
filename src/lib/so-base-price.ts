// ---------------------------------------------------------------------------
// so-base-price — the precedence for a sales-order line's base price.
//
// Owner ruling (2026-08): the CUSTOMER-specific price is authoritative. It was
// previously consulted only when the client sent base=0, so any path that sent
// a non-zero price (a frontend branch pre-filling the product default, the
// scan-PO path) silently billed the product/maintenance price instead of the
// customer's. This is the single precedence every create path now goes through.
//
//   1. customer price (seat-height first, then flat customer base) — wins over
//      everything when present
//   2. else the incoming/manual price, if one was supplied (> 0)
//   3. else the product default (seat-height first, then flat product base)
//
// Pure + tested so the precedence can't silently regress on a money field.
// ---------------------------------------------------------------------------

import { bedframePrice3Sen } from "./utils";

export type BasePriceInputs = {
  /** What the request sent for this line (0 = nothing supplied). */
  incomingSen: number;
  /** Customer seat-height price for this line's seat height, if set. */
  customerSeatSen: number | null;
  /** Flat customer base price, if a customer-specific price exists. */
  customerBaseSen: number | null;
  /** Product-default seat-height price for this line's seat height, if any. */
  productSeatSen: number | null;
  /** Flat product-default base price. */
  productBaseSen: number | null;
};

/** Resolve the line's base price in sen per the owner's precedence. */
export function resolveSoBasePriceSen(i: BasePriceInputs): number {
  const customer =
    (i.customerSeatSen != null && i.customerSeatSen > 0 ? i.customerSeatSen : null) ??
    (i.customerBaseSen != null && i.customerBaseSen > 0 ? i.customerBaseSen : null);
  if (customer != null) return customer; // customer price wins

  const incoming = Number(i.incomingSen) || 0;
  if (incoming > 0) return incoming; // manual / UI-supplied price

  // Product default (seat-height first).
  if (i.productSeatSen != null && i.productSeatSen > 0) return i.productSeatSen;
  return Number(i.productBaseSen) || 0;
}

// ---------------------------------------------------------------------------
// Fabric price tier (BUG-2026-11-30-640/641/644).
//
// A line's selling price depends on the fabric's price tier: the sofa price
// matrix has one cell per (seat height, tier), and a bedframe has Price 1
// (price1Sen), Price 2 (basePriceSen) and Price 3 (= Price 2 × 1.10, see
// bedframePrice3Sen). The create page always picked the right cell, but the
// SERVER — whose customer price is authoritative and overwrites the page's —
// matched the first seat cell for the height regardless of tier and billed
// every bedframe at Price 2. These helpers are the one tier rule, used by the
// SO and CO write paths (server) and the create/edit screens (client).
// ---------------------------------------------------------------------------
export type PriceTier = "PRICE_1" | "PRICE_2" | "PRICE_3";

export type TierSeatPrice = {
  height: string;
  priceSen: number;
  /** Matrix tier; an entry without one is a legacy Price 2 cell. */
  tier?: string | null;
};

/** fabric_trackings tier columns, camel or snake keyed (dual-keyed read). */
export type FabricTierFields = {
  sofaPriceTier?: string | null;
  bedframePriceTier?: string | null;
  priceTier?: string | null;
  sofa_price_tier?: string | null;
  bedframe_price_tier?: string | null;
  price_tier?: string | null;
};

export function normalizePriceTier(v: unknown): PriceTier | null {
  return v === "PRICE_1" || v === "PRICE_2" || v === "PRICE_3" ? v : null;
}

/**
 * The tier a line prices at, from its fabric's fabric_trackings row — the
 * SAME rule as the create page (resolveSofaTierPrice / selectFabric) and
 * effectiveTierForCategory: BEDFRAME → bedframePriceTier, everything else →
 * sofaPriceTier, then the legacy priceTier, then PRICE_2. An untracked fabric
 * (no row) prices at PRICE_2.
 */
export function fabricTierForCategory(
  fabric: FabricTierFields | null | undefined,
  category: string | null | undefined,
): PriceTier {
  if (!fabric) return "PRICE_2";
  const legacy = normalizePriceTier(fabric.priceTier ?? fabric.price_tier);
  if (String(category ?? "").toUpperCase() === "BEDFRAME") {
    return (
      normalizePriceTier(fabric.bedframePriceTier ?? fabric.bedframe_price_tier) ??
      legacy ??
      "PRICE_2"
    );
  }
  return (
    normalizePriceTier(fabric.sofaPriceTier ?? fabric.sofa_price_tier) ?? legacy ?? "PRICE_2"
  );
}

const sameHeight = (cell: string, seatHeight: string): boolean =>
  cell === seatHeight || cell === `${seatHeight}"` || `${cell}"` === seatHeight;

/**
 * The seat-height price for (height, tier). An entry with no tier counts as
 * PRICE_2. When no cell carries the tier, fall back to the first cell for the
 * height (a PRICE_3 fabric on a SKU priced only at PRICE_2 shows the closest
 * price rather than zero) — exactly the create page's fallback.
 */
export function matchSeatTierSen(
  list: TierSeatPrice[] | null | undefined,
  seatHeight: string | null | undefined,
  tier: PriceTier,
): number | null {
  if (!list || list.length === 0 || !seatHeight) return null;
  const valid = list.filter(
    (p) => p && typeof p.height === "string" && Number(p.priceSen) > 0,
  );
  const exact = valid.find(
    (p) => sameHeight(p.height, seatHeight) && (normalizePriceTier(p.tier) ?? "PRICE_2") === tier,
  );
  if (exact) return Number(exact.priceSen);
  const flat = valid.find((p) => sameHeight(p.height, seatHeight));
  return flat ? Number(flat.priceSen) : null;
}

/**
 * Bedframe Price 3 billing — owner decision 2026-11-30: CHARGE it. A PRICE_3
 * fabric bedframe bills bedframePrice3Sen(Price 2), matching the customer
 * quotation. This constant is the single switch point; flipping it back to
 * false bills PRICE_3 fabrics at Price 2 everywhere (server + screens).
 */
export const BILL_BEDFRAME_PRICE_3 = true;

/**
 * A bedframe's base for its fabric tier, from one price set (customer-merged
 * or master): PRICE_1 → price1Sen, falling back to Price 2 when there is no
 * Price 1 (the create page's fallback); PRICE_2 → basePriceSen; PRICE_3 →
 * Price 2 × 1.10 (BILL_BEDFRAME_PRICE_3). null = no price in this set.
 */
export function bedframeTierPriceSen(
  tier: PriceTier,
  price2Sen: number | null | undefined,
  price1Sen: number | null | undefined,
): number | null {
  const p2 = price2Sen != null && Number(price2Sen) > 0 ? Number(price2Sen) : null;
  if (tier === "PRICE_1") {
    return price1Sen != null && Number(price1Sen) > 0 ? Number(price1Sen) : p2;
  }
  if (tier === "PRICE_3" && BILL_BEDFRAME_PRICE_3) return bedframePrice3Sen(p2);
  return p2;
}

/** A resolved price set — the shape resolveCustomerPriceAsOf returns. */
export type ResolvedPriceSet = {
  basePriceSen: number | null;
  price1Sen: number | null;
  seatHeightPrices: TierSeatPrice[] | null;
};

export type TieredLineInputs = {
  category: string | null | undefined;
  tier: PriceTier;
  seatHeight: string | null | undefined;
  /** What the line arrived with (0 = nothing typed / supplied). */
  incomingSen: number;
  /**
   * resolveCustomerPriceAsOf's result: the customer's prices merged over the
   * effective-dated master (NULL = inherit). hasCustomerOverride says whether
   * the customer has its OWN row for the product; without one the set is just
   * the master price and must NOT be treated as a customer price.
   */
  customer: (ResolvedPriceSet & { hasCustomerOverride: boolean }) | null;
  /** Master fallback when no customer lookup ran (products row). */
  master: ResolvedPriceSet | null;
};

/**
 * The full tier-aware base price for one SO/CO line:
 *   1. the customer's own price for (height, tier) / tier base — authoritative
 *   2. else a non-zero incoming (operator-typed / scanned) price — owner
 *      decision 2026-11-30: it beats the master price when the customer has
 *      no own price for the product
 *   3. else the master price for (height, tier) / tier base
 */
export function resolveTieredSoBasePriceSen(i: TieredLineInputs): number {
  const isBedframe = String(i.category ?? "").toUpperCase() === "BEDFRAME";
  const tierBase = (s: ResolvedPriceSet): number | null =>
    isBedframe
      ? bedframeTierPriceSen(i.tier, s.basePriceSen, s.price1Sen)
      : s.basePriceSen != null && s.basePriceSen > 0
        ? s.basePriceSen
        : null;
  const own = i.customer && i.customer.hasCustomerOverride ? i.customer : null;
  const masterSet: ResolvedPriceSet | null =
    i.customer && !i.customer.hasCustomerOverride ? i.customer : i.master;
  return resolveSoBasePriceSen({
    incomingSen: i.incomingSen,
    customerSeatSen: own ? matchSeatTierSen(own.seatHeightPrices, i.seatHeight, i.tier) : null,
    customerBaseSen: own ? tierBase(own) : null,
    productSeatSen: masterSet
      ? matchSeatTierSen(masterSet.seatHeightPrices, i.seatHeight, i.tier)
      : null,
    productBaseSen: masterSet ? (tierBase(masterSet) ?? 0) : 0,
  });
}
