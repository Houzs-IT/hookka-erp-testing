// ---------------------------------------------------------------------------
// security-hk02-rack-qr-token.test.mjs — HK-02 (security audit 2026-12-15).
//
// The public rack scan routes (/api/public/rack-qr/…) used the plain
// rack_locations.id as the only credential. Ids are guessable ("Rack 1",
// "Rack 2", …), so with no login anyone could read which customer's goods sit
// in which rack and POST stock-in moves. The fix resolves a rack ONLY by an
// unguessable 64-hex qr_token minted by the authed
// POST /api/warehouse/rack-qr-tokens.
//
// Behavioural: mounts the real public router against an in-memory fake DB
// (ZZTEST rack ids only, no network, no real database).
//   1. GET /<rack id> → 404 and leaks nothing (on main: 200 with the
//      customer name + PO of every item in the rack).
//   2. POST /<rack id>/stock-in → 404 and writes nothing.
//   3. GET /<minted token> → 200 for the right rack.
//   4. The mint endpoint is permission-gated (warehouse:update since the
//      2026-12-16 review — a token is a stock-in credential) and a read-only
//      role is refused.
//   5. (review) The public rack summary carries no customer name / customer PO.
//   6. (review) Super Admin can rotate a rack's token; the old QR stops working.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

const RACK_ID = "ZZTEST Rack 1";

function makeDb() {
  const racks = new Map([[RACK_ID, { id: RACK_ID, rack: "ZZTEST Rack 1", qr_token: null }]]);
  const rackItems = [
    {
      rackLocationId: RACK_ID,
      description: "ZZTEST Divan",
      notes: "SO ZZTEST-SO-1",
      stockedInDate: "2026-12-01",
      salesOrderNo: "ZZTEST-SO-1",
      customerName: "ZZTEST Customer Sdn Bhd",
      customerPO: "ZZTEST-CPO-9",
    },
  ];
  const writes = [];

  function prepare(sql) {
    const s = sql.replace(/\s+/g, " ").trim();
    let bound = [];
    const stmt = {
      sql: s,
      bind(...args) {
        bound = args;
        return stmt;
      },
      async first() {
        if (/UPDATE rack_locations SET qr_token = \? WHERE id = \? RETURNING id/i.test(s)) {
          const r = racks.get(bound[1]);
          if (!r) return null;
          r.qr_token = bound[0];
          return { id: r.id };
        }
        if (/FROM rack_locations WHERE id = \? LIMIT 1/i.test(s)) {
          const r = racks.get(bound[0]);
          return r ? { id: r.id, rack: r.rack } : null;
        }
        if (/SELECT id, rack FROM rack_locations WHERE qr_token = \?/i.test(s)) {
          for (const r of racks.values()) if (r.qr_token && r.qr_token === bound[0]) return { id: r.id, rack: r.rack };
          return null;
        }
        if (/SELECT qr_token FROM rack_locations WHERE id = \?/i.test(s)) {
          const r = racks.get(bound[0]);
          return r ? { qr_token: r.qr_token } : null;
        }
        if (/COUNT\(\*\) AS n FROM rack_items/i.test(s)) {
          return { n: rackItems.filter((x) => x.rackLocationId === bound[0]).length };
        }
        return null;
      },
      async all() {
        if (/FROM rack_items ri LEFT JOIN production_orders/i.test(s)) {
          return { results: rackItems.filter((x) => x.rackLocationId === bound[0]) };
        }
        return { results: [] };
      },
      async run() {
        if (/UPDATE rack_locations SET qr_token = \?/i.test(s)) {
          const r = racks.get(bound[1]);
          if (r && !r.qr_token) r.qr_token = bound[0];
          return { success: true, meta: { changes: r ? 1 : 0 } };
        }
        if (/^(INSERT|UPDATE|DELETE)/i.test(s)) writes.push(s);
        return { success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  }
  return {
    prepare,
    async batch(stmts) {
      for (const st of stmts) writes.push(st.sql ?? "batch");
      return stmts.map(() => ({ success: true }));
    },
    _racks: racks,
    _writes: writes,
  };
}

async function publicApp(db) {
  const { default: rackQr } = await import("../src/api/routes/public-rack-qr.ts");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  app.route("/api/public/rack-qr", rackQr);
  return app;
}

test("HK-02: a guessable rack id no longer opens the public rack page", async () => {
  const db = makeDb();
  const app = await publicApp(db);
  const res = await app.request(`/api/public/rack-qr/${encodeURIComponent(RACK_ID)}`);
  assert.equal(res.status, 404, "a plain rack id must not resolve");
  const text = await res.text();
  assert.ok(!text.includes("ZZTEST Customer"), "no customer data may leak for a guessed id");
  assert.ok(!text.includes("ZZTEST-CPO-9"), "no customer PO may leak for a guessed id");
});

test("HK-02: stock-in by a guessable rack id is refused and writes nothing", async () => {
  const db = makeDb();
  const app = await publicApp(db);
  const res = await app.request(`/api/public/rack-qr/${encodeURIComponent(RACK_ID)}/stock-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      items: [{ productionOrderId: "zztest-po-1", description: "ZZTEST phantom", salesOrderNo: "ZZTEST-SO-1" }],
    }),
  });
  assert.equal(res.status, 404);
  assert.deepEqual(db._writes, [], "no rack_items / stock_movements write may happen");
});

test("HK-02: a minted token opens the right rack; a random 64-hex token does not", async () => {
  const db = makeDb();
  const { getOrCreateRackQrToken, isRackQrToken } = await import("../src/api/lib/rack-qr-token.ts");
  const token = await getOrCreateRackQrToken(db, RACK_ID);
  assert.ok(isRackQrToken(token), "token must be 64 lowercase hex");
  // Idempotent: a second print returns the same token.
  assert.equal(await getOrCreateRackQrToken(db, RACK_ID), token);
  assert.equal(await getOrCreateRackQrToken(db, "ZZTEST no such rack"), null);

  const app = await publicApp(db);
  const ok = await app.request(`/api/public/rack-qr/${token}`);
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.rackId, RACK_ID);
  assert.equal(j.items.length, 1);

  const wrong = await app.request(`/api/public/rack-qr/${"0".repeat(64)}`);
  assert.equal(wrong.status, 404);
});

test("HK-02 review: the public rack summary carries no customer name or customer PO", async () => {
  const db = makeDb();
  const { getOrCreateRackQrToken } = await import("../src/api/lib/rack-qr-token.ts");
  const token = await getOrCreateRackQrToken(db, RACK_ID);
  const app = await publicApp(db);
  const res = await app.request(`/api/public/rack-qr/${token}`);
  assert.equal(res.status, 200);
  const text = await res.text();
  const j = JSON.parse(text);
  assert.equal(j.items[0].description, "ZZTEST Divan", "the item itself still shows");
  assert.equal(j.items[0].salesOrderNo, "ZZTEST-SO-1");
  assert.ok(!text.includes("ZZTEST Customer"), "no customer name on the public page");
  assert.ok(!text.includes("ZZTEST-CPO-9"), "no customer PO on the public page");
  assert.equal("customerName" in j.items[0], false);
  assert.equal("customerPO" in j.items[0], false);
});

test("HK-02 review: Super Admin can rotate a rack's token; the old QR stops working", async () => {
  const db = makeDb();
  const { getOrCreateRackQrToken } = await import("../src/api/lib/rack-qr-token.ts");
  const oldToken = await getOrCreateRackQrToken(db, RACK_ID);
  const { default: warehouse } = await import("../src/api/routes/warehouse.ts");
  const mk = (role) => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", db);
      c.set("userRole", role);
      c.set("userId", "zz-user");
      await next();
    });
    app.route("/api/warehouse", warehouse);
    return app;
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const path = `/api/warehouse/racks/${encodeURIComponent(RACK_ID)}/rotate-qr-token`;
  const office = await mk("OFFICE").request(path, { method: "POST" }, {}, ctx);
  assert.equal(office.status, 403, "warehouse:* is not enough — Super Admin only");
  assert.equal(db._racks.get(RACK_ID).qr_token, oldToken);

  const sa = await mk("SUPER_ADMIN").request(path, { method: "POST" }, {}, ctx);
  assert.equal(sa.status, 200);
  const { token } = await sa.json();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, oldToken);

  const pub = await publicApp(db);
  assert.equal((await pub.request(`/api/public/rack-qr/${oldToken}`)).status, 404, "the old QR is dead");
  assert.equal((await pub.request(`/api/public/rack-qr/${token}`)).status, 200);
});

test("HK-02: the token mint endpoint needs warehouse:update", async () => {
  const db = makeDb();
  const { default: warehouse } = await import("../src/api/routes/warehouse.ts");
  const mk = (role) => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("DB", db);
      if (role) c.set("userRole", role);
      await next();
    });
    app.route("/api/warehouse", warehouse);
    return app;
  };
  const body = JSON.stringify({ rackIds: [RACK_ID] });
  const init = { method: "POST", headers: { "content-type": "application/json" }, body };
  const env = {};
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const anon = await mk(null).request("/api/warehouse/rack-qr-tokens", init, env, ctx);
  assert.equal(anon.status, 401);
  // HR's code-defined policy has no warehouse resource.
  const hr = await mk("HR").request("/api/warehouse/rack-qr-tokens", init, env, ctx);
  assert.equal(hr.status, 403);
  // READ_ONLY can see the rack grid but may not mint a stock-in credential.
  const ro = await mk("READ_ONLY").request("/api/warehouse/rack-qr-tokens", init, env, ctx);
  assert.equal(ro.status, 403, "warehouse:read is not enough to mint a token");
  // OFFICE holds warehouse:* → gets a token for the rack.
  const office = await mk("OFFICE").request("/api/warehouse/rack-qr-tokens", init, env, ctx);
  assert.equal(office.status, 200);
  const j = await office.json();
  assert.match(j.tokens[RACK_ID], /^[0-9a-f]{64}$/);
});
