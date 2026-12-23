// Fabric price tier on SO / CO lines (src/lib/so-base-price.ts) —
// BUG-2026-11-30-640 (server ignored tier), -644 (bedframe Price 3 charged),
// -647 (typed price beats master when the customer has no own price).
//
// The create page always priced the (height, tier) cell / bedframe Price 1,
// but the server — whose customer price is authoritative — picked the first
// seat cell for the height and billed every bedframe at Price 2, overwriting
// the page's tier price on save.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const m = await import(pathToFileURL(resolve(process.cwd(), "src/lib/so-base-price.ts")).href);
const lp = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/line-pricer.ts")).href);

const SEATS = [
  { height: "28", priceSen: 100000, tier: "PRICE_1" },
  { height: "28", priceSen: 110000, tier: "PRICE_2" },
  { height: "28", priceSen: 125000, tier: "PRICE_3" },
  { height: "30", priceSen: 120000 }, // legacy cell, no tier = PRICE_2
];

test("fabric tier: bedframe column for BEDFRAME, sofa column otherwise, legacy, then PRICE_2", () => {
  const f = { sofaPriceTier: "PRICE_3", bedframePriceTier: "PRICE_1", priceTier: "PRICE_2" };
  assert.equal(m.fabricTierForCategory(f, "BEDFRAME"), "PRICE_1");
  assert.equal(m.fabricTierForCategory(f, "SOFA"), "PRICE_3");
  assert.equal(m.fabricTierForCategory(f, "ACCESSORY"), "PRICE_3");
  assert.equal(m.fabricTierForCategory({ priceTier: "PRICE_1" }, "SOFA"), "PRICE_1");
  assert.equal(m.fabricTierForCategory(null, "SOFA"), "PRICE_2");
  assert.equal(m.fabricTierForCategory({ sofaPriceTier: "junk" }, "SOFA"), "PRICE_2");
  // snake_case row (dual-keyed read)
  assert.equal(m.fabricTierForCategory({ bedframe_price_tier: "PRICE_3" }, "BEDFRAME"), "PRICE_3");
});

test("seat match is (height, tier) — not the first cell for the height (the exact bug)", () => {
  assert.equal(m.matchSeatTierSen(SEATS, "28", "PRICE_1"), 100000);
  assert.equal(m.matchSeatTierSen(SEATS, "28", "PRICE_2"), 110000);
  assert.equal(m.matchSeatTierSen(SEATS, "28", "PRICE_3"), 125000);
  assert.equal(m.matchSeatTierSen(SEATS, '28"', "PRICE_3"), 125000);
});

test("untiered cell is PRICE_2; missing tier falls back to the height's first cell", () => {
  assert.equal(m.matchSeatTierSen(SEATS, "30", "PRICE_2"), 120000);
  assert.equal(m.matchSeatTierSen(SEATS, "30", "PRICE_1"), 120000);
  assert.equal(m.matchSeatTierSen(SEATS, "35", "PRICE_1"), null);
  assert.equal(m.matchSeatTierSen([], "28", "PRICE_1"), null);
});

test("bedframe tier price: P1 → price1 (else P2), P2 → base, P3 → base × 1.10", () => {
  assert.equal(m.bedframeTierPriceSen("PRICE_1", 71000, 65000), 65000);
  assert.equal(m.bedframeTierPriceSen("PRICE_1", 71000, null), 71000);
  assert.equal(m.bedframeTierPriceSen("PRICE_2", 71000, 65000), 71000);
  assert.equal(m.BILL_BEDFRAME_PRICE_3, true);
  assert.equal(m.bedframeTierPriceSen("PRICE_3", 71000, 65000), 78100);
  assert.equal(m.bedframeTierPriceSen("PRICE_3", null, 65000), null);
});

const own = (o) => ({ hasCustomerOverride: true, basePriceSen: null, price1Sen: null, seatHeightPrices: [], ...o });
const inherited = (o) => ({ ...own(o), hasCustomerOverride: false });
const L = (o) => ({ category: "SOFA", tier: "PRICE_2", seatHeight: "", incomingSen: 0, customer: null, master: null, ...o });

test("sofa: customer's own (height, tier) cell wins over the page's price", () => {
  const r = m.resolveTieredSoBasePriceSen(L({
    tier: "PRICE_1", seatHeight: "28", incomingSen: 100000,
    customer: own({ basePriceSen: 90000, seatHeightPrices: [
      { height: "28", priceSen: 95000, tier: "PRICE_1" },
      { height: "28", priceSen: 99000, tier: "PRICE_2" },
    ] }),
  }));
  assert.equal(r, 95000);
  // Order matters to the old first-cell match: a P2-first list billed 99000.
  const r2 = m.resolveTieredSoBasePriceSen(L({
    tier: "PRICE_1", seatHeight: "28",
    customer: own({ seatHeightPrices: [
      { height: "28", priceSen: 99000, tier: "PRICE_2" },
      { height: "28", priceSen: 95000, tier: "PRICE_1" },
    ] }),
  }));
  assert.equal(r2, 95000);
});

test("bedframe: customer P1 / inherited master P1 / P3 = customer P2 × 1.10", () => {
  // own P1 price
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", tier: "PRICE_1", incomingSen: 71000,
    customer: own({ basePriceSen: 71000, price1Sen: 64000 }) })), 64000);
  // customer row inherits P1 (NULL) → resolver already merged master P1
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", tier: "PRICE_1",
    customer: own({ basePriceSen: 70000, price1Sen: 66000 }) })), 66000);
  // P3 bills the customer's P2 + 10% (owner 2026-11-30)
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", tier: "PRICE_3", incomingSen: 70000,
    customer: own({ basePriceSen: 70000 }) })), 77000);
  // P3 with no customer price → master P2 × 1.10
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", tier: "PRICE_3",
    customer: inherited({ basePriceSen: 80000 }) })), 88000);
});

test("no own customer price: a typed price beats the master; master fills only when nothing typed (owner 2026-11-30)", () => {
  const masterOnly = inherited({ basePriceSen: 30500, seatHeightPrices: SEATS });
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", incomingSen: 32000, customer: masterOnly })), 32000);
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", incomingSen: 0, customer: masterOnly })), 30500);
  // sofa with nothing typed → master (height, tier) cell
  assert.equal(m.resolveTieredSoBasePriceSen(L({ tier: "PRICE_3", seatHeight: "28", customer: masterOnly })), 125000);
  // own customer price still beats the typed price
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", incomingSen: 32000,
    customer: own({ basePriceSen: 28000 }) })), 28000);
  // no customer lookup at all → products row as master
  assert.equal(m.resolveTieredSoBasePriceSen(L({ category: "BEDFRAME", tier: "PRICE_1",
    master: { basePriceSen: 30500, price1Sen: 29000, seatHeightPrices: null } })), 29000);
});

test("selling never falls back to cost: an incoming price equal to cost is 'nothing supplied'", () => {
  assert.equal(lp.sellingIncomingSen(45000, 45000), 0);
  assert.equal(lp.sellingIncomingSen(46000, 45000), 46000);
  assert.equal(lp.sellingIncomingSen(45000, null), 45000);
  assert.equal(lp.sellingIncomingSen(0, 45000), 0);
});

test("SO POST/PUT and CO POST/PUT all price through the tier-aware line pricer", () => {
  const so = readFileSync(resolve(process.cwd(), "src/api/routes/sales-orders.ts"), "utf8");
  const co = readFileSync(resolve(process.cwd(), "src/api/routes/consignment-orders.ts"), "utf8");
  assert.ok((so.match(/createLinePricer\(/g) ?? []).length >= 2, "SO POST + PUT");
  assert.ok((co.match(/createLinePricer\(/g) ?? []).length >= 2, "CO POST + PUT");
  assert.ok(!/resolveLineBasePriceSen/.test(co), "CO no longer uses the tier-blind resolver");
  // CO PUT prices at the order date, not today
  assert.match(co, /merged\.companyCODate\.slice\(0, 10\)/);
});

// ---------------------------------------------------------------------------
// Review hardening (2026-11-30): runtime, through createLinePricer + the real
// resolveCustomerPriceAsOf against a tiny fake DB.
//   * an ASSIGNED SKU whose customer columns are all NULL (inherits master)
//     counts as "no customer price" → a typed price wins (owner rule 647);
//   * a product priced ONLY by cost, sold at cost on purpose, keeps the typed
//     price instead of silently billing RM 0;
//   * with a real master price, a cost-seeded incoming still yields master.
// ---------------------------------------------------------------------------
function fakeDb({ product, cp = null, cpHist = null }) {
  const answer = (sql) => {
    if (/FROM customer_products cp/.test(sql)) return cp;
    if (/FROM customer_product_prices/.test(sql)) return cpHist;
    if (/FROM product_prices/.test(sql)) return null;
    if (/FROM products WHERE id/.test(sql)) return product;
    if (/FROM fabric_trackings/.test(sql)) return null;
    return null;
  };
  return { prepare: (sql) => ({ bind: () => ({ first: async () => answer(sql), all: async () => ({ results: [] }) }) }) };
}

test("assigned SKU with all-NULL customer prices: typed price wins over master", async () => {
  const db = fakeDb({
    product: { basePriceSen: 100000, price1Sen: null, seatHeightPrices: null, costPriceSen: 60000 },
    cp: { cpId: "cp1", cpBasePriceSen: null, cpPrice1Sen: null, cpSeatHeightPrices: null },
  });
  const p = lp.createLinePricer(db, "cust1", "2026-11-30");
  assert.equal(await p.price({ productId: "p1", category: "BEDFRAME", fabricCode: null, seatHeight: null, incomingSen: 85000 }), 85000);
});

test("assigned SKU with its own Price 2: customer price stays authoritative", async () => {
  const db = fakeDb({
    product: { basePriceSen: 100000, price1Sen: null, seatHeightPrices: null, costPriceSen: 60000 },
    cp: { cpId: "cp1", cpBasePriceSen: 90000, cpPrice1Sen: null, cpSeatHeightPrices: null },
  });
  const p = lp.createLinePricer(db, "cust1", "2026-11-30");
  assert.equal(await p.price({ productId: "p1", category: "BEDFRAME", fabricCode: null, seatHeight: null, incomingSen: 85000 }), 90000);
});

test("cost-only product typed at cost keeps the typed price (never RM 0)", async () => {
  const db = fakeDb({ product: { basePriceSen: null, price1Sen: null, seatHeightPrices: null, costPriceSen: 45000 } });
  const p = lp.createLinePricer(db, "cust1", "2026-11-30");
  assert.equal(await p.price({ productId: "p1", category: "ACCESSORY", fabricCode: null, seatHeight: null, incomingSen: 45000 }), 45000);
});

test("cost-seeded incoming with a real master price bills master", async () => {
  const db = fakeDb({ product: { basePriceSen: 80000, price1Sen: null, seatHeightPrices: null, costPriceSen: 45000 } });
  const p = lp.createLinePricer(db, "cust1", "2026-11-30");
  assert.equal(await p.price({ productId: "p1", category: "ACCESSORY", fabricCode: null, seatHeight: null, incomingSen: 45000 }), 80000);
});
