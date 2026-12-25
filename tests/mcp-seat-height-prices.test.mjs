// ---------------------------------------------------------------------------
// mcp-seat-height-prices.test.mjs — owner 2026-12-20: "座高价 ... 连接器不收".
// Seat-height prices are a list of cells (height x tier). The AI connector refused
// any list of lines it could not read back, because a call could drop one. The
// customer price route and the master product price route now take
// seatHeightPricesMode: "merge", which merges the sent cells over what is stored
// (change or add, never drop), so the AI may send the list, but ONLY in merge mode
// and with well-formed cells.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const actions = await import("../src/api/lib/mcp-actions.ts");
const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const merge = await import("../src/api/lib/seat-height-merge.ts");
import { fakeDb } from "./_mcp-fake-db.mjs";

async function setup() {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ["customer-products", "products"]) {
    db.kv.set(ch.moduleSwitchKey(m, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m, true), JSON.stringify({ enabled: true }));
  }
  const deps = {
    db,
    tokenId: "t1",
    userId: "u1",
    userName: "Lim Wei",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-20T02:00:00Z"),
    can: async () => true,
    read: async () => ({ status: 404, body: {} }),
    write: async () => ({ status: 201, body: { success: true } }),
    auditEntry: async () => {},
  };
  return (path, body) => wa.proposeChange(deps, "propose_change", { method: "POST", path, body });
}
const CELLS = [
  { height: "24", priceSen: 260000, tier: "PRICE_2" },
  { height: "26", priceSen: 275000, tier: "PRICE_2" },
];
const CP = "/api/customer-products/cp-1/prices";
const MASTER = "/api/products/p-1/prices";

test("merge mode: the customer price route and the master price route accept seat-height cells (high-risk, waits for Approve)", async () => {
  const propose = await setup();
  for (const path of [CP, MASTER]) {
    const r = await propose(path, { effectiveFrom: "2026-12-22", seatHeightPrices: CELLS, seatHeightPricesMode: "merge" });
    assert.equal(r.ok, true, `${path}: ${JSON.stringify(r).slice(0, 200)}`);
    assert.match(JSON.stringify(r), /high-risk/);
  }
});

test("without merge mode the list is refused: a replace could drop a cell", async () => {
  const propose = await setup();
  for (const path of [CP, MASTER]) {
    const none = await propose(path, { effectiveFrom: "2026-12-22", seatHeightPrices: CELLS });
    assert.equal(none.ok, false);
    assert.match(JSON.stringify(none), /seatHeightPricesMode/);
    const replace = await propose(path, { effectiveFrom: "2026-12-22", seatHeightPrices: CELLS, seatHeightPricesMode: "replace" });
    assert.equal(replace.ok, false);
    const cleared = await propose(path, { effectiveFrom: "2026-12-22", seatHeightPrices: null, seatHeightPricesMode: "merge" });
    assert.equal(cleared.ok, false, "null clears every cell");
  }
});

test("every cell is checked: height and priceSen needed, whole sen, not negative, no spaces, only known keys", async () => {
  const propose = await setup();
  const bad = [
    [{ priceSen: 1000 }, /height/],
    [{ height: "24" }, /priceSen/],
    [{ height: "24", priceSen: 2600.5 }, /whole number|integer/i],
    [{ height: "24", priceSen: -5 }, /negative/],
    [{ height: " 24", priceSen: 1000 }, /spaces/],
    [{ height: "24", priceSen: 1000, discount: 1 }, /only|discount/],
    ["24", /entries/],
  ];
  for (const [cell, why] of bad) {
    const r = await propose(CP, { effectiveFrom: "2026-12-22", seatHeightPrices: [cell], seatHeightPricesMode: "merge" });
    assert.equal(r.ok, false, JSON.stringify(cell));
    assert.match(JSON.stringify(r), why, JSON.stringify(cell));
  }
});

test("a merge changes or adds a cell and never drops one (the helper both routes use)", () => {
  const base = [
    { height: "24", priceSen: 100, tier: "PRICE_2" },
    { height: "26", priceSen: 200, tier: "PRICE_2" },
    { height: "24", priceSen: 90, tier: "PRICE_1" },
  ];
  const out = merge.mergeSeatHeightPrices(base, [
    { height: "26", priceSen: 250, tier: "PRICE_2" },
    { height: "28", priceSen: 300, tier: "PRICE_2" },
  ]);
  assert.equal(out.length, 4);
  assert.equal(out.find((e) => e.height === "26").priceSen, 250);
  assert.ok(out.some((e) => e.height === "28"));
  assert.ok(out.some((e) => e.height === "24" && e.tier === "PRICE_1" && e.priceSen === 90), "an untouched cell stays");
  // a legacy cell with no tier is PRICE_2, so a PRICE_2 patch replaces it instead of adding a duplicate
  assert.equal(merge.mergeSeatHeightPrices([{ height: "24", priceSen: 1 }], [{ height: "24", priceSen: 2, tier: "PRICE_2" }]).length, 1);
});

test("the master route merges over the price in force and keeps a field left out; the customer route still does", () => {
  const read = (f) => readFileSync(new URL(`../src/api/routes/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const products = read("products.ts");
  assert.match(products, /body\.seatHeightPricesMode === "merge" && Array\.isArray\(body\.seatHeightPrices\)/);
  assert.match(products, /mergeSeatHeightPrices\(\s*inForce\?\.seatHeightPrices \?\? \[\]/);
  assert.match(products, /merge && body\.basePriceSen === undefined \? \(inForce\?\.basePriceSen \?\? null\)/);
  const cust = read("customer-products.ts");
  assert.match(cust, /body\.seatHeightPricesMode === "merge"/);
  assert.match(cust, /import \{ mergeSeatHeightPrices \} from "\.\.\/lib\/seat-height-merge"/);
});

test("the catalog marks both routes as merge-list routes and nothing else gets the exemption", () => {
  const c = JSON.parse(readFileSync(new URL("../src/api/lib/mcp-write-catalog.json", import.meta.url), "utf8"));
  const withMerge = c.routes.filter((r) => r.mergeLists).map((r) => `${r.method} ${r.path}`).sort();
  assert.deepEqual(withMerge, ["POST /api/customer-products/:customerProductId/prices", "POST /api/products/:productId/prices"]);
  for (const r of c.routes.filter((x) => x.mergeLists)) assert.ok(r.bodyKeys.includes("seatHeightPricesMode"), r.path);
});
