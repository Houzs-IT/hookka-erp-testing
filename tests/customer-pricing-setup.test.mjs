// ---------------------------------------------------------------------------
// customer-pricing-setup.test.mjs — regression suite for the customer price
// SETUP fixes of 2026-11-30 (BUG-2026-11-30-616 … 624).
//
// Runtime tests drive the REAL customer-products / kv-config routers against a
// small in-memory DB stub (pattern-matched SQL, not an engine). Front-end
// fixes in src/pages/customers.tsx are pinned on source, the repo idiom for
// JSX that has no test harness.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* npm test already runs with --import tsx/esm */
}

const PAST = "2020-01-01";
const RECENT = "2026-01-01";
const FUTURE = "2099-01-01";

// ---- In-memory DB ----------------------------------------------------------
function makeDb(seed = {}) {
  const t = {
    products: (seed.products ?? []).map((r) => ({ ...r })),
    product_prices: (seed.product_prices ?? []).map((r) => ({ ...r })),
    customers: (seed.customers ?? []).map((r) => ({ ...r })),
    customer_products: (seed.customer_products ?? []).map((r) => ({ ...r })),
    customer_product_prices: (seed.customer_product_prices ?? []).map((r) => ({ ...r })),
    kv_config: (seed.kv_config ?? []).map((r) => ({ ...r })),
  };
  let clock = 1000;
  const newestFirst = (a, b) =>
    b.effectiveFrom.localeCompare(a.effectiveFrom) || (b.created_at ?? 0) - (a.created_at ?? 0);
  const inList = (s) => /IN \(/.test(s);

  function run(sql, args, mode) {
    const s = sql.replace(/\s+/g, " ").trim();
    // --- freezeCustomerPrices ------------------------------------------
    const all = s.match(/^SELECT \* FROM (customer_products|products|product_prices|customer_product_prices) WHERE (\w+) IN \([?, ]+\)$/);
    if (all) return t[all[1]].filter((r) => args.includes(r[all[2]])).map((r) => ({ ...r }));
    const fill = s.match(/^UPDATE (customer_products|customer_product_prices) SET basePriceSen = \?, price1Sen = \?, seatHeightPrices = \? WHERE id = \?$/);
    if (fill) {
      const [basePriceSen, price1Sen, seatHeightPrices, id] = args;
      Object.assign(t[fill[1]].find((r) => r.id === id), { basePriceSen, price1Sen, seatHeightPrices });
      return [];
    }
    if (/^SELECT \* FROM customer_products WHERE id = \?/.test(s)) return t.customer_products.filter((r) => r.id === args[0]);
    // --- customer_products ---------------------------------------------
    if (/^SELECT cp\.\*, cu\.name/.test(s)) {
      const [pid] = args;
      return t.customer_products
        .filter((r) => r.productId === pid)
        .map((r) => {
          const cu = t.customers.find((x) => x.id === r.customerId);
          const p = t.products.find((x) => x.id === r.productId);
          return {
            ...r,
            customerName: cu?.name,
            productBasePriceSen: p.basePriceSen,
            productPrice1Sen: p.price1Sen,
            productSeatHeightPrices: p.seatHeightPrices,
          };
        });
    }
    if (/^SELECT cp\.\*, p\.code/.test(s) && /WHERE cp\.customerId = \? ORDER BY/.test(s)) {
      const [cid] = args;
      return t.customer_products
        .filter((r) => r.customerId === cid)
        .map((r) => {
          const p = t.products.find((x) => x.id === r.productId);
          return {
            ...r,
            productCode: p.code,
            productName: p.name,
            productCategory: p.category,
            productBasePriceSen: p.basePriceSen,
            productPrice1Sen: p.price1Sen,
            productSeatHeightPrices: p.seatHeightPrices,
          };
        });
    }
    if (/^SELECT cp\.id AS "cpId"/.test(s) && /WHERE cp\.productId = \? AND cp\.customerId = \?/.test(s)) {
      const [pid, cid] = args;
      return t.customer_products
        .filter((r) => r.productId === pid && r.customerId === cid)
        .map((r) => ({ cpId: r.id, cpBasePriceSen: r.basePriceSen, cpPrice1Sen: r.price1Sen, cpSeatHeightPrices: r.seatHeightPrices }));
    }
    if (/^SELECT id FROM customer_products WHERE id = \?/.test(s)) {
      return t.customer_products.filter((r) => r.id === args[0]).map((r) => ({ id: r.id }));
    }
    if (/^SELECT productId FROM customer_products WHERE id = \?/.test(s)) {
      return t.customer_products.filter((r) => r.id === args[0]).map((r) => ({ productId: r.productId }));
    }
    if (/^SELECT basePriceSen, price1Sen, seatHeightPrices FROM customer_products WHERE id = \?/.test(s)) {
      return t.customer_products.filter((r) => r.id === args[0]);
    }
    if (/^SELECT id, productId FROM customer_products WHERE customerId = \? AND productId IN/.test(s)) {
      const [cid, ...pids] = args;
      return t.customer_products
        .filter((r) => r.customerId === cid && pids.includes(r.productId))
        .map((r) => ({ id: r.id, productId: r.productId }));
    }
    if (/^INSERT OR IGNORE INTO customer_products \(id, customerId, productId\)/.test(s)) {
      const [id, customerId, productId] = args;
      if (!t.customer_products.some((r) => r.customerId === customerId && r.productId === productId)) {
        t.customer_products.push({ id, customerId, productId, basePriceSen: null, price1Sen: null, seatHeightPrices: null });
      }
      return [];
    }
    // --- customer_product_prices ---------------------------------------
    if (/FROM customer_product_prices WHERE customerProductId IN/.test(s) && /effectiveFrom <= \?/.test(s)) {
      const asOf = args[args.length - 1];
      const ids = args.slice(0, -1);
      return t.customer_product_prices
        .filter((r) => ids.includes(r.customerProductId) && r.effectiveFrom <= asOf)
        .sort((a, b) => a.customerProductId.localeCompare(b.customerProductId) || newestFirst(a, b));
    }
    if (/^SELECT \* FROM customer_product_prices WHERE customerProductId IN/.test(s)) {
      return t.customer_product_prices.filter((r) => args.includes(r.customerProductId)).sort(newestFirst);
    }
    if (/FROM customer_product_prices WHERE customerProductId = \? AND effectiveFrom <= \?/.test(s)) {
      const [cp, asOf] = args;
      return t.customer_product_prices.filter((r) => r.customerProductId === cp && r.effectiveFrom <= asOf).sort(newestFirst);
    }
    if (/^SELECT id FROM customer_product_prices WHERE customerProductId = \? LIMIT 1/.test(s)) {
      return t.customer_product_prices.filter((r) => r.customerProductId === args[0]);
    }
    if (/^SELECT \* FROM customer_product_prices WHERE customerProductId = \?/.test(s)) {
      return t.customer_product_prices.filter((r) => r.customerProductId === args[0]).sort(newestFirst);
    }
    if (/^SELECT \* FROM customer_product_prices WHERE id = \?/.test(s)) {
      return t.customer_product_prices.filter((r) => r.id === args[0]);
    }
    if (/^INSERT INTO customer_product_prices/.test(s)) {
      const [id, customerProductId, basePriceSen, price1Sen, seatHeightPrices, effectiveFrom, notes, createdBy, madeAt] = args;
      t.customer_product_prices.push({ id, customerProductId, basePriceSen, price1Sen, seatHeightPrices, effectiveFrom, notes, createdBy, created_at: madeAt ? Number(madeAt) : ++clock });
      return [];
    }
    // --- products / product_prices -------------------------------------
    if (/^SELECT id FROM products WHERE orgId = \? AND status = 'ACTIVE'/.test(s)) {
      const [org, ...ids] = args;
      return t.products
        .filter((p) => p.orgId === org && p.status === "ACTIVE" && (!inList(s) || ids.includes(p.id)))
        .map((p) => ({ id: p.id }));
    }
    if (/^SELECT id FROM products$/.test(s)) return t.products.map((p) => ({ id: p.id }));
    if (/^SELECT basePriceSen, price1Sen, seatHeightPrices FROM products WHERE id = \?/.test(s)) {
      return t.products.filter((p) => p.id === args[0]);
    }
    if (/FROM product_prices WHERE productId = \? AND effectiveFrom <= \?/.test(s)) {
      const [pid, asOf] = args;
      return t.product_prices.filter((r) => r.productId === pid && r.effectiveFrom <= asOf).sort(newestFirst);
    }
    if (/FROM product_prices WHERE productId = \? AND effectiveFrom > \?/.test(s)) return [];
    if (/FROM product_prices WHERE productId IN/.test(s) && /effectiveFrom, created_at/.test(s)) {
      return t.product_prices.filter((r) => args.includes(r.productId)).sort((a, b) => a.productId.localeCompare(b.productId) || newestFirst(a, b));
    }
    if (/FROM product_prices WHERE productId IN/.test(s)) {
      return t.product_prices.filter((r) => args.includes(r.productId));
    }
    // --- kv_config ------------------------------------------------------
    if (/FROM kv_config WHERE key = \?/.test(s)) {
      return t.kv_config.filter((r) => r.key === args[0]).map((r) => ({ ...r, updatedAt: r.updated_at }));
    }
    throw new Error(`unhandled SQL (${mode}): ${s}`);
  }

  const db = {
    tables: t,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async first() {
          return run(sql, args, "first")[0] ?? null;
        },
        async all() {
          return { results: run(sql, args, "all") };
        },
        async run() {
          run(sql, args, "run");
          return { success: true };
        },
        _exec() {
          run(sql, args, "batch");
        },
      };
      return stmt;
    },
    async batch(stmts) {
      for (const st of stmts) st._exec();
      return [];
    },
  };
  return db;
}

async function mount(routerPath, db, role) {
  const mod = await import(routerPath);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.env = {}; // the permission read needs an env
    c.set("userRole", role);
    c.set("orgId", "org-1");
    await next();
  });
  app.route("/", mod.default);
  return app;
}
const CP_ROUTER = "../src/api/routes/customer-products.ts";
const KV_ROUTER = "../src/api/routes/kv-config.ts";

const post = (app, path, body) =>
  app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const SEATS = JSON.stringify([
  { height: "24", priceSen: 150000, tier: "PRICE_2" },
  { height: "28", priceSen: 160000, tier: "PRICE_2" },
]);

function baseSeed() {
  return {
    products: [
      { id: "p1", orgId: "org-1", status: "ACTIVE", code: "SOFA-1", name: "Sofa", category: "SOFA", basePriceSen: 100000, price1Sen: null, seatHeightPrices: null },
    ],
    product_prices: [
      { productId: "p1", basePriceSen: 120000, price1Sen: 130000, seatHeightPrices: null, effectiveFrom: PAST, created_at: 1 },
    ],
    customers: [{ id: "c1", name: "Alpha" }],
    customer_products: [
      { id: "cp1", customerId: "c1", productId: "p1", basePriceSen: 90000, price1Sen: null, seatHeightPrices: SEATS, notes: null },
    ],
    customer_product_prices: [],
  };
}

// ---- 616 -----------------------------------------------------------------
test("616: /by-product uses the dated customer row over the legacy cp column", async () => {
  const seed = baseSeed();
  seed.customer_product_prices.push({ id: "h1", customerProductId: "cp1", basePriceSen: 95000, price1Sen: null, seatHeightPrices: null, effectiveFrom: RECENT, created_at: 5 });
  seed.customer_product_prices.push({ id: "h2", customerProductId: "cp1", basePriceSen: 99000, price1Sen: null, seatHeightPrices: null, effectiveFrom: FUTURE, created_at: 6 });
  const app = await mount(CP_ROUTER, makeDb(seed), "SUPER_ADMIN");
  const j = await (await app.request("/by-product/p1")).json();
  assert.equal(j.data[0].basePriceSen, 95000, "the 'Change price' row in force today wins (not legacy 90000, not future 99000)");
  // Inherited Price 1 comes from the DATED master row, not the raw products column (null).
  assert.equal(j.data[0].price1Sen, 130000);
});

test("616: /by-product and the customer list GET / agree", async () => {
  const seed = baseSeed();
  seed.customer_product_prices.push({ id: "h1", customerProductId: "cp1", basePriceSen: 95000, price1Sen: null, seatHeightPrices: null, effectiveFrom: RECENT, created_at: 5 });
  const app = await mount(CP_ROUTER, makeDb(seed), "SUPER_ADMIN");
  const a = (await (await app.request("/by-product/p1")).json()).data[0];
  const b = (await (await app.request("/?customerId=c1")).json()).data[0];
  for (const f of ["basePriceSen", "price1Sen", "seatHeightPrices"]) assert.deepEqual(a[f], b[f], f);
});

// ---- 617 -----------------------------------------------------------------
test("617: an omitted seatHeightPrices carries forward; an explicit null keeps today's product price", async () => {
  const db = makeDb(baseSeed());
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  let r = await post(app, "/cp1/prices", { basePriceSen: 111100, price1Sen: null, effectiveFrom: RECENT });
  assert.equal(r.status, 201);
  let row = db.tables.customer_product_prices.at(-1);
  assert.equal(row.basePriceSen, 111100);
  // Owner 2026-12-31: a customer price never follows the product, so an empty field
  // is stored with the product's price of that date, not as "inherit".
  assert.equal(row.price1Sen, 130000, "explicit null = the product's price, kept");
  assert.equal(row.seatHeightPrices, SEATS, "omitted seat prices are carried forward from the legacy cp column");

  // Next save omits Price 2 → carried from the dated row just written.
  r = await post(app, "/cp1/prices", { price1Sen: 120000, effectiveFrom: "2026-02-01" });
  row = db.tables.customer_product_prices.at(-1);
  assert.equal(row.basePriceSen, 111100);
  assert.equal(row.seatHeightPrices, SEATS);

  r = await post(app, "/cp1/prices", { seatHeightPrices: null, effectiveFrom: "2026-03-01" });
  assert.equal(db.tables.customer_product_prices.at(-1).seatHeightPrices, null, "the product has no seat prices to keep");
});

test("617: carry-forward reads the row in force on the NEW row's effectiveFrom", async () => {
  const seed = baseSeed();
  seed.customer_product_prices.push({ id: "h1", customerProductId: "cp1", basePriceSen: 50000, price1Sen: 60000, seatHeightPrices: null, effectiveFrom: "2025-01-01", created_at: 5 });
  seed.customer_product_prices.push({ id: "h2", customerProductId: "cp1", basePriceSen: 70000, price1Sen: 80000, seatHeightPrices: null, effectiveFrom: "2025-06-01", created_at: 6 });
  const db = makeDb(seed);
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  await post(app, "/cp1/prices", { basePriceSen: 55000, effectiveFrom: "2025-03-01" });
  assert.equal(db.tables.customer_product_prices.at(-1).price1Sen, 60000, "price in force on 2025-03-01, not the newest");
});

test("617/620/622: merge mode lays edited cells over the value in force and keeps the rest", async () => {
  const withOld = JSON.stringify([
    ...JSON.parse(SEATS),
    { height: "20", priceSen: 140000, tier: "PRICE_2" }, // height no longer in Maintenance sizes
  ]);
  const seed = baseSeed();
  seed.customer_products[0].seatHeightPrices = withOld;
  const db = makeDb(seed);
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  await post(app, "/cp1/prices", {
    seatHeightPrices: [{ height: "28", priceSen: 170000, tier: "PRICE_2" }],
    seatHeightPricesMode: "merge",
    effectiveFrom: RECENT,
  });
  const seats = JSON.parse(db.tables.customer_product_prices.at(-1).seatHeightPrices);
  const by = Object.fromEntries(seats.map((s) => [s.height, s.priceSen]));
  assert.deepEqual(by, { 24: 150000, 28: 170000, 20: 140000 });
});

test("617: merge over an inheriting customer snapshots the master list first", async () => {
  const seed = baseSeed();
  seed.customer_products[0].seatHeightPrices = null;
  seed.product_prices[0].seatHeightPrices = SEATS;
  const db = makeDb(seed);
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  await post(app, "/cp1/prices", {
    seatHeightPrices: [{ height: "24", priceSen: 155000, tier: "PRICE_2" }],
    seatHeightPricesMode: "merge",
    effectiveFrom: RECENT,
  });
  const seats = JSON.parse(db.tables.customer_product_prices.at(-1).seatHeightPrices);
  assert.equal(seats.length, 2, "the untouched master height is kept, not dropped");
});

// ---- 618 -----------------------------------------------------------------
test("618: selling prices are stripped for a role without product-pricing:read", async () => {
  const seed = baseSeed();
  seed.customer_product_prices.push({ id: "h1", customerProductId: "cp1", basePriceSen: 95000, price1Sen: null, seatHeightPrices: SEATS, effectiveFrom: RECENT, created_at: 5 });
  // R&D reads the catalogue (a code role), not what it sells for.
  const app = await mount(CP_ROUTER, makeDb(seed), "R_AND_D");
  const paths = ["/?customerId=c1", "/by-product/p1", "/cp1/price-history", "/price-for/p1/c1"];
  for (const p of paths) {
    const r = await app.request(p);
    assert.equal(r.status, 200, `${p} is not 403'd`);
    const j = await r.json();
    const rows = Array.isArray(j.data) ? j.data : [j.data];
    assert.ok(rows.length > 0, `${p} still returns rows`);
    for (const row of rows) {
      for (const f of ["basePriceSen", "price1Sen", "seatHeightPrices"]) {
        assert.equal(f in row, false, `${p} must not carry ${f}`);
      }
    }
  }
  const list = (await (await app.request("/?customerId=c1")).json()).data[0];
  assert.equal(list.productCode, "SOFA-1", "Assign SKU can still list SKUs");
});

test("618: a pricing role still gets the prices", async () => {
  const app = await mount(CP_ROUTER, makeDb(baseSeed()), "SUPER_ADMIN");
  const j = await (await app.request("/by-product/p1")).json();
  assert.equal(j.data[0].basePriceSen, 90000);
});

// ---- 619 -----------------------------------------------------------------
test("619: customer variant keys are redacted like the master key", async () => {
  const blob = JSON.stringify({ legHeights: [{ label: "6in", priceSen: 5000 }] });
  const db = makeDb({ kv_config: [
    { key: "variants-config", value: blob, updated_at: "x" },
    { key: "variants-config:c1", value: blob, updated_at: "x" },
  ] });
  const app = await mount(KV_ROUTER, db, "RND");
  for (const k of ["variants-config", "variants-config:c1"]) {
    const j = await (await app.request(`/${encodeURIComponent(k)}`)).json();
    assert.equal(j.data.legHeights[0].priceSen, 0, `${k} surcharge must be zeroed`);
    assert.equal(j.data.legHeights[0].label, "6in");
  }
  const admin = await mount(KV_ROUTER, db, "SUPER_ADMIN");
  const j = await (await admin.request(`/${encodeURIComponent("variants-config:c1")}`)).json();
  assert.equal(j.data.legHeights[0].priceSen, 5000);
});

test("619: the dated maintenance-config copy (resolved + history) is redacted too", () => {
  const src = readFileSync("src/api/routes/maintenance-config.ts", "utf8");
  assert.match(src, /import \{ blankSurcharges \} from "\.\/kv-config"/);
  assert.match(src, /data: canSeePrices \? resolved\.config : blankSurcharges\(resolved\.config\)/);
  assert.match(src, /config: canSeePrices \? parsed : blankSurcharges\(parsed\)/);
});

// ---- 623 / 624 -----------------------------------------------------------
function copySeed() {
  const seed = baseSeed();
  seed.products.push(
    { id: "p2", orgId: "org-1", status: "ACTIVE", code: "BF-2", name: "Bed", category: "BEDFRAME", basePriceSen: 50000, price1Sen: null, seatHeightPrices: null },
    { id: "p3", orgId: "org-1", status: "INACTIVE", code: "OLD-3", name: "Old", category: "BEDFRAME", basePriceSen: 1, price1Sen: null, seatHeightPrices: null },
    { id: "p4", orgId: "org-2", status: "ACTIVE", code: "OTHER-4", name: "Other org", category: "BEDFRAME", basePriceSen: 1, price1Sen: null, seatHeightPrices: null },
  );
  seed.product_prices.push(
    { productId: "p2", basePriceSen: 52000, price1Sen: null, seatHeightPrices: null, effectiveFrom: PAST, created_at: 2 },
    { productId: "p2", basePriceSen: 54000, price1Sen: null, seatHeightPrices: null, effectiveFrom: RECENT, created_at: 3 },
  );
  seed.customer_product_prices.push({ id: "neg", customerProductId: "cp1", basePriceSen: 88800, price1Sen: null, seatHeightPrices: null, effectiveFrom: RECENT, created_at: 4 });
  return seed;
}

test("623: Copy from Master assigns only ACTIVE products of the caller's org", async () => {
  const db = makeDb(copySeed());
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  const j = await (await post(app, "/copy-from-master", { customerId: "c1" })).json();
  assert.equal(j.success, true);
  const pids = db.tables.customer_products.map((r) => r.productId).sort();
  assert.deepEqual(pids, ["p1", "p2"], "INACTIVE p3 and other-org p4 are not assigned");
  assert.equal(j.data.assigned, 1);
});

test("624: Copy from Master never touches prices of products the customer already has", async () => {
  const db = makeDb(copySeed());
  const before = JSON.stringify(db.tables.customer_product_prices.filter((r) => r.customerProductId === "cp1"));
  const app = await mount(CP_ROUTER, db, "SUPER_ADMIN");
  const j = await (await post(app, "/copy-from-master", { customerId: "c1" })).json();
  const after = JSON.stringify(db.tables.customer_product_prices.filter((r) => r.customerProductId === "cp1"));
  assert.equal(after, before, "existing assignment's dated prices unchanged");
  const newCp = db.tables.customer_products.find((r) => r.productId === "p2");
  const newRows = db.tables.customer_product_prices.filter((r) => r.customerProductId === newCp.id);
  assert.equal(newRows.length, 2, "the NEW product gets the master history");
  assert.equal(j.data.historyRowsAdded, 2);

  // Re-running adds nothing anywhere.
  const count = db.tables.customer_product_prices.length;
  const j2 = await (await post(app, "/copy-from-master", { customerId: "c1" })).json();
  assert.equal(db.tables.customer_product_prices.length, count);
  assert.equal(j2.data.assigned, 0);
});

test("624: the confirm text says existing SKUs are not changed", () => {
  const src = readFileSync("src/pages/customers.tsx", "utf8");
  const fn = src.slice(src.indexOf("const handleCopyFromMaster"), src.indexOf("const handleCopyFromMaster") + 1500);
  assert.match(fn, /does not have yet/);
  assert.match(fn, /already has are not changed/);
  assert.doesNotMatch(fn, /mirror the full master price history/);
});

// ---- 620 / 621 / 622 / 625 (front end, source pins) -----------------------
const UI = readFileSync("src/pages/customers.tsx", "utf8");
const bulk = UI.slice(UI.indexOf("async function bulkSave()"), UI.indexOf("const filtered = useMemo"));

test("620: bulk save sends only edited fields (server carries the rest from the SAVE date)", () => {
  assert.doesNotMatch(bulk, /cur\?\.basePriceSen|cur\?\.price1Sen|cur\?\.seatHeightPrices/, "must not fill untouched fields from the viewed-date rows");
  assert.match(bulk, /if \(d\.basePriceSen !== undefined\) body\.basePriceSen = d\.basePriceSen;/);
  assert.match(bulk, /body\.seatHeightPricesMode = "merge";/);
  assert.match(UI, /seatHeightPrices: \[\.\.\.prevCells, \{ height: hNum, priceSen: val, tier: sofaTier \}\]/, "dirty seat state holds only edited cells");
});

test("621: a partial failure keeps the failed rows' edits, stays in edit mode, names the SKUs", () => {
  const failBranch = bulk.slice(bulk.indexOf("if (failedIds.size > 0)"), bulk.indexOf("setDirtyEdits(new Map());"));
  assert.match(failBranch, /if \(failedIds\.has\(id\)\) next\.set\(id, edit\)/);
  assert.match(failBranch, /codes\.join\(", "\)/);
  assert.match(failBranch, /return;/);
  assert.doesNotMatch(failBranch, /setEditMode\(false\)/);
});

test("622: history dialog merges cells instead of replacing the whole seat list", () => {
  const dlg = UI.slice(UI.indexOf("function CustomerPriceHistoryDialog"));
  const save = dlg.slice(dlg.indexOf("const save = async"), dlg.indexOf("const deleteRow"));
  assert.match(save, /body\.seatHeightPricesMode = "merge";/);
  assert.doesNotMatch(save, /body\.seatHeightPrices = rows\.length > 0 \? rows : null/);
  assert.doesNotMatch(save, /body\.seatHeightPrices = null/);
});

test("625: a real price of 0 shows as RM 0.00; only null shows a dash", () => {
  assert.match(UI, /sh && sh\.priceSen != null \? formatCurrency\(sh\.priceSen\)/);
  assert.doesNotMatch(UI, /row\.basePriceSen > 0 \? formatRM/);
  assert.doesNotMatch(UI, /sh && sh\.priceSen > 0 \? formatCurrency/);
});
