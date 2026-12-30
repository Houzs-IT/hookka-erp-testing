// Customer's own Maintenance (variants-config) prices —
// BUG-2026-11-30-642 (CO screens loaded master only) and
// BUG-2026-11-30-643 (server surcharge derivation read master only; sofa leg
// priced from the bedframe list).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { mergeVariantsConfig } = await imp("src/lib/variants-config-merge.ts");
const cfg = await imp("src/api/lib/specials-config.ts");

const MASTER = {
  specials: [{ value: "Divan Full Cover", priceSen: 8000 }, { value: "Left Drawer", priceSen: 15000 }],
  divanHeights: [{ value: '10"', priceSen: 5000 }],
  legHeights: [{ value: '6"', priceSen: 0 }, { value: '7"', priceSen: 16000 }],
  sofaLegHeights: [{ value: '6"', priceSen: 2000 }],
  gaps: ['4"', '5"'],
};
const CUST = {
  specials: [{ value: "Divan Full Cover", priceSen: 6000 }, { value: "Own Option", priceSen: 1000 }],
  divanHeights: [{ value: '10"', priceSen: 4000 }],
  gaps: ['6"'],
};

const fakeDb = (rows) => ({
  prepare: () => ({
    bind: (key) => ({ first: async () => (key in rows ? { value: JSON.stringify(rows[key]) } : null) }),
  }),
});

test("merge: customer entry wins per value, master order first, customer-only appended", () => {
  const m = mergeVariantsConfig(MASTER, CUST);
  assert.deepEqual(m.specials, [
    { value: "Divan Full Cover", priceSen: 6000 },
    { value: "Left Drawer", priceSen: 15000 },
    { value: "Own Option", priceSen: 1000 },
  ]);
  // Plain string lists on BOTH sides keep the master list (verbatim behaviour
  // of the sales/create.tsx merge this was extracted from).
  assert.deepEqual(m.gaps, ['4"', '5"']);
  assert.deepEqual(m.legHeights, MASTER.legHeights);
  assert.equal(mergeVariantsConfig(null, null), null);
});

test("server specials use the customer's own price when the customer has a config", async () => {
  const db = fakeDb({ "variants-config": MASTER, "variants-config:cust-1": CUST });
  const withCust = await cfg.loadSpecialsConfig(db, "specials", "cust-1");
  assert.equal(withCust.find((e) => e.value === "Divan Full Cover").priceSen, 6000);
  const masterOnly = await cfg.loadSpecialsConfig(db, "specials");
  assert.equal(masterOnly.find((e) => e.value === "Divan Full Cover").priceSen, 8000);
  // customer without its own row → master
  const other = await cfg.loadSpecialsConfig(db, "specials", "cust-2");
  assert.equal(other.find((e) => e.value === "Divan Full Cover").priceSen, 8000);
});

test("server heights: customer divan price, and a separate sofa leg list", async () => {
  const db = fakeDb({ "variants-config": MASTER, "variants-config:cust-1": CUST });
  const h = await cfg.loadHeightsConfig(db, "cust-1");
  assert.equal(h.divanHeights[0].priceSen, 4000);
  assert.deepEqual(h.sofaLegHeights, [{ value: '6"', priceSen: 2000 }]);
  assert.equal(h.legHeights.find((e) => e.value === '6"').priceSen, 0);
  const none = await cfg.loadHeightsConfig(fakeDb({}), "cust-1");
  assert.equal(none.divanHeights, null);
});

test("SO + CO write paths pass the customer and price SOFA legs from sofaLegHeights", () => {
  for (const f of ["src/api/routes/sales-orders.ts", "src/api/routes/consignment-orders.ts"]) {
    const src = readFileSync(resolve(process.cwd(), f), "utf8");
    assert.ok(!/loadSpecialsConfig\(c\.var\.DB\)/.test(src), `${f}: master-only specials read`);
    assert.ok(!/loadHeightsConfig\(c\.var\.DB\)/.test(src), `${f}: master-only heights read`);
    assert.ok((src.match(/sofaLegHeights \?\? cfgHeightsForPricing\.legHeights/g) ?? []).length >= 2, f);
  }
});

test("CO create + edit screens merge the customer's config like sales create", () => {
  for (const f of ["src/pages/consignment/create.tsx", "src/pages/consignment/edit.tsx", "src/pages/sales/create.tsx"]) {
    const src = readFileSync(resolve(process.cwd(), f), "utf8");
    assert.match(src, /mergeVariantsConfig\(master, customer\)/, f);
  }
  for (const f of ["src/pages/consignment/create.tsx", "src/pages/consignment/edit.tsx"]) {
    const src = readFileSync(resolve(process.cwd(), f), "utf8");
    assert.match(src, /variants-config:\$\{customerId\}/, f);
  }
});

test("a database that gives no answer stops the save; a damaged list does not", async () => {
  const failing = (code) => ({
    prepare: () => ({ bind: () => ({ first: async () => { throw Object.assign(new Error("x"), { code }); } }) }),
  });
  // Without the prices the order was stored with its options at nothing.
  for (const code of ["CONNECTION_CLOSED", "57014"]) {
    await assert.rejects(cfg.loadSpecialsConfig(failing(code), "specials", "cust-1"), /Nothing was saved/);
    await assert.rejects(cfg.loadSpecialsConfig(failing(code), "sofaSpecials"), /Nothing was saved/);
    await assert.rejects(cfg.loadHeightsConfig(failing(code), "cust-1"), /Nothing was saved/);
  }
  assert.equal(await cfg.loadSpecialsConfig(failing("42P01")), null);
  assert.equal((await cfg.loadHeightsConfig(failing("42P01"))).divanHeights, null);
  const damaged = { prepare: () => ({ bind: () => ({ first: async () => ({ value: "{" }) }) }) };
  assert.equal(await cfg.loadSpecialsConfig(damaged), null);
});
