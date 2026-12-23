// ---------------------------------------------------------------------------
// stock-adjustment-out-race.test.mjs — two stock adjustments at the same
// moment must not take an RM balance or its FIFO layer below zero.
//
// The below-zero guard in POST /api/stock-adjustments read the on-hand qty
// BEFORE the write batch, and the batch subtracted unconditionally. A second
// save committing between the read and the batch passed the same guard, and
// both subtracted. Now each subtraction re-checks inside the batch and raises,
// so the whole batch rolls back with a 409.
// Driven through the real Hono handler against a small stateful mock D1; the
// "other save" lands between this request's reads and its batch.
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
  // Native type-stripping handles it on newer Node.
}

const adjApp = (await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/stock-adjustments.ts")).href)).default;

function makeDb({ onFifoRead }) {
  const t = {
    raw_materials: [{ id: "rm-1", itemCode: "RM-1", description: "Fabric", balanceQty: 10 }],
    rm_batches: [{ id: "b-1", rmId: "rm-1", receivedDate: "2026-01-01", remainingQty: 10, unitCostSen: 100 }],
    stock_adjustments: [],
  };
  const byId = (table, id) => t[table]?.find((r) => r.id === id);
  function exec(sql, b) {
    // Guarded subtraction (in-batch re-check).
    let m = sql.match(/^UPDATE (\w+) SET (\w+) = CASE WHEN \2 >= \? THEN \2 - \? ELSE CAST\('(\w+):' \|\| id AS DOUBLE PRECISION\) END WHERE id = \?/i);
    if (m) {
      const row = byId(m[1], b[2]);
      if (!row) return;
      if (row[m[2]] >= b[0]) row[m[2]] -= b[1];
      else throw new Error(`invalid input syntax for type double precision: "${m[3]}:${row.id}"`);
      return;
    }
    // Plain +/- update (the shape before the fix).
    m = sql.match(/^UPDATE (\w+) SET (\w+) = \2 ([+-]) \? WHERE id = \?/i);
    if (m) {
      const row = byId(m[1], b[1]);
      if (row) row[m[2]] += m[3] === "+" ? b[0] : -b[0];
      return;
    }
    if (/^INSERT INTO stock_adjustments/i.test(sql)) {
      t.stock_adjustments.push({ id: b[0], adjNo: b[1], type: b[2], itemId: b[3], qtyDelta: b[6] });
    }
  }
  function query(sql, b) {
    if (/FROM raw_materials WHERE id = \?/i.test(sql)) return [{ ...byId("raw_materials", b[0]) }];
    if (/FROM rm_batches WHERE rmId = \?/i.test(sql)) {
      const rows = t.rm_batches.filter((r) => r.rmId === b[0] && r.remainingQty > 0).map((r) => ({ ...r }));
      onFifoRead(t); // the other save commits now — after our reads, before our batch
      return rows;
    }
    if (/FROM stock_adjustments WHERE id = \?/i.test(sql)) return t.stock_adjustments.filter((r) => r.id === b[0]);
    return [];
  }
  function prepare(raw) {
    const sql = raw.trim().replace(/\s+/g, " ");
    let b = [];
    const s = {
      bind: (...a) => ((b = a), s),
      run: async () => (exec(sql, b), { success: true, meta: { changes: 1 } }),
      first: async () => query(sql, b)[0] ?? null,
      all: async () => ({ results: query(sql, b) }),
    };
    return s;
  }
  // One transaction: any failing statement rolls back the whole batch.
  async function batch(stmts) {
    const snap = structuredClone(t);
    try {
      for (const s of stmts) await s.run();
    } catch (e) {
      for (const k of Object.keys(t)) t[k] = snap[k];
      throw e;
    }
    return stmts.map(() => ({ success: true }));
  }
  return { t, prepare, batch };
}

function mount(db) {
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u1");
    c.set("orgId", "org-test");
    await next();
  });
  root.route("/", adjApp);
  return root;
}

test("an RM subtraction that a concurrent save already took is refused, nothing written", async () => {
  // Both saves see 10 on hand and subtract 8. The other one commits first.
  const db = makeDb({
    onFifoRead: (t) => {
      t.raw_materials[0].balanceQty = 2;
      t.rm_batches[0].remainingQty = 2;
    },
  });
  const res = await mount(db).request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "RM", itemId: "rm-1", qtyDelta: -8, unitCostSen: 100, reason: "WRITE_OFF" }),
  });
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(db.t.raw_materials[0].balanceQty, 2, "balance must not go below zero");
  assert.equal(db.t.rm_batches[0].remainingQty, 2, "FIFO layer must not go below zero");
  assert.equal(db.t.stock_adjustments.length, 0, "no adjustment row on a refused save");
});

test("an RM subtraction with enough stock still posts", async () => {
  const db = makeDb({ onFifoRead: () => {} });
  const res = await mount(db).request("/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "RM", itemId: "rm-1", qtyDelta: -8, unitCostSen: 100, reason: "WRITE_OFF" }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  assert.equal(db.t.raw_materials[0].balanceQty, 2);
  assert.equal(db.t.rm_batches[0].remainingQty, 2);
});
