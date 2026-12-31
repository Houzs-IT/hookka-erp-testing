// ---------------------------------------------------------------------------
// sofa-combo-duplicate.test.mjs — BUG-2026-11-30-638.
//
// POST /api/sofa-combos had no duplicate check: an identical rule (same scope,
// customer, base model, shape, tier and effectiveFrom) could be inserted twice
// (a double-click on "Schedule"), leaving two rows that tie in every resolver.
// It must now answer 409 and insert nothing; a different date still creates.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type-stripping */
}

const { default: route } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/sofa-combos.ts")).href
);

function makeDb(rows) {
  const inserts = [];
  function prepare(sql) {
    let b = [];
    const api = {
      bind(...a) { b = a; return api; },
      async first() {
        if (/FROM customers WHERE id/i.test(sql)) return { id: b[0] };
        if (/WHERE scr\.id = \?/.test(sql)) {
          return { id: b[0], baseModel: "5530", componentSizes: "[]", fabricTier: "ANY",
            pricesByHeight: "{}", customerId: null, customerName: null, effectiveFrom: "2026-12-01",
            notes: null, createdAt: "", createdBy: null };
        }
        return null;
      },
      async all() {
        // The duplicate check reads whole rows, to leave out a price kept from the company list.
        if (/FROM sofa_combo_rules\s+WHERE baseModel = \?/i.test(sql)) {
          const [bm, sizes, tier, eff, cust] = b;
          return { results: rows.filter((r) =>
            r.baseModel === bm && r.componentSizes === sizes && r.fabricTier === tier && r.effectiveFrom === eff &&
            (/customerId IS NULL/.test(sql) ? r.customerId === null : r.customerId === cust)) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT INTO sofa_combo_rules/.test(sql)) inserts.push(b);
        return { success: true };
      },
    };
    return api;
  }
  return { db: { prepare }, inserts };
}

async function post(body, rows) {
  const { db, inserts } = makeDb(rows);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    await next();
  });
  app.route("/", route);
  const res = await app.request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, { DB: db });
  return { res, json: await res.json(), inserts };
}

const EXISTING = [{
  id: "scr-1", baseModel: "5530", componentSizes: JSON.stringify([["2A(LHF)"], ["L(RHF)"]]),
  fabricTier: "ANY", effectiveFrom: "2026-12-01", customerId: "cust-1",
}];
const body = {
  baseModel: "5530", componentSizes: [["L(RHF)"], ["2A(LHF)"]], fabricTier: "ANY",
  pricesByHeight: { 28: 150000 }, effectiveFrom: "2026-12-01", customerId: "cust-1",
};

test("an identical customer rule is refused with 409 and nothing is inserted", async () => {
  const { res, json, inserts } = await post(body, EXISTING);
  assert.equal(res.status, 409);
  assert.match(json.error, /already starts on 2026-12-01/);
  assert.equal(inserts.length, 0);
});

test("same rule at a different date is a new version and is created", async () => {
  const { res, inserts } = await post({ ...body, effectiveFrom: "2027-01-01" }, EXISTING);
  assert.equal(res.status, 201);
  assert.equal(inserts.length, 1);
});

test("a Master rule with the same shape/date as a customer rule is not a duplicate", async () => {
  const { res, inserts } = await post({ ...body, customerId: null }, EXISTING);
  assert.equal(res.status, 201);
  assert.equal(inserts.length, 1);
});
