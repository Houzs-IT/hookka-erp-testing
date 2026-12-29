// ---------------------------------------------------------------------------
// line-pricer — server-side, tier-aware base price for a Sales Order or
// Consignment Order line (BUG-2026-11-30-640/641/642/644).
//
// One resolver for all four write paths (SO POST/PUT, CO POST/PUT) so they
// cannot drift apart again:
//   * the customer price as of the ORDER date (resolveCustomerPriceAsOf —
//     effective-dated customer row merged over the effective-dated master,
//     NULL columns inherit), with hasCustomerOverride telling a real customer
//     price apart from the inherited master;
//   * the fabric's price tier read from fabric_trackings — data the server
//     owns, never a tier the client asserts — with the same rule the create
//     page uses (fabricTierForCategory);
//   * the precedence in resolveTieredSoBasePriceSen (pure + unit-tested).
//
// Lookups are memoised per request: customerId + asOf are constant for one
// order, so a multi-line order costs one read per distinct product / fabric.
// Never throws — a failed lookup degrades to the master products row, then
// to the incoming price.
// ---------------------------------------------------------------------------
import { resolveCustomerPriceAsOf } from "../routes/customer-products";
import {
  fabricTierForCategory,
  resolveTieredSoBasePriceSen,
  type FabricTierFields,
  type PriceTier,
  type ResolvedPriceSet,
  type TierSeatPrice,
} from "../../lib/so-base-price";
import { todayYmdMY } from "../../lib/utils";

type CustomerPrice = ResolvedPriceSet & { hasCustomerOverride: boolean };

export type LinePriceRequest = {
  productId: string | null | undefined;
  category: string | null | undefined;
  fabricCode: string | null | undefined;
  seatHeight: string | null | undefined;
  /** The line's incoming price; pass 0 to force a re-derive (SOFA on edit). */
  incomingSen: number;
  /**
   * The price the person saw on the line, kept only when the lists have none for
   * it (a sofa on edit is re-derived, so its own price is not in incomingSen).
   */
  shownSen?: number;
};

export type LinePricer = {
  /** Tier-aware base price in sen. */
  price: (req: LinePriceRequest) => Promise<number>;
  /** The fabric's tier for this category (exposed for tests / callers). */
  tierOf: (fabricCode: string | null | undefined, category: string | null | undefined) => Promise<PriceTier>;
};

/**
 * BUG-2026-11-30-648: several line editors seeded a line's SELLING price from
 * the product's COST price when no selling price existed. Since a typed price
 * now beats the master price (BUG-2026-11-30-647), such a cost-seeded value
 * would be billed. An incoming price equal to the product's cost price is
 * therefore treated as "nothing supplied" — selling never falls back to cost.
 */
export function sellingIncomingSen(incomingSen: number, costPriceSen: number | null): number {
  const inc = Number(incomingSen) || 0;
  if (inc > 0 && costPriceSen != null && costPriceSen > 0 && inc === costPriceSen) return 0;
  return inc;
}

function parseSeats(raw: unknown): TierSeatPrice[] {
  if (Array.isArray(raw)) return raw as TierSeatPrice[];
  if (typeof raw === "string" && raw) {
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? (v as TierSeatPrice[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function createLinePricer(
  db: D1Database,
  customerId: string | null | undefined,
  asOf: string,
): LinePricer {
  const cpCache = new Map<string, Promise<CustomerPrice | null>>();
  const masterCache = new Map<
    string,
    Promise<(ResolvedPriceSet & { costPriceSen: number | null }) | null>
  >();
  const fabricCache = new Map<string, Promise<FabricTierFields | null>>();

  const customerPrice = (productId: string): Promise<CustomerPrice | null> => {
    if (!customerId) return Promise.resolve(null);
    let p = cpCache.get(productId);
    if (!p) {
      p = resolveCustomerPriceAsOf(db, productId, customerId, asOf)
        .then((r) =>
          r
            ? {
                // "Has own price", not merely "assigned": an assigned SKU with
                // all-NULL columns inherits master, so a typed price still
                // wins there (owner 2026-11-30, BUG-2026-11-30-647).
                hasCustomerOverride: r.hasOwnPrice === true,
                basePriceSen: r.basePriceSen ?? null,
                price1Sen: r.price1Sen ?? null,
                seatHeightPrices: parseSeats(r.seatHeightPrices),
              }
            : null,
        )
        .catch(() => null);
      cpCache.set(productId, p);
    }
    return p;
  };

  const masterPrice = (
    productId: string,
  ): Promise<(ResolvedPriceSet & { costPriceSen: number | null }) | null> => {
    let p = masterCache.get(productId);
    if (!p) {
      // SELECT * — the d1-compat adapter doesn't translate explicit camelCase
      // projections (BUG-2026-06-10-001). Dual-keyed reads below.
      p = db
        .prepare("SELECT * FROM products WHERE id = ?")
        .bind(productId)
        .first<Record<string, unknown>>()
        .then((r) =>
          r
            ? {
                basePriceSen: Number(r.basePriceSen ?? r.base_price_sen) || null,
                price1Sen: Number(r.price1Sen ?? r.price1_sen) || null,
                seatHeightPrices: parseSeats(r.seatHeightPrices ?? r.seat_height_prices),
                costPriceSen: Number(r.costPriceSen ?? r.cost_price_sen) || null,
              }
            : null,
        )
        .catch(() => null);
      masterCache.set(productId, p);
    }
    return p;
  };

  const fabricRow = (fabricCode: string): Promise<FabricTierFields | null> => {
    let p = fabricCache.get(fabricCode);
    if (!p) {
      p = db
        .prepare("SELECT * FROM fabric_trackings WHERE fabricCode = ? LIMIT 1")
        .bind(fabricCode)
        .first<FabricTierFields>()
        .then((r) => r ?? null)
        .catch(() => null);
      fabricCache.set(fabricCode, p);
    }
    return p;
  };

  const tierOf: LinePricer["tierOf"] = async (fabricCode, category) => {
    const code = String(fabricCode ?? "").trim();
    if (!code) return "PRICE_2";
    return fabricTierForCategory(await fabricRow(code), category);
  };

  // Nothing in force on the order date. Two lists do hold a price then: a product
  // priced for the first time AFTER that date, and a product with one price for
  // every size (its only cell is called DEFAULT). Such lines were saved at RM 0.
  const lastResort = async (req: LinePriceRequest, productId: string, tier: PriceTier): Promise<number> => {
    const first = (sql: string, ...binds: unknown[]) =>
      db.prepare(sql).bind(...binds).first<Record<string, unknown>>().catch(() => null);
    const priced = "effectiveFrom <= ? AND (COALESCE(basePriceSen, 0) > 0 OR LENGTH(COALESCE(seatHeightPrices, '')) > 2) ORDER BY effectiveFrom, created_at LIMIT 1";
    const today = todayYmdMY();
    const [ownNow, own, master] = await Promise.all([
      customerPrice(productId),
      customerId
        ? first(
            `SELECT * FROM customer_product_prices
              WHERE customerProductId IN (SELECT id FROM customer_products WHERE productId = ? AND customerId = ?) AND ${priced}`,
            productId,
            customerId,
            today,
          )
        : null,
      first(`SELECT * FROM product_prices WHERE productId = ? AND ${priced}`, productId, today),
    ]);
    const set = (r: Record<string, unknown> | null): ResolvedPriceSet | null =>
      r && {
        basePriceSen: Number(r.basePriceSen ?? r.base_price_sen) || null,
        price1Sen: Number(r.price1Sen ?? r.price1_sen) || null,
        seatHeightPrices: parseSeats(r.seatHeightPrices ?? r.seat_height_prices),
      };
    for (const s of [ownNow, set(own), set(master), await masterPrice(productId)]) {
      if (!s) continue;
      const cells = s.seatHeightPrices ?? [];
      const oneForAll = cells.length > 0 && cells.every((x) => /^default$/i.test(String(x.height)));
      const sen = resolveTieredSoBasePriceSen({
        category: req.category,
        tier,
        seatHeight: oneForAll ? cells[0].height : req.seatHeight,
        incomingSen: 0,
        customer: null,
        master: s,
      });
      if (sen > 0) return sen;
    }
    return 0;
  };

  const price: LinePricer["price"] = async (req) => {
    const incoming = Number(req.incomingSen) || 0;
    const productId = String(req.productId ?? "");
    if (!productId) return incoming;
    const [cp, tier, master] = await Promise.all([
      customerPrice(productId),
      tierOf(req.fabricCode, req.category),
      masterPrice(productId),
    ]);
    const resolve = (incomingSen: number) =>
      resolveTieredSoBasePriceSen({
        category: req.category,
        tier,
        seatHeight: req.seatHeight,
        incomingSen,
        customer: cp,
        // The products row is the fallback only when no customer lookup ran;
        // otherwise cp already carries the effective-dated master.
        master: cp ? null : master,
      });
    // A cost-equal incoming price is ignored only when a real selling price
    // (customer / master) exists to replace it — otherwise a product priced
    // only by cost, sold at cost on purpose, would silently bill RM 0.
    const cost = master?.costPriceSen ?? null;
    const shown = Number(req.shownSen) || 0;
    return (
      resolve(sellingIncomingSen(incoming, cost)) ||
      sellingIncomingSen(shown, cost) ||
      (await lastResort(req, productId, tier)) ||
      resolve(incoming) ||
      shown
    );
  };

  return { price, tierOf };
}
